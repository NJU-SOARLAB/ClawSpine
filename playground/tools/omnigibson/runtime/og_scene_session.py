"""Native OmniGibson world adapter: original G1 + original Homie/IdealPD.

All simulation calls belong to one main thread. No task predicates, LLM calls,
policy substitutes, environment-joint writes or assisted-grasp skills exist.
Constructor-only recorded fixture preparation is not an autonomous execution.
"""
from copy import deepcopy
import json
import math
import os
from pathlib import Path
import random
import sys
import threading
import time
import traceback

from probe_og_scene import (
    ROOT, ADAPTER, ROBOT_MODEL, USD, USD_SHA, CallbackFailureLatch,
    apply_native_robot_properties, array, bind_head_sensor_path, camera_pose_from_view,
    configure_head_camera, csv_pose, digest, dump, effort_action_for_robot,
    effort_controller_config, external_sensor_configs,
    grasp_handling_configuration, measured_state, metadata_json,
    write_robot_definition,
)


def environment_configuration(scene_id):
    """Same native 50 Hz / 200 Hz configuration as the authoring canary."""
    return {
        'env': {'action_frequency': 50, 'rendering_frequency': 50, 'physics_frequency': 200,
            'device': 'cpu', 'automatic_reset': False, 'flatten_action_space': False,
            'flatten_obs_space': False, 'external_sensors': external_sensor_configs()},
        'render': {'viewer_width': 960, 'viewer_height': 540},
        'scene': {'type': 'InteractiveTraversableScene', 'scene_model': scene_id,
            'include_robots': False, 'load_task_relevant_only': False, 'default_erosion_radius': .35},
        'robots': [{'name': 'g1', 'model': ROBOT_MODEL, 'fixed_base': False, 'self_collisions': False,
            'action_normalize': False, 'action_type': 'continuous', 'grasping_mode': 'physical',
            'disable_grasp_handling': True, 'control_freq': 50, 'obs_modalities': ['proprio'],
            'controller_config': {'base': effort_controller_config()}}],
        'task': {'type': 'DummyTask'},
    }


def link_origin_velocity(com_velocity, angular_velocity, orientation_xyzw, com_local):
    """PhysX rigid-body API velocity is at COM; public pose is link origin."""
    import numpy as np
    q = array(orientation_xyzw)
    local = array(com_local)
    rotated = local + 2 * np.cross(q[:3], np.cross(q[:3], local) + q[3] * local)
    return array(com_velocity) - np.cross(array(angular_velocity), rotated)


def public_pose(position, quaternion):
    return {'frame': 'world', 'position': dict(zip('xyz', array(position).tolist())),
        'orientation': dict(zip('xyzw', array(quaternion).tolist()))}


def choose_observer_view(query, robot_path, base_position, floor_z):
    """Presentation-only line-of-sight camera selection; not a robot waypoint."""
    import numpy as np
    base = array(base_position)
    checked = []
    for radius in (2.5, 2.0, 1.6, 1.2):
        for angle in (-2.25, -.75, .75, 2.25, math.pi, 0, math.pi/2, -math.pi/2):
            eye = [float(base[0]) + radius*math.cos(angle), float(base[1]) + radius*math.sin(angle), float(floor_z)+1.8]
            blocked = []
            for height in (.25, .8, 1.15):
                target = np.array([base[0], base[1], floor_z+height])
                delta = target-np.array(eye); distance = float(np.linalg.norm(delta))
                def hit_callback(hit):
                    path = str(hit.rigid_body)
                    own = path == robot_path or path.startswith(robot_path.rstrip('/')+'/')
                    if not own: blocked.append(path)
                    return True
                query.raycast_all(origin=eye, dir=(delta/distance).tolist(), distance=distance,
                    reportFn=hit_callback, bothSides=True)
                if blocked: break
            checked.append({'eye': eye, 'blockingBodies': sorted(set(blocked))})
            if not blocked:
                return {'eye': eye, 'target': [float(base[0]), float(base[1]), float(floor_z)+.65],
                    'source': 'presentation-only-native-physics-line-of-sight',
                    'navigationWaypoint': False, 'candidatesChecked': len(checked),
                    'collisionCheckDoesNotCoverVisualOnlyGeometry': True}
    raise RuntimeError('No unobstructed native third-person camera viewpoint; not a robot control failure')


class SceneSession:
    """One native OG scene process. Scene reset is deliberately not an API."""
    def __init__(self, scene_id, output_dir, seed=42, spawn=None, robot_id='g1', adapter_root=None):
        if os.environ.get('CLAWSPINE_OG_GPU_WINDOW') != 'granted' or os.environ.get('CUDA_VISIBLE_DEVICES') != '0':
            raise RuntimeError('Native OG requires a root-coordinated GPU window')
        if '/' in scene_id or '..' in scene_id:
            raise ValueError('Expected a native scene ID, not a path')
        self.owner_thread = threading.get_ident()
        self.output_dir = Path(output_dir).resolve()
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.scene_id, self.robot_id = scene_id, robot_id
        self.adapter_root = Path(adapter_root or os.environ.get('CLAWSPINE_OG_G1_ADAPTER_ROOT', ADAPTER)).resolve()
        self.phase = 'preparation'
        self.physics_steps = self.control_steps = self.effort_applications = 0
        self.control_source = 'authoring-preparation'
        self._observer = None
        self._pre = self._post = self._notice = self._trace = None
        self._closed = False
        self.metadata = {'schema': 'clawspine.og-scene-session.v1',
            'status': 'loading', 'taskSuccessClaimed': False,
            'robotUsd': {'path': str(USD), 'sha256': USD_SHA},
            'sourceSha256': digest(__file__), 'helperSha256': digest(Path(__file__).with_name('probe_og_scene.py')),
            'runtime': {'simulator': 'OmniGibson', 'physicsHz': 200, 'controlHz': 50}}
        self.failures = CallbackFailureLatch(self.metadata)
        self.non_effort_events, self.new_joint_events = [], []
        self.og = None
        try:
            self._load(seed, spawn)
        except BaseException as error:
            self.metadata.update(status='failed', errorType=type(error).__name__, error=str(error), traceback=traceback.format_exc())
            self.close()
            raise

    def _assert_thread(self):
        if threading.get_ident() != self.owner_thread:
            raise RuntimeError('Native OG API used outside its owning main thread')
        if self._closed:
            raise RuntimeError('Native scene session already closed')

    def _load(self, seed, spawn):
        import numpy as np
        import torch
        import omnigibson as og
        import omnigibson.lazy as lazy
        from omnigibson.macros import gm
        self.og, self.lazy, self.np, self.torch = og, lazy, np, torch
        gm.USE_GPU_DYNAMICS = False
        # The robot-model YAML retains its canonical public URDF asset path;
        # executable controller code/config/weights come from the run snapshot.
        frozen_spec = self.adapter_root/'g1_bridge/robot-spec.json'
        if digest(frozen_spec) != digest(ADAPTER/'g1_bridge/robot-spec.json'):
            raise RuntimeError('Run controller spec differs from the declared native G1 model definition')
        spec, definition = write_robot_definition()
        self.metadata['robotDefinition'] = {'path': str(definition), 'sha256': digest(definition)}
        scene_json = ROOT/'data/behavior-1k-assets/scenes'/self.scene_id/'json'/(self.scene_id+'_best.json')
        self.metadata['scene'] = {'id': self.scene_id, 'jsonSha256': digest(scene_json)}
        sys.path.insert(0, str(self.adapter_root))
        import g1_bridge
        if not Path(g1_bridge.__file__).resolve().is_relative_to(self.adapter_root):
            raise RuntimeError('Controller import escaped the requested snapshot')
        from g1_bridge.bridge import NativeG1Bridge, ideal_pd_efforts, initial_joint_positions
        self.metadata['controllerCodeRoot'] = str(self.adapter_root)
        self.metadata['controllerSpecSha256'] = digest(frozen_spec)
        self._pd = ideal_pd_efforts
        np.random.seed(seed); torch.manual_seed(seed); random.seed(seed)
        selected, session = {}, self

        class OriginalG1Environment(og.Environment):
            def _load_external_sensors(self):
                from omnigibson.utils.usd_utils import absolute_prim_path_to_scene_relative
                relative = absolute_prim_path_to_scene_relative(self.scene, self.robots[0].links['head_link'].prim_path)
                bind_head_sensor_path(self.env_config['external_sensors'], relative)
                super()._load_external_sensors()

            def _load_robots(self):
                if spawn:
                    x, y, floor_z, yaw = csv_pose(spawn)
                    selected.update(x=x, y=y, floorZ=floor_z, yaw=yaw, selection='explicit-authoring-fixture')
                else:
                    floor, point = self.scene.get_random_point(floor=0)
                    point = array(point)
                    selected.update(x=float(point[0]), y=float(point[1]), floorZ=float(point[2]), yaw=0.0,
                        selection='native-OG-traversability-map-sample-not-G1-reachability-proof', floor=int(floor))
                self.robots_config[0]['position'] = [selected['x'], selected['y'], selected['floorZ']+.78]
                self.robots_config[0]['orientation'] = [0, 0, math.sin(selected['yaw']/2), math.cos(selected['yaw']/2)]
                self.robots_config[0]['pose_frame'] = 'world'
                super()._load_robots()
                session.metadata['robotPropertyConfiguration'] = apply_native_robot_properties(self.robots[0], spec, og, lazy)

        config = environment_configuration(self.scene_id)
        self.metadata['requestedConfig'] = config
        dump(self.output_dir/'scene-session.json', self.metadata)
        self.env = OriginalG1Environment(configs=config)
        self.robot = robot = self.env.robots[0]
        self.names = names = list(robot.joints)
        self.robot_prim_path = robot.prim_path
        self.floor_z = selected['floorZ']
        self.metadata['selectedSpawn'] = selected
        if (len(self.env.robots) != 1 or robot.model != ROBOT_MODEL or len(names) != 43
                or set(names) != set(spec['nativeJointNames']) or robot.fixed_base or self.env._automatic_reset
                or self.env.task.__class__.__name__ != 'DummyTask'):
            raise RuntimeError('Unexpected embodiment, task, fixed base or automatic reset')
        self.metadata['graspHandlingConfiguration'] = grasp_handling_configuration(robot)
        self._install_write_guards()
        robot.reset_joint_pos = torch.tensor(initial_joint_positions(names))
        robot.set_position_orientation(torch.tensor([selected['x'], selected['y'], self.floor_z+.78]),
            torch.tensor([0, 0, math.sin(selected['yaw']/2), math.cos(selected['yaw']/2)]), frame='world')
        robot.set_joint_positions(robot.reset_joint_pos, drive=False)
        robot.set_joint_velocities(torch.zeros(43), drive=False)
        robot.set_linear_velocity(torch.zeros(3)); robot.set_angular_velocity(torch.zeros(3))
        self.head, self.observer = self.env._external_sensors['head'], self.env._external_sensors['observer']
        self.metadata['headCameraConfiguration'] = configure_head_camera(self.head, robot, og, lazy)
        self._update_observer_camera()
        self.bridge = NativeG1Bridge(names, self.adapter_root/'assets')
        self.command_names = list(robot.base_joint_names)
        indices = [names.index(name) for name in self.command_names]
        if robot.controller_order != ['base'] or array(robot.base_control_idx).tolist() != indices:
            raise RuntimeError('Effort command order differs from advertised joint names')
        self.metadata['effortCommandMapping'] = {'actualJointNames': names,
            'commandJointNames': self.command_names, 'actualIndicesForCommands': indices}
        self._action = self.hold_action()
        self._target = None
        self.stage = lazy.omni.usd.get_context().get_stage()
        self._initial_joints = self._joint_paths()
        self._trace = (self.output_dir/'physics.jsonl').open('x')
        self._notice = lazy.pxr.Tf.Notice.Register(lazy.pxr.Usd.Notice.ObjectsChanged, self._changed, self.stage)
        interface = og.sim.get_physics_context()._physx_interface
        self._pre = interface.subscribe_physics_on_step_events(self.failures.wrap('pre-physics', self._before_step), pre_step=True, order=-1)
        self._post = interface.subscribe_physics_on_step_events(self.failures.wrap('post-physics', self._after_step), pre_step=False, order=1)
        self.phase = 'ready'
        self.metadata.update(status='ready', initializationScope='SDK construction and explicit authoring preparation; not admitted execution',
            rootLinearVelocitySource='PhysX COM velocity minus omega cross rotated local COM; link-origin world velocity',
            automaticReset=False, assistedGrasping=False, contactsForceVerified=False)
        dump(self.output_dir/'scene-session.json', self.metadata)

    def _install_write_guards(self):
        guarded = [(self.robot, n) for n in ('reset', 'set_position_orientation', 'set_joint_positions',
            'set_joint_velocities', 'set_linear_velocity', 'set_angular_velocity')]
        guarded += [(self.env, 'reset')] + [(self.env.scene, n) for n in ('reset', 'restore', 'load_state')]
        for owner, name in guarded:
            original = getattr(owner, name)
            def watched(*values, _original=original, _name=name, _owner=owner.__class__.__name__, **kwargs):
                event = {'owner': _owner, 'operation': _name, 'phase': self.phase,
                    'drive': kwargs.get('drive'), 'monotonicMs': math.floor(time.monotonic()*1000)}
                self.non_effort_events.append(event)
                if self.phase != 'preparation':
                    raise RuntimeError('Non-effort robot/reset operation outside preparation: '+_name)
                return _original(*values, **kwargs)
            setattr(owner, name, watched)

    def _joint_paths(self):
        return {str(p.GetPath()) for p in self.stage.Traverse() if p.IsA(self.lazy.pxr.UsdPhysics.Joint)}

    def _changed(self, notice, _sender):
        if self.phase == 'preparation':
            return
        for path in notice.GetResyncedPaths():
            prim = self.stage.GetPrimAtPath(path)
            if prim.IsValid() and prim.IsA(self.lazy.pxr.UsdPhysics.Joint) and str(path) not in self._initial_joints:
                self.new_joint_events.append(str(path))

    @property
    def sim_time_s(self):
        return float(self.og.sim.current_time)

    def observe(self):
        self._assert_thread()
        measured = measured_state(self.robot)
        measured['root_linear_velocity_com_world'] = measured['root_linear_velocity_world'].copy()
        measured['root_com_local'] = array(self.robot.root_link.center_of_mass)
        measured['root_linear_velocity_world'] = link_origin_velocity(measured['root_linear_velocity_com_world'],
            measured['root_angular_velocity_world'], measured['root_orientation_xyzw'], measured['root_com_local'])
        return measured

    def native_joint_observation(self):
        return self.bridge.policy_joint_observation(self.observe())

    def hold_action(self):
        self._assert_thread()
        return self.np.concatenate((self.bridge.policy_joint_observation(self.observe())[0],
            self.np.array([0, 0, 0, .75, 0, 0, 0], dtype=self.np.float32)))

    def set_physics_observer(self, callback):
        self._assert_thread()
        if callback is not None and not callable(callback):
            raise TypeError('Physics observer must be callable')
        self._observer = callback

    def _before_step(self, _dt):
        measured = self.observe()
        if self.physics_steps % 4 == 0:
            self._target = self.bridge.targets(self._action, measured)
            self.control_steps += 1
        efforts = self._pd(self.names, self._target, measured['joint_positions'], measured['joint_velocities'])
        self.robot.apply_action(self.torch.tensor(effort_action_for_robot(self.names, self.command_names, efforts)))
        self.effort_applications += 1

    def _after_step(self, _dt):
        self.physics_steps += 1
        value = self.observe()
        record = {'sequence': self.physics_steps, 'engineSimTimeS': self.sim_time_s,
            'simTimeS': self.physics_steps*.005, 'capturedAtMs': time.time_ns()//1000000,
            'monotonicMs': math.floor(time.monotonic()*1000), 'phase': self.phase,
            'controlSource': self.control_source, 'controlSteps': self.control_steps,
            'effortApplications': self.effort_applications,
            'state': {key: item.tolist() if hasattr(item, 'tolist') else item for key, item in value.items()}}
        self._trace.write(json.dumps(record, allow_nan=False)+'\n'); self._trace.flush()
        if self._observer is not None:
            self._observer()

    def step(self, action50, control_source='native-g1-action'):
        self._assert_thread()
        self.failures.raise_if_failed()
        action = array(action50)
        if action.shape != (50,):
            raise ValueError('Expected one finite native 50D action, with no clipping or rewriting')
        self._action = action.astype(self.np.float32, copy=True)
        self.control_source = str(control_source)
        before = (self.physics_steps, self.control_steps, self.effort_applications)
        self.og.sim.step()
        self.failures.raise_if_failed()
        actual = (self.physics_steps-before[0], self.control_steps-before[1], self.effort_applications-before[2])
        if actual != (4, 1, 4):
            raise RuntimeError('Native control block callback rates mismatch: '+str(actual))
        if self.new_joint_events:
            raise RuntimeError('Unexpected new USD joint/attachment: '+str(self.new_joint_events))
        return self.observe()

    def render_only(self):
        self._assert_thread()
        before = (self.physics_steps, self.control_steps, self.effort_applications, self.sim_time_s)
        self.og.sim.render()
        self.failures.raise_if_failed()
        if before != (self.physics_steps, self.control_steps, self.effort_applications, self.sim_time_s):
            raise RuntimeError('Render-only operation unexpectedly advanced native physics')

    def _update_observer_camera(self):
        position = measured_state(self.robot)['root_position_world']
        chosen = choose_observer_view(self.og.sim.psqi, self.robot_prim_path, position, self.floor_z)
        self.observer.set_position_orientation(self.torch.tensor(chosen['eye']),
            self.torch.tensor(camera_pose_from_view(chosen['eye'], chosen['target'], self.lazy)), frame='world')
        self.metadata['observerCameraConfiguration'] = chosen

    def capture(self):
        self._assert_thread()
        before = (self.physics_steps, self.sim_time_s)
        self._update_observer_camera()
        self.render_only()
        values = {}
        for name, sensor, shape in (('rgb', self.head, (480, 640, 3)), ('third_person', self.observer, (540, 960, 3))):
            observation, _info = sensor.get_obs()
            self.failures.raise_if_failed()
            pixels = array(observation['rgb'])[..., :3]
            if pixels.shape != shape or float(pixels.std()) < .3:
                raise RuntimeError('Native camera missing or flat: '+name)
            values[name] = pixels.astype(self.np.uint8, copy=True)
            if name == 'rgb':
                # Infinite depth is legitimate far/no-return data, not zero.
                depth = observation['depth_linear']
                depth = depth.detach().cpu().numpy() if hasattr(depth, 'detach') else depth
                values['depth'] = self.np.asarray(depth, dtype='<f4').reshape(480, 640).copy()
        if before != (self.physics_steps, self.sim_time_s):
            raise RuntimeError('Sensor observation unexpectedly advanced native physics')
        values.update(physicsSequence=self.physics_steps, simTimeS=self.sim_time_s,
            capturedAtMs=time.time_ns()//1000000, capturedMonotonicMs=math.floor(time.monotonic()*1000))
        return values

    def raycast_closest(self, origin, direction, distance):
        self._assert_thread()
        return self.og.sim.psqi.raycast_closest(tuple(origin), tuple(direction), float(distance))

    def _joint_catalog(self, obj):
        result = []
        for name, joint in obj.joints.items():
            if not joint.is_single_dof or not joint.articulated:
                continue
            # Raw PhysX limits, not OG's convenience fallback for unbounded DOFs.
            limits = joint._articulation_view.get_joint_limits(joint_indices=joint.dof_indices).flatten()
            lower, upper = [float(x) for x in limits]
            result.append({'id': joint.prim_path, 'path': joint.prim_path, 'name': name,
                'type': 'revolute' if joint.is_revolute else 'prismatic',
                'unit': 'rad' if joint.is_revolute else 'm',
                'lower': lower if math.isfinite(lower) else None,
                'upper': upper if math.isfinite(upper) else None,
                'limitsSource': 'live-PhysX-articulation-view'})
        return result

    def catalog(self):
        self._assert_thread()
        result = {}
        for obj in self.env.scene.objects:
            if obj is self.robot:
                continue
            position, quaternion = obj.get_position_orientation(frame='world')
            low, high = obj.aabb
            result[obj.prim_path] = {'id': obj.prim_path, 'label': obj.name,
                'category': obj.category, 'pose': public_pose(position, quaternion),
                'bounds': {'min': array(low).tolist(), 'max': array(high).tolist()},
                'boundsSource': 'native-OG-world-AABB-not-navigation-or-reachability-proof',
                'joints': self._joint_catalog(obj)}
        return result

    def audit_snapshot(self):
        self._assert_thread()
        joints = {}
        for obj in self.env.scene.objects:
            if obj is self.robot:
                continue
            for row in self._joint_catalog(obj):
                joint = obj.joints[row['name']]
                position = array(joint._articulation_view.get_joint_positions(joint_indices=joint.dof_indices)).reshape(-1)
                velocity = array(joint._articulation_view.get_joint_velocities(joint_indices=joint.dof_indices)).reshape(-1)
                joints[row['id']] = {**row, 'position': float(position[0]), 'velocity': float(velocity[0]),
                    'source': 'live-PhysX-articulation-tensor'}
        return {'sceneJoints': joints, 'physicsSequence': self.physics_steps, 'simTimeS': self.sim_time_s,
            'actualControlSteps': self.control_steps, 'actualPhysicsSteps': self.physics_steps,
            'effortApplications': self.effort_applications, 'controlSource': self.control_source,
            'phase': self.phase, 'nonEffortRobotOrResetCalls': deepcopy(self.non_effort_events),
            'newUsdJointEvents': list(self.new_joint_events), 'callbackFailure': self.metadata.get('callbackFailure'),
            'contactsForceVerified': False}

    def close(self):
        if self._closed:
            return
        if threading.get_ident() != self.owner_thread:
            raise RuntimeError('Native session shutdown must run on its owning thread')
        self.phase = 'closing'
        try:
            self.metadata.update(closeRequested=True, actualPhysicsSteps=self.physics_steps,
                actualControlSteps=self.control_steps, effortApplications=self.effort_applications,
                nonEffortRobotOrResetCalls=self.non_effort_events, newUsdJointEvents=self.new_joint_events)
            dump(self.output_dir/'scene-session.json', self.metadata)
        finally:
            try:
                if self._pre is not None: self._pre.unsubscribe()
                if self._post is not None: self._post.unsubscribe()
                if self._notice is not None: self._notice.Revoke()
                if self._trace is not None: self._trace.close()
            finally:
                self._closed = True
                if self.og is not None:
                    self.og.shutdown()
