"""Private suite adapter; each local suite requires outer cohort freeze.

Goals, poses and metrics stay trusted-side; task semantics remain suite-specific.
"""
from __future__ import annotations
import copy
import base64
import io
import json
import math
import os
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

from evaluator import navigation_metrics
from goal_projection import (GoalProjector, goat_goals, answer_vocabulary,
                             resolve_answer_id, validate_answer_action, image_parameters, ANSWER_TEXT_POLICY)
from manifest import digest
from sim_env import HabitatSimVLNEnv, verify_file, gpu_transaction
from renderer_lease import acquire_renderer

SUITES = {'hm3d_objectnav', 'hm3d_ovon', 'goat_bench', 'mp3d_eqa'}
NON_MOTION = {'STOP', 'SUBTASK_STOP', 'ANSWER'}


def validate_suite_runtime_purpose(config, suite):
    """A purpose flag does not replace the outer immutable cohort verifier."""
    if config.get('purpose') == 'preflight_admission':
        return False
    condition_hash = config.get('condition_sha256', '')
    if (config.get('purpose') != 'local_frozen_scored' or suite not in SUITES or
            not isinstance(condition_hash, str) or len(condition_hash) != 64 or
            any(c not in '0123456789abcdef' for c in condition_hash) or
            config.get('build_navmesh_for_admission') is not False):
        raise ValueError('SUITE_SCORED_RUNTIME_NOT_ADMITTED')
    return True


def declared_suite_runtime_contract(protocol, config):
    """Derive the explicitly declared RGBD extension; never invent engine readback."""
    declared = copy.deepcopy(protocol)
    if 'depth' not in declared['sensors']:
        depth = protocol.get('proposed_depth_extension')
        rgb = protocol['sensors'].get('rgb', {})
        if (config.get('depth_policy') != 'aligned_rgbd_extension_v1' or not depth or
                any(depth.get(k) != rgb.get(k) for k in
                    ('width', 'height', 'hfov_degrees', 'position_m', 'orientation_radians'))):
            raise ValueError('EXPLICIT_ALIGNED_DEPTH_EXTENSION_REQUIRED')
        declared['sensors']['depth'] = copy.deepcopy(depth)
    return declared


def validate_objectnav_goals(unit):
    """Validate the complete prepared catalog shape; freeze checks source equality."""
    goals = unit.get('resolved_goals')
    if not isinstance(goals, list) or not goals:
        raise ValueError('OBJECTNAV_COMPLETE_GOAL_CATALOG_REQUIRED')
    for goal in goals:
        views = goal.get('view_points') if isinstance(goal, dict) else None
        if not isinstance(views, list) or not views:
            raise ValueError('OBJECTNAV_VIEW_POINTS_REQUIRED')
        for view in views:
            position = view.get('agent_state', {}).get('position') if isinstance(view, dict) else None
            if (not isinstance(position, list) or len(position) != 3 or
                    any(type(x) not in (int, float) or not math.isfinite(x) for x in position)):
                raise ValueError('OBJECTNAV_VIEW_POINTS_REQUIRED')
    return goals


def validate_multimodal_suite_input(unit, protocol, config):
    """Keep full GOAT tasks/catalog and exact EQA answer-vocabulary semantics."""
    suite = protocol['suite']
    if suite == 'goat_bench':
        if (config.get('sequence_policy') != 'retain_all_original_subgoals_v1' or
                protocol.get('wall_seconds') != 1800 or protocol.get('max_primitive_steps') != 5000 or
                not {'STOP', 'SUBTASK_STOP'} <= set(protocol.get('actions', []))):
            raise ValueError('GOAT_ORIGINAL_SEQUENCE_PROTOCOL_REQUIRED')
        if (not isinstance(unit.get('goal_catalog'), dict) or
                unit.get('goal_catalog_complete_source_sha256') != unit.get('source', {}).get('sha256')):
            raise ValueError('GOAT_COMPLETE_SOURCE_CATALOG_REQUIRED')
        goals = goat_goals(unit['episode'], unit['goal_catalog'])
        if len(goals) != unit.get('subgoal_count'):
            raise ValueError('GOAT_SUBGOAL_DENOMINATOR_MISMATCH')
        for index, task in enumerate(unit['episode']['tasks']):
            if task[1] == 'image':
                image_parameters(unit['episode'], goals, index)
            if task[1] == 'description' and not isinstance(goals[index][0].get('lang_desc'), str):
                raise ValueError('GOAT_ORIGINAL_DESCRIPTION_REQUIRED')
    elif suite == 'mp3d_eqa':
        if (config.get('answer_token_policy') != ANSWER_TEXT_POLICY or
                protocol.get('answer_token_policy') != ANSWER_TEXT_POLICY or
                protocol.get('metrics', {}).get('terminal_action') != 'ANSWER' or
                'ANSWER' not in protocol.get('actions', [])):
            raise ValueError('EQA_ORIGINAL_ANSWER_POLICY_REQUIRED')
        words = answer_vocabulary(unit.get('answer_vocab'))
        if (words != unit.get('answer_vocab') or len(words) != protocol.get('answer_vocabulary_size') or
                digest(words) != protocol.get('answer_vocabulary_sha256')):
            raise ValueError('EQA_ORIGINAL_VOCABULARY_REQUIRED')
        resolve_answer_id(unit['episode']['question'], words, ANSWER_TEXT_POLICY)
    else:
        raise ValueError('MULTIMODAL_SUITE_REQUIRED')


class GoatSequenceMetrics:
    """Private, full-denominator GOAT bookkeeping matching pinned measures."""
    def __init__(self, tasks, distance, position, success_distance):
        if not tasks or distance <= 0 or not math.isfinite(distance):
            raise ValueError('GOAT_FINITE_POSITIVE_START_DISTANCE_REQUIRED')
        self.types = [t[1] for t in tasks]
        self.counts = Counter(self.types)
        self.success = [0.] * len(tasks)
        self.spl = [0.] * len(tasks)
        self.soft_spl = [0.] * len(tasks)
        self.index = 0
        self.start_distance = self.distance = distance
        self.previous_distance = 0.
        self.path_length = 0.
        self.position = list(position)
        self.threshold = success_distance
        self.stopped = False

    def update(self, action, distance, position, *, next_distance=None):
        if self.index >= len(self.types) or self.stopped:
            raise ValueError('GOAT_SEQUENCE_TERMINAL')
        if distance < 0 or not math.isfinite(distance):
            raise ValueError('INVALID_GEODESIC_DISTANCE')
        self.path_length += math.dist(self.position, position)
        self.position = list(position)
        self.previous_distance, self.distance = self.distance, distance
        self.stopped = action == 'STOP'
        if action == 'SUBTASK_STOP':
            # The stop does not move the body. The previous target is scored
            # before switching; new-target distance is only next task's start.
            denominator = max(self.start_distance, self.path_length)
            self.success[self.index] = float(distance < self.threshold)
            self.spl[self.index] = self.success[self.index] * self.start_distance / denominator
            self.soft_spl[self.index] = max(0., 1. - distance / self.start_distance) * self.start_distance / denominator
            self.index += 1
            if self.index < len(self.types):
                if next_distance is None or next_distance <= 0 or not math.isfinite(next_distance):
                    raise ValueError('GOAT_NEXT_START_DISTANCE_REQUIRED')
                self.start_distance = self.distance = next_distance
                self.path_length = 0.

    def metrics(self):
        n = len(self.types)
        all_success = sum(self.success) == n
        success = {'task_success': all_success and self.stopped,
                   'composite_success': all_success, 'partial_success': sum(self.success) / n,
                   'subtask_success': list(self.success)}
        for kind in ('object', 'image', 'description'):
            success[kind + '_success'] = (sum(s for s, k in zip(self.success, self.types) if k == kind) /
                                         self.counts[kind]) if self.counts[kind] else 0.
        return {'success': success,
                'spl': {'composite_spl': sum(self.spl) / n, 'spl_by_subtask': list(self.spl)},
                'soft_spl': {'composite_softspl': sum(self.soft_spl) / n},
                'distance_to_goal': {'distance_to_target': self.distance,
                                     'prev_distance_to_target': self.previous_distance,
                                     'episode_ended': self.index == n}}


class HabitatSimSuiteEnv(HabitatSimVLNEnv):
    """Shared render/depth/geometry rules, suite-specific actions and private metrics."""
    @acquire_renderer
    @gpu_transaction
    def __init__(self, config):
        if not os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'):
            raise RuntimeError('SCHEDULED_WORKER_REQUIRED')
        self.closed, self.sim = False, None
        self.protocol = json.loads(verify_file(config['protocol_path'], config['protocol_file_sha256']).read_text())
        p = self.protocol
        if p['suite'] not in SUITES:
            raise ValueError('SUITE_NOT_SUPPORTED')
        local_objectnav = validate_suite_runtime_purpose(config, p['suite'])
        if local_objectnav:
            declared_suite_runtime_contract(p, config)
        if p['contract_sha256'] != digest({k: v for k, v in p.items() if k != 'contract_sha256'}):
            raise ValueError('PROTOCOL_CONTRACT_HASH_MISMATCH')
        self.unit = json.loads(verify_file(config['unit_path'], config['unit_sha256']).read_text())
        if self.unit['suite'] != p['suite']:
            raise ValueError('UNIT_PROTOCOL_MISMATCH')
        self.ep = self.unit['episode']
        if local_objectnav and p['suite'] in {'hm3d_objectnav', 'hm3d_ovon'}:
            validate_objectnav_goals(self.unit)
            if (p.get('metrics', {}).get('distance_to') != 'VIEW_POINTS' or
                    p['metrics'].get('stop_required') is not True or 'STOP' not in p['actions']):
                raise ValueError('OBJECTNAV_TERMINAL_PROTOCOL_REQUIRED')
        if local_objectnav and p['suite'] in {'goat_bench', 'mp3d_eqa'}:
            validate_multimodal_suite_input(self.unit, p, config)
        self.current_episode = SimpleNamespace(episode_id=self.ep['episode_id'], scene_id=self.ep['scene_id'])
        self.vocabulary, self.expected_answer = None, None
        if p['suite'] == 'goat_bench':
            if not self.unit.get('goal_catalog_complete_source_sha256'):
                raise ValueError('GOAT_COMPLETE_SOURCE_CATALOG_REQUIRED')
            self.goals = goat_goals(self.ep, self.unit['goal_catalog'])
            if len(self.goals) != self.unit['subgoal_count']:
                raise ValueError('GOAT_SUBGOAL_DENOMINATOR_MISMATCH')
            if config.get('sequence_policy') != 'retain_all_original_subgoals_v1':
                raise ValueError('GOAT_ORIGINAL_SEQUENCE_POLICY_REQUIRED')
        else:
            self.goals = [self.unit.get('resolved_goals') or self.ep.get('goals')]
        if p['suite'] == 'mp3d_eqa':
            self.vocabulary = answer_vocabulary(self.unit['answer_vocab'])
            self.expected_answer = resolve_answer_id(self.ep['question'], self.vocabulary,
                                                     config.get('answer_token_policy', 'official_scalar'))
        self.sensors = copy.deepcopy(p['sensors'])
        if 'depth' not in self.sensors:
            if config.get('depth_policy') != 'aligned_rgbd_extension_v1' or not p.get('proposed_depth_extension'):
                raise ValueError('EXPLICIT_DEPTH_EXTENSION_REQUIRED')
            self.sensors['depth'] = copy.deepcopy(p['proposed_depth_extension'])
        geometry = verify_file(config['geometry_path'], config['geometry_sha256'])
        stage = json.loads(verify_file(config['stage_config_path'], config['stage_config_sha256']).read_text())
        if any(Path(stage[k]).resolve() != geometry.resolve() for k in ('render_asset', 'collision_asset')):
            raise ValueError('STAGE_GEOMETRY_BINDING_MISMATCH')
        mesh = verify_file(config['navmesh_path'], config['navmesh_sha256'])
        verify_file(config['scene_instance_path'], config['scene_instance_sha256'])
        verify_file(config['dataset_config_path'], config['dataset_config_sha256'])
        import habitat_sim as hs
        import magnum as mn
        import numpy as np
        from habitat_sim.utils.common import quat_from_coeffs
        self.hs, self.np, self.quat_from_coeffs = hs, np, quat_from_coeffs
        cfg = hs.SimulatorConfiguration()
        cfg.scene_dataset_config_file = config['dataset_config_path']
        cfg.scene_id = config['scene_instance_path']
        cfg.enable_physics, cfg.gpu_device_id = False, 0
        cfg.allow_sliding = p['motion']['allow_sliding']
        ac = hs.agent.AgentConfiguration()
        ac.height, ac.radius = p['agent']['height_m'], p['agent']['radius_m']
        ac.sensor_specifications = []
        for name, typ in [('rgb', hs.SensorType.COLOR), ('depth', hs.SensorType.DEPTH)]:
            value = self.sensors[name]
            spec = hs.CameraSensorSpec()
            spec.uuid, spec.sensor_type = name, typ
            spec.resolution = mn.Vector2i(value['height'], value['width'])
            spec.position = mn.Vector3(*value['position_m'])
            spec.orientation = mn.Vector3(*value['orientation_radians'])
            spec.hfov = mn.Deg(value['hfov_degrees'])
            ac.sensor_specifications.append(spec)
        ac.action_space = {}
        for action in p['actions']:
            if action in NON_MOTION:
                continue
            amount = p['motion']['forward_step_m'] if action == 'MOVE_FORWARD' else p['motion']['look_degrees'] if action.startswith('LOOK_') else p['motion']['turn_degrees']
            ac.action_space[action] = hs.agent.ActionSpec(action.lower(), hs.agent.ActuationSpec(amount=amount))
        self.output = Path(config['private_output'])
        self.output.mkdir(mode=0o700, parents=True, exist_ok=False)
        self.trace = (self.output / 'trajectory.private.jsonl').open('x')
        try:
            self.sim_configuration = hs.Configuration(cfg, [ac])
            self.navmesh_path = str(mesh)
            self.renderer_rebuilds = 0
            self.sim = hs.Simulator(self.sim_configuration)
            if not self.sim.pathfinder.load_nav_mesh(str(mesh)):
                raise ValueError('FROZEN_NAVMESH_LOAD_FAILED')
            settings = self.sim.pathfinder.nav_mesh_settings
            self.loaded_navmesh_settings = {k: getattr(settings, k) for k in
                ('agent_height', 'agent_radius', 'agent_max_climb', 'agent_max_slope', 'cell_height', 'cell_size')}
            for key, value in {'agent_height': ac.height, 'agent_radius': ac.radius, **p.get('navmesh_overrides', {})}.items():
                if not math.isclose(getattr(settings, key), value, rel_tol=1e-6, abs_tol=1e-6):
                    raise ValueError('NAVMESH_PROTOCOL_SETTINGS_MISMATCH')
            actual_sensors = {}
            for spec in ac.sensor_specifications:
                actual_sensors[spec.uuid] = {**self.sensors[spec.uuid],
                    'height': int(spec.resolution[0]), 'width': int(spec.resolution[1]),
                    'hfov_degrees': float(spec.hfov), 'position_m': list(spec.position),
                    'orientation_radians': list(spec.orientation)}
            actual_contract = {**p, 'sensors': actual_sensors,
                'agent': {'height_m': ac.height, 'radius_m': ac.radius},
                'motion': {**p['motion'], 'allow_sliding': cfg.allow_sliding}}
            self.effective = {'renderer_lease': dict(self.renderer_lease_evidence), 'schema': 'navigation.suite-effective-runtime.v1', 'habitat_sim': hs.__version__,
                'protocol_sha256': p['contract_sha256'], 'config_sha256': digest(config),
                'requested_contract': p, 'effective_sensors': self.sensors,
                'effective_contract': actual_contract,
                'loaded_navmesh_settings': self.loaded_navmesh_settings,
                'geometry_sha256': config['geometry_sha256'], 'navmesh_sha256': config['navmesh_sha256'],
                'stage_config_sha256': config['stage_config_sha256'],
                'answer_token_policy': config.get('answer_token_policy', 'official_scalar'),
                'sequence_policy': config.get('sequence_policy'), 'depth_policy': config.get('depth_policy'),
                'scored_supported': local_objectnav, 'passed': False,
                'status': 'measured_requires_outer_cohort_admission',
                'condition_sha256': config.get('condition_sha256')}
            (self.output / 'effective-config.json').write_text(json.dumps(self.effective, indent=2) + '\n')
        except BaseException:
            self.close()
            raise
        self.projector = GoalProjector(self.unit, goals=self.goals, vocabulary=self.vocabulary,
                                       render_image=self._render_goal_image)
        self.positions, self.distances = [], []
        self.steps, self.active_subtask_idx = 0, 0
        self.episode_over, self.stopped = False, False
        self.answer_id, self.sequence_metrics = None, None

    def _observation(self, raw):
        c = self.sensors['depth']
        depth = self.np.clip(raw['depth'], c['min_depth_m'], c['max_depth_m'])
        if c['normalize_depth']:
            depth = (depth - c['min_depth_m']) / (c['max_depth_m'] - c['min_depth_m'])
        return {'rgb': self.np.array(raw['rgb'][..., :3], copy=True, order='C'), 'depth': self.np.array(depth[..., None], copy=True, order='C')}

    def _distance(self, index=None):
        index = self.active_subtask_idx if index is None else index
        goals = self.goals[index]
        if self.protocol['suite'] == 'mp3d_eqa':
            points = [g['position'] for g in goals]
        else:
            points = [v['agent_state']['position'] for g in goals for v in g['view_points']]
        if not points:
            raise ValueError('OFFICIAL_GOAL_POINTS_REQUIRED')
        position = self.sim.get_agent(0).get_state().position.copy()
        # Match pinned HabitatSim.geodesic_distance: reuse the episode's native
        # MultiGoalShortestPath; the native cache affects distance readback.
        # GOAT clears it when changing subtask, matching GoatDistanceToGoal.
        if getattr(self, '_distance_cache_index', None) != index:
            self._distance_cache_index = index
            self._distance_path = self.hs.MultiGoalShortestPath()
            self._distance_path.requested_ends = self.np.asarray(points, dtype=self.np.float32)
            self._distance_previous_position = None
        # Pinned Habitat DistanceToGoal/OVON skip stationary recomputation;
        # GoatDistanceToGoal explicitly always recomputes (its `or True`).
        if (self.protocol['suite'] != 'goat_bench' and
                self._distance_previous_position is not None and
                self.np.allclose(self._distance_previous_position, position, atol=1e-4)):
            return self._distance_previous_value
        path = self._distance_path
        path.requested_start = position
        if not self.sim.pathfinder.find_path(path) or not math.isfinite(path.geodesic_distance):
            raise ValueError('OFFICIAL_GOAL_GEODESIC_UNAVAILABLE')
        self._distance_previous_position = position.copy()
        self._distance_previous_value = float(path.geodesic_distance)
        return self._distance_previous_value

    def _record(self, action, distance):
        position = self.sim.get_agent(0).get_state().position.tolist()
        self.positions.append(position)
        self.distances.append(distance)
        self.trace.write(json.dumps({'action': action, 'primitive_step': self.steps,
            'subgoal_index': self.active_subtask_idx, 'position': position, 'goal_distance': distance,
            'answer_id': self.answer_id}) + '\n')
        self.trace.flush()
        return position

    @gpu_transaction
    def reset(self):
        if self.positions:
            raise ValueError('TRIAL_RESET_NOT_PERMITTED')
        state = self.hs.AgentState()
        state.position = self.np.asarray(self.ep['start_position'])
        state.rotation = self.quat_from_coeffs(self.np.asarray(self.ep['start_rotation']))
        self.sim.initialize_agent(0, state)
        distance = self._distance()
        position = self._record(None, distance)
        if self.protocol['suite'] == 'goat_bench':
            self.sequence_metrics = GoatSequenceMetrics(self.ep['tasks'], distance, position,
                                                        self.protocol['metrics']['success_distance_m'])
        return self._observation(self.sim.get_sensor_observations())

    @gpu_transaction
    def step(self, action, *, answer_id=None):
        if not self.positions or self.episode_over or action not in self.protocol['actions']:
            raise ValueError('INVALID_OR_TERMINAL_ACTION')
        if action == 'ANSWER':
            validate_answer_action(answer_id, self.vocabulary)
        elif answer_id is not None:
            raise ValueError('ANSWER_ARGUMENT_ON_NONANSWER_ACTION')
        raw = None if action == 'STOP' else self.sim.get_sensor_observations() if action in NON_MOTION else self.sim.step(action)
        self.steps += 1
        self.stopped = action == 'STOP'
        if action == 'ANSWER':
            self.answer_id = answer_id
        distance = self._distance()
        position = self._record(action, distance)
        if self.sequence_metrics is not None:
            next_index = self.active_subtask_idx + 1
            next_distance = self._distance(next_index) if action == 'SUBTASK_STOP' and next_index < len(self.goals) else None
            self.sequence_metrics.update(action, distance, position, next_distance=next_distance)
            self.active_subtask_idx = self.sequence_metrics.index
        self.episode_over = (self.stopped or action == 'ANSWER' or self.steps >= self.protocol['max_primitive_steps'] or
                             self.protocol['suite'] == 'goat_bench' and self.active_subtask_idx == len(self.goals))
        return None if raw is None else self._observation(raw)

    def public_goal(self):
        return self.projector.current(self.active_subtask_idx)

    def get_metrics(self):
        if self.sequence_metrics is not None:
            return self.sequence_metrics.metrics()
        if self.protocol['suite'] == 'mp3d_eqa':
            return {'answer_accuracy': int(self.answer_id is not None and self.answer_id == self.expected_answer),
                    'distance_to_goal': self.distances[-1]}
        return navigation_metrics(self.positions, self.distances, stopped=self.stopped,
                                  success_distance=self.protocol['metrics']['success_distance_m'])

    @gpu_transaction
    def _render_goal_image(self, params):
        # Fixed original instance image, not a navigable action or free camera.
        # Match pinned InstanceImageGoalSensor, with guaranteed state cleanup.
        import magnum as mn
        from habitat_sim.agent.agent import SixDOFPose
        from habitat_sim import bindings as hsim
        from PIL import Image
        sensor_id = 'private_original_goal_image'
        agent = self.sim.get_agent(0)
        saved = agent.get_state()
        spec = self.hs.CameraSensorSpec()
        spec.uuid, spec.sensor_type = sensor_id, self.hs.SensorType.COLOR
        spec.resolution = mn.Vector2i(*params['image_dimensions'])
        spec.hfov = mn.Deg(params['hfov'])
        spec.sensor_subtype = self.hs.SensorSubType.PINHOLE
        added = False
        try:
            self.sim.add_sensor(spec)
            added = True
            state = self.hs.AgentState()
            state.position, state.rotation = saved.position, saved.rotation
            state.sensor_states = {**saved.sensor_states, sensor_id: SixDOFPose(
                position=self.np.asarray(params['position']),
                rotation=self.quat_from_coeffs(self.np.asarray(params['rotation'])))}
            agent.set_state(state, infer_sensor_states=False)
            sensor = self.sim._sensors[sensor_id]
            sensor.draw_observation()
            image = sensor.get_observation()[..., :3].copy()
            if image.dtype != self.np.uint8:
                raise ValueError('GOAL_IMAGE_DTYPE_MISMATCH')
            buffer = io.BytesIO()
            Image.fromarray(image).save(buffer, format='PNG')
            return {'media_type': 'image/png', 'data_base64': base64.b64encode(buffer.getvalue()).decode(),
                    'width': image.shape[1], 'height': image.shape[0], 'encoding': 'rgb8'}
        finally:
            if added:
                self.sim._sensors.pop(sensor_id, None)
                hsim.SensorFactory.delete_subtree_sensor(agent.scene_node, sensor_id)
                agent._sensors.pop(sensor_id, None)
                agent.agent_config.sensor_specifications = [s for s in agent.agent_config.sensor_specifications if s.uuid != sensor_id]
            agent.set_state(saved, infer_sensor_states=False)


def make_env(config):
    return HabitatSimSuiteEnv(config['env'])
