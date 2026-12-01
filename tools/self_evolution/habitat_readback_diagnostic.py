"""Actor-free same-pose readback diagnosis; never changes benchmark inputs."""
from pathlib import Path
import ctypes
import json


def install_gl_debug(env, output):
    """Record the driver's failing GL operation, without replacing rendering."""
    gl = ctypes.CDLL('libGL.so.1')
    path = Path(output) / 'gl-debug.jsonl'
    def write(row):
        with path.open('a') as stream:
            stream.write(json.dumps(row) + '\n')
    write({'initial_error': gl.glGetError()})
    callback_type = ctypes.CFUNCTYPE(None, ctypes.c_uint, ctypes.c_uint,
        ctypes.c_uint, ctypes.c_uint, ctypes.c_int, ctypes.c_char_p, ctypes.c_void_p)
    def callback(source, typ, identity, severity, length, message, _):
        if severity == 0x826B: return  # Driver notification noise is not a failure.
        write({'source': source, 'type': typ, 'id': identity, 'severity': severity,
               'message': message[:length].decode(errors='replace')})
    env._diagnostic_gl_callback = callback_type(callback)
    gl.glDebugMessageCallback.argtypes = [callback_type, ctypes.c_void_p]
    gl.glDebugMessageCallback(env._diagnostic_gl_callback, None)
    gl.glEnable(0x92E0)
    gl.glEnable(0x8242)


def minimal_capture(config, output, *, single_rgb=False, direct_glb=False, skip_depth_read=False):
    """Use Habitat directly without the benchmark environment or readback shim."""
    import habitat_sim as hs
    import numpy as np
    import magnum as mn
    from types import SimpleNamespace
    from PIL import Image
    from habitat_sim.utils.common import quat_from_coeffs
    p = json.loads(Path(config['protocol_path']).read_text())
    ep = json.loads(Path(config['unit_path']).read_text())['episode']
    cfg = hs.SimulatorConfiguration()
    cfg.scene_id = config['geometry_path'] if direct_glb else config['scene_instance_path']
    if not direct_glb: cfg.scene_dataset_config_file = config['dataset_config_path']
    cfg.enable_physics = False
    agent = hs.agent.AgentConfiguration()
    sensors = []
    for name in ['rgb'] if single_rgb else ['rgb', 'depth']:
        value = p['sensors'][name]
        spec = hs.CameraSensorSpec()
        spec.uuid = name
        spec.sensor_type = hs.SensorType.COLOR if name == 'rgb' else hs.SensorType.DEPTH
        spec.resolution = mn.Vector2i(value['height'], value['width'])
        spec.position = mn.Vector3(*value['position_m'])
        spec.orientation = mn.Vector3(*value['orientation_radians'])
        spec.hfov = mn.Deg(value['hfov_degrees'])
        sensors.append(spec)
    agent.sensor_specifications = sensors
    sim = hs.Simulator(hs.Configuration(cfg, [agent]))
    (Path(output) / 'graphics-libraries.txt').write_text('\n'.join(sorted(set(
        line.split()[-1] for line in Path('/proc/self/maps').read_text().splitlines()
        if any(word in line.lower() for word in ('libgl', 'libegl', 'nvidia', 'magnum', 'habitat_sim_bindings'))))) + '\n')
    callback_owner = SimpleNamespace()
    try:
        install_gl_debug(callback_owner, output)
        state = hs.AgentState()
        state.position = ep['start_position']
        state.rotation = quat_from_coeffs(np.array(ep['start_rotation']))
        sim.initialize_agent(0, state)
        rows = []
        for i in range(4):
            if skip_depth_read:
                for sensor in sim._sensors.values(): sensor.draw_observation()
                rgb = sim._sensors['rgb'].get_observation()[..., :3].copy()
            else:
                rgb = sim.get_sensor_observations()['rgb'][..., :3].copy()
            Image.fromarray(rgb).save(Path(output) / f'{i}-minimal-rgb.png')
            rows.append({'index': i, 'mean': float(rgb.mean()), 'std': float(rgb.std())})
        (Path(output) / 'minimal-capture.json').write_text(json.dumps(
            {'single_rgb': single_rgb, 'direct_glb': direct_glb,
             'skip_depth_read': skip_depth_read, 'frames': rows}, indent=2) + '\n')
    finally:
        sim.close()


def body_capture(env, output):
    """Unscored outer authoring probe through the actual body request methods."""
    from backend import EpisodeBridge, png_encoder
    from sim_env import camera_intrinsics
    from startup_guard import assess
    from PIL import Image
    output = Path(output)
    p = env.protocol
    depth = p['sensors']['depth']
    contract = {'unit_id': env.unit['unit_id'], 'suite': p['suite'],
        'episode_id': env.ep['episode_id'], 'scene_id': env.ep['scene_id'],
        'protocol_sha256': p['contract_sha256'], 'max_steps': p['max_primitive_steps'],
        'wall_seconds': 120, 'actions': p['actions'], 'observation_keys': ['rgb', 'depth'],
        'depth': {'normalized': depth['normalize_depth'], 'min_m': depth['min_depth_m'],
                  'max_m': depth['max_depth_m']},
        'intrinsics': camera_intrinsics(p['sensors']['rgb']), 'depth_intrinsics': camera_intrinsics(depth),
        'rgb_depth_registered': True, 'input_acquisition': 'same-state-renderer-recovery-v2'}
    events = []
    bridge = EpisodeBridge(env, contract, png_encoder(contract), events.append)
    rows = []
    try:
        admitted = bridge.admit()
        for index, action in enumerate([None, 'TURN_LEFT', 'TURN_RIGHT']):
            if action:
                bridge.request('act', {'action': action, 'repeat': 1, 'invocation_id': f'authoring-{index}'})
            observed = bridge.request('observe', {})
            frame = bridge.last_observation
            Image.fromarray(frame['rgb']).save(output / f'{index}-body-rgb.png')
            rows.append({'index': index, 'action': action, 'observation_sequence': observed['observation_sequence'],
                         'triage': assess(frame['rgb'], frame['depth'], contract)})
        stopped = bridge.request('act', {'action': 'STOP', 'repeat': 1, 'invocation_id': 'authoring-stop'})
    finally:
        released = bridge.finish('unscored_authoring_probe_end')
        (output / 'body-probe.json').write_text(json.dumps({'scored': False, 'actor_started': False,
            'frames': rows, 'events': events, 'release': released}, indent=2) + '\n')


def inspect_readback(env, output):
    import numpy as np
    from PIL import Image
    output = Path(output)
    gl = ctypes.CDLL('libGL.so.1')
    gl.glReadPixels.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                               ctypes.c_uint, ctypes.c_uint, ctypes.c_void_p]
    def integer(name):
        value = ctypes.c_int()
        gl.glGetIntegerv(name, ctypes.byref(value))
        return value.value
    rows = []
    def retain(name, value):
        a = np.asarray(value)
        path = output / (name + '.png')
        if a.dtype == np.uint8: Image.fromarray(a[..., :3]).save(path)
        rows.append({'name': name, 'shape': list(a.shape), 'min': float(a.min()),
                     'max': float(a.max()), 'mean': float(a.mean()), 'std': float(a.std()),
                     'channels_mean': a.mean(axis=(0, 1)).tolist(), 'gl_error': gl.glGetError(),
                     'read_framebuffer': integer(0x8CAA), 'draw_framebuffer': integer(0x8CA6),
                     'read_buffer': integer(0x0C02), 'pack_buffer': integer(0x88ED)})
    sensor = env.sim._sensors['rgb']
    target = sensor._sensor_object.render_target
    retain('native-rgba', sensor.get_observation().copy())
    sensor.draw_observation()
    retain('immediate-rgba', sensor.get_observation().copy())
    h, w = sensor._buffer.shape[:2]
    direct = np.full((h, w, 4), 239, np.uint8)
    gl.glReadPixels(0, 0, w, h, 0x1908, 0x1401, ctypes.c_void_p(direct.ctypes.data))
    retain('direct-gl-rgba', direct[::-1].copy())
    # A separately allocated image view tests the Python buffer/view bridge.
    import magnum as mn
    separate = np.full((h, w, 4), 239, np.uint8)
    view = mn.MutableImageView2D(mn.PixelFormat.RGBA8_UNORM, mn.Vector2i(w, h), separate.reshape(h, -1))
    target.read_frame_rgba(view)
    retain('separate-view-rgba', separate[::-1].copy())
    state = env.sim.get_agent(0).get_state()
    # Explicit development interventions below; preserve the original capture
    # above and never present these frames as benchmark observations.
    import copy
    from habitat_sim.utils.common import quat_from_angle_axis
    mn.gl.Renderer.disable(mn.gl.Renderer.Feature.FACE_CULLING)
    sensor.draw_observation()
    retain('diagnostic-no-face-culling', sensor.get_observation().copy())
    for label, height, yaw in [('lower-camera', -.5, 0.), ('upper-camera', .5, 0.),
                               ('yaw-90', 0., np.pi / 2)]:
        changed = copy.deepcopy(state)
        changed.position[1] += height
        changed.rotation = quat_from_angle_axis(yaw, np.array([0., 1., 0.])) * state.rotation
        env.sim.get_agent(0).set_state(changed)
        sensor.draw_observation()
        retain('diagnostic-' + label, sensor.get_observation().copy())
    env.sim.get_agent(0).set_state(state, reset_sensors=False, infer_sensor_states=False)
    evidence = {'rows': rows, 'render_target_methods': dir(target),
                'buffer_address': sensor._buffer.ctypes.data,
                'numpy_version': np.__version__,
                'agent_position': state.position.tolist(), 'agent_rotation': str(state.rotation),
                'sensor_states': {k: {'position': v.position.tolist(), 'rotation': str(v.rotation)}
                                  for k, v in state.sensor_states.items()}}
    (output / 'readback-diagnostic.json').write_text(json.dumps(evidence, indent=2) + '\n')
    return evidence
