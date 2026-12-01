"""Private Habitat-Sim VLN adapter bound to reviewed suite contracts.

Only instantiate in an md-ak scheduled worker. Runtime migration and geometry
receipts still require admission before scores. No oracle field is returned to
the EpisodeBridge. The actor receives original instruction via public_goal.
"""
from __future__ import annotations
import hashlib
import json
import math
import os
from pathlib import Path
from types import SimpleNamespace

from evaluator import navigation_metrics
from manifest import digest
from renderer_lease import acquire_renderer, release_renderer


def renderer_gpu_identity(environ=None, query=None):
    """Bind a lane to an allocated index; actual EGL identity is checked after init."""
    import sys
    root = str(Path(__file__).resolve().parents[4])
    if root not in sys.path:
        sys.path.insert(0, root)
    from tools.rsi_infra.gpu_binding import renderer_device
    return renderer_device(environ, query)


def verify_renderer_gpu(device):
    from tools.rsi_infra.gpu_binding import verify_renderer
    return verify_renderer(device)



# Cross-process driver transactions on the same allocated GPU are serialized.
# Both instances stay alive and retain independent contexts/state; idle periods
# occur outside this lock. This is a bounded alternate path for observed dual-
# process readback failures, not a claim of a proven NVIDIA driver root cause.
def gpu_transaction(method):
    import functools
    @functools.wraps(method)
    def call(self, *args, **kwargs):
        if method.__name__ == 'step' and (args[0] if args else kwargs.get('action')) == 'STOP':
            return method(self, *args, **kwargs)
        import fcntl, tempfile
        depth = getattr(self, '_gpu_transaction_depth', 0)
        if depth:
            return method(self, *args, **kwargs)
        gpu = os.environ.get('NAVIGATION_GPU_UUID', os.environ.get('CUDA_VISIBLE_DEVICES', '0'))
        key = hashlib.sha256((os.environ.get('NAVIGATION_SCHEDULER_JOB_ID','software-test') + ':' + gpu).encode()).hexdigest()[:24]
        with open(Path(tempfile.gettempdir()) / ('navigation-gpu-' + key + '.lock'), 'a') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self._gpu_transaction_depth = 1
            try:
                return method(self, *args, **kwargs)
            finally:
                self._gpu_transaction_depth = 0
                fcntl.flock(lock, fcntl.LOCK_UN)
    return call


def verify_file(path, expected):
    path = Path(path)
    actual = hashlib.sha256(path.read_bytes()).hexdigest()
    if actual != expected:
        raise ValueError('FROZEN_INPUT_HASH_MISMATCH')
    return path


def camera_intrinsics(sensor):
    f = sensor['width'] / (2 * math.tan(math.radians(sensor['hfov_degrees']) / 2))
    return [[f, 0., sensor['width'] / 2], [0., f, sensor['height'] / 2], [0., 0., 1.]]


class HabitatSimVLNEnv:
    @acquire_renderer
    @gpu_transaction
    def __init__(self, config):
        if not os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'):
            raise RuntimeError('SCHEDULED_WORKER_REQUIRED')
        self.gpu_allocation = renderer_gpu_identity()
        import habitat_sim as hs
        import magnum as mn
        import numpy as np
        from habitat_sim.utils.common import quat_from_coeffs
        self.hs, self.np, self.quat_from_coeffs = hs, np, quat_from_coeffs
        self.closed, self.sim = False, None
        self.protocol = json.loads(verify_file(config['protocol_path'], config['protocol_file_sha256']).read_text())
        p = self.protocol
        if p['suite'] not in {'r2r_ce', 'rxr_ce'}:
            raise ValueError('VLN_SUITE_REQUIRED')
        if p['contract_sha256'] != digest({k: v for k, v in p.items() if k != 'contract_sha256'}):
            raise ValueError('PROTOCOL_CONTRACT_HASH_MISMATCH')
        self.unit = json.loads(verify_file(config['unit_path'], config['unit_sha256']).read_text())
        if self.unit['suite'] != p['suite']:
            raise ValueError('UNIT_PROTOCOL_MISMATCH')
        self.ep = self.unit['episode'] # Prepared using manifest.runtime_episode.
        self.current_episode = SimpleNamespace(episode_id=self.ep['episode_id'], scene_id=self.ep['scene_id'])
        gt = json.loads(verify_file(config['dense_gt_path'], config['dense_gt_sha256']).read_text())
        self.reference_path = gt['locations']
        self.output = Path(config['private_output']); self.output.mkdir(mode=0o700, parents=True, exist_ok=False)
        self.trace = (self.output/'trajectory.private.jsonl').open('x')
        geometry = verify_file(config['geometry_path'], config['geometry_sha256'])
        stage = json.loads(verify_file(config['stage_config_path'], config['stage_config_sha256']).read_text())
        if any(Path(stage[key]).resolve() != geometry.resolve() for key in ('render_asset', 'collision_asset')):
            raise ValueError('STAGE_GEOMETRY_BINDING_MISMATCH')
        mesh = verify_file(config['navmesh_path'], config['navmesh_sha256'])
        verify_file(config['scene_instance_path'], config['scene_instance_sha256'])
        verify_file(config['dataset_config_path'], config['dataset_config_sha256'])
        cfg = hs.SimulatorConfiguration()
        cfg.scene_dataset_config_file = config['dataset_config_path']
        cfg.scene_id = config['scene_instance_path']
        cfg.enable_physics = False
        cfg.gpu_device_id = self.gpu_allocation['gpu_device_id']
        cfg.allow_sliding = p['motion']['allow_sliding']
        ac = hs.agent.AgentConfiguration()
        ac.height, ac.radius = p['agent']['height_m'], p['agent']['radius_m']
        specs = []
        for key, typ in [('rgb', hs.SensorType.COLOR), ('depth', hs.SensorType.DEPTH)]:
            value = p['sensors'][key]
            spec = hs.CameraSensorSpec(); spec.uuid = key; spec.sensor_type = typ
            spec.resolution = mn.Vector2i(value['height'], value['width'])
            spec.position = mn.Vector3(*value['position_m'])
            spec.orientation = mn.Vector3(*value['orientation_radians'])
            spec.hfov = mn.Deg(value['hfov_degrees'])
            specs.append(spec)
        ac.sensor_specifications = specs
        ac.action_space = {}
        for action in p['actions']:
            if action == 'STOP': continue
            amount = p['motion']['forward_step_m'] if action == 'MOVE_FORWARD' else p['motion']['look_degrees'] if action.startswith('LOOK_') else p['motion']['turn_degrees']
            ac.action_space[action] = hs.agent.ActionSpec(action.lower(), hs.agent.ActuationSpec(amount=amount))
        try:
            self.sim_configuration = hs.Configuration(cfg, [ac])
            self.navmesh_path = str(mesh)
            self.renderer_rebuilds = 0
            self.sim = hs.Simulator(self.sim_configuration)
            self.gpu_allocation = verify_renderer_gpu(self.gpu_allocation)
            if not self.sim.pathfinder.load_nav_mesh(str(mesh)):
                raise ValueError('FROZEN_NAVMESH_LOAD_FAILED')
            settings = self.sim.pathfinder.nav_mesh_settings
            self.loaded_navmesh_settings = {k: getattr(settings, k) for k in
                ('agent_height', 'agent_radius', 'agent_max_climb', 'agent_max_slope', 'cell_height', 'cell_size')}
            for key, expected in {'agent_height': ac.height, 'agent_radius': ac.radius,
                                  **p.get('navmesh_overrides', {})}.items():
                if not math.isclose(getattr(settings, key), expected, rel_tol=1e-6, abs_tol=1e-6):
                    raise ValueError('NAVMESH_PROTOCOL_SETTINGS_MISMATCH')
            self._save_effective_config(config, cfg, ac)
        except BaseException:
            self.close()
            raise
        self.episode_over = False
        self.positions, self.distances = [], []
        self.steps, self.stopped = 0, False

    def _save_effective_config(self, config, cfg, ac):
        sensors = {}
        for spec in ac.sensor_specifications:
            original = self.protocol['sensors'][spec.uuid]
            actual = {**original, 'height': int(spec.resolution[0]), 'width': int(spec.resolution[1]),
                      'hfov_degrees': float(spec.hfov), 'position_m': list(spec.position),
                      'orientation_radians': list(spec.orientation)}
            sensors[spec.uuid] = actual
        runtime = {**self.protocol, 'agent': {'height_m': ac.height, 'radius_m': ac.radius},
                   'sensors': sensors, 'motion': {**self.protocol['motion'], 'allow_sliding': cfg.allow_sliding}}
        # Compare numerically (float32 sensor heights may round), retain actuals.
        self.effective = {'renderer_lease': dict(self.renderer_lease_evidence), 'gpu_allocation': self.gpu_allocation, 'schema': 'navigation.vln-effective-runtime.v1', 'habitat_sim': self.hs.__version__,
                          'protocol_sha256': self.protocol['contract_sha256'], 'requested_contract': self.protocol,
                          'effective_contract': runtime, 'geometry_sha256': config['geometry_sha256'],
                          'navmesh_sha256': config['navmesh_sha256'], 'passed': False,
                          'stage_config_sha256': config['stage_config_sha256'],
                          'loaded_navmesh_settings': self.loaded_navmesh_settings,
                          'status': 'measured_requires_outer_runtime_migration_admission'}
        (self.output/'effective-config.json').write_text(json.dumps(self.effective, indent=2)+'\n')

    def _observation(self, raw):
        c = self.protocol['sensors']['depth']
        depth = self.np.clip(raw['depth'], c['min_depth_m'], c['max_depth_m'])
        if c['normalize_depth']:
            depth = (depth - c['min_depth_m']) / (c['max_depth_m'] - c['min_depth_m'])
        return {'rgb': self.np.array(raw['rgb'][..., :3],copy=True,order='C'), 'depth': self.np.array(depth[..., None],copy=True,order='C')}

    def _record_position(self, action):
        position = self.sim.get_agent(0).get_state().position.copy()
        path = self.hs.MultiGoalShortestPath()
        path.requested_start = position
        path.requested_ends = self.np.asarray([g['position'] for g in self.ep['goals']], dtype=self.np.float32)
        if not self.sim.pathfinder.find_path(path) or not math.isfinite(path.geodesic_distance):
            raise ValueError('OFFICIAL_GOAL_GEODESIC_UNAVAILABLE')
        self.positions.append(position.tolist()); self.distances.append(float(path.geodesic_distance))
        self.trace.write(json.dumps({'action': action, 'primitive_step': self.steps,
                                     'position': position.tolist(), 'goal_distance': self.distances[-1]})+'\n')
        self.trace.flush()

    @gpu_transaction
    def reset(self):
        if self.positions:
            raise ValueError('TRIAL_RESET_NOT_PERMITTED')
        state = self.hs.AgentState()
        state.position = self.np.asarray(self.ep['start_position'])
        state.rotation = self.quat_from_coeffs(self.np.asarray(self.ep['start_rotation']))
        self.sim.initialize_agent(0, state)
        self._record_position(None)
        return self._observation(self.sim.get_sensor_observations())

    @gpu_transaction
    def step(self, action):
        if self.episode_over or action not in self.protocol['actions']:
            raise ValueError('INVALID_OR_TERMINAL_ACTION')
        raw = None if action == 'STOP' else self.sim.step(action)
        self.steps += 1
        self.stopped = action == 'STOP'
        self.episode_over = self.stopped or self.steps >= self.protocol['max_primitive_steps']
        self._record_position(action)
        return None if raw is None else self._observation(raw)

    @gpu_transaction
    def read_current(self):
        # Poison only persistent sensor readback destinations before the actual
        # synchronous getter. A failed write must not masquerade as an old image.
        import hashlib, inspect, ctypes
        diagnostics = {'buffers':{}, 'context':{}, 'gpu_transaction_serialized':True}
        if not hasattr(self,'gpu_identity'):
            import subprocess
            try:
                report=subprocess.run(['nvidia-smi','--query-gpu=index,uuid,pci.bus_id,name,driver_version,memory.total','--format=csv,noheader'],capture_output=True,text=True,timeout=3,check=True)
                self.gpu_identity=report.stdout.strip().splitlines()
            except Exception as error:self.gpu_identity={'error_type':type(error).__name__}
        diagnostics['gpu_identity']=self.gpu_identity
        sensors = getattr(self.sim, '_sensors', {})
        for name, sensor in sensors.items():
            buffer = getattr(sensor, '_buffer', None)
            if isinstance(buffer, self.np.ndarray):
                buffer.fill(self.np.nan if self.np.issubdtype(buffer.dtype, self.np.floating) else 239)
                diagnostics['buffers'][name] = {'shape':list(buffer.shape),'dtype':str(buffer.dtype),'poisoned':True}
            else: diagnostics['buffers'][name] = {'poisoned':False}
            try:
                source=Path(inspect.getfile(type(sensor)))
                diagnostics['buffers'][name]['source_sha256']=hashlib.sha256(source.read_bytes()).hexdigest()
            except Exception: pass
        try:
            egl=ctypes.CDLL('libEGL.so.1');egl.eglGetCurrentContext.restype=ctypes.c_void_p
            diagnostics['context']['egl_context_present']=bool(egl.eglGetCurrentContext())
            gl=ctypes.CDLL('libGL.so.1');gl.glGetString.restype=ctypes.c_char_p
            diagnostics['context']['renderer']=(gl.glGetString(0x1F01) or b'').decode(errors='replace')
            diagnostics['context']['pre_error']=int(gl.glGetError())
            gl.glFinish()
            diagnostics['context']['pre_read_finish']=True
        except Exception as error:diagnostics['context']['error_type']=type(error).__name__
        raw=self.sim.get_sensor_observations()
        try:
            gl.glFinish()
            diagnostics['context']['post_error']=int(gl.glGetError())
        except Exception:pass
        for name, value in raw.items():
            if isinstance(value,self.np.ndarray):
                diagnostics['buffers'].setdefault(name,{})['sentinel_values_after']=int(self.np.isnan(value).sum() if self.np.issubdtype(value.dtype,self.np.floating) else (value==239).sum())
        self.readback_diagnostics=diagnostics
        return self._observation(raw)

    @gpu_transaction
    def rebuild_renderer_same_state(self):
        # Same owner thread. This does not reset the logical episode or execute motion.
        import copy
        if self.renderer_rebuilds >= 2:
            raise RuntimeError('RENDERER_REBUILD_BUDGET_EXHAUSTED')
        state = copy.deepcopy(self.sim.get_agent(0).get_state())
        def signature(value):
            return (value.position.tolist(), str(value.rotation),
                    sorted((key, item.position.tolist(), str(item.rotation)) for key,item in value.sensor_states.items()))
        before = signature(state)
        self.renderer_rebuilds += 1
        self.sim.close(destroy=True)
        self.sim = self.hs.Simulator(self.sim_configuration)
        self.gpu_allocation = verify_renderer_gpu(self.gpu_allocation)
        if not self.sim.pathfinder.load_nav_mesh(self.navmesh_path):
            raise RuntimeError('REBUILD_NAVMESH_LOAD_FAILED')
        self.sim.get_agent(0).set_state(state, reset_sensors=False, infer_sensor_states=False)
        if before != signature(self.sim.get_agent(0).get_state()):
            raise RuntimeError('REBUILD_STATE_CHANGED')
        return {'same_agent_and_sensor_state': True, 'rebuild_number': self.renderer_rebuilds}

    def get_metrics(self):
        from fastdtw import fastdtw
        return navigation_metrics(self.positions, self.distances, stopped=self.stopped,
                                  success_distance=self.protocol['metrics']['success_distance_m'],
                                  reference_path=self.reference_path, dtw_function=fastdtw)

    @release_renderer
    @gpu_transaction
    def close(self):
        if not self.closed:
            if self.sim is not None: self.sim.close(destroy=True)
            if hasattr(self, 'trace'): self.trace.close()
            self.closed = True


def make_env(config):
    return HabitatSimVLNEnv(config['env'])
