"""Unscored, fixed-action Habitat transport fixture. Not a robot agent."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import sys
import time
import traceback


def run():
    import habitat_sim as hs
    import magnum as mn
    import numpy as np
    from PIL import Image
    from habitat_sim.utils.common import quat_from_coeffs
    config = json.loads(Path(sys.argv[1]).read_text())
    env = json.loads(Path(config['env_path']).read_text())
    protocol = json.loads(Path(env['protocol_path']).read_text())
    episode = json.loads(Path(env['unit_path']).read_text())['episode']
    sim_config = hs.SimulatorConfiguration()
    sim_config.scene_dataset_config_file = env['dataset_config_path']
    sim_config.scene_id = env['scene_instance_path']
    sim_config.enable_physics = False
    sim_config.gpu_device_id = 0
    agent = hs.agent.AgentConfiguration()
    agent.height = protocol['agent']['height_m']
    agent.radius = protocol['agent']['radius_m']
    specs = []
    for name, sensor_type in [('rgb', hs.SensorType.COLOR), ('depth', hs.SensorType.DEPTH)]:
        sensor = protocol['sensors'][name]
        spec = hs.CameraSensorSpec()
        spec.uuid, spec.sensor_type = name, sensor_type
        spec.resolution = mn.Vector2i(sensor['height'], sensor['width'])
        spec.position = mn.Vector3(*sensor['position_m'])
        spec.orientation = mn.Vector3(*sensor['orientation_radians'])
        spec.hfov = mn.Deg(sensor['hfov_degrees'])
        specs.append(spec)
    agent.sensor_specifications = specs
    agent.action_space = {a: hs.agent.ActionSpec(a.lower(), hs.agent.ActuationSpec(amount=protocol['motion']['turn_degrees']))
                          for a in ('TURN_LEFT', 'TURN_RIGHT')}
    construction = time.monotonic()
    sim = hs.Simulator(hs.Configuration(sim_config, [agent]))
    sim.pathfinder.load_nav_mesh(env['navmesh_path'])
    construction = time.monotonic() - construction
    task_id, sequence = None, 0

    def emit(value):
        print(json.dumps(value, separators=(',', ':')), flush=True)

    emit({'ready': True, 'pid': os.getpid(), 'construct_s': construction,
          'habitat_version': hs.__version__, 'clock_policy': 'step_driven',
          'fixture': 'fixed_action_transport_not_navigation_score'})
    try:
        for line in sys.stdin:
            request = json.loads(line)
            try:
                method = request['method']
                if method == 'close':
                    sim.close(destroy=True)
                    sim = None
                    emit({'released': True})
                    return
                if method == 'begin':
                    task_id, sequence = request['task_id'], 0
                    state = hs.AgentState()
                    state.position = np.asarray(episode['start_position'])
                    state.rotation = quat_from_coeffs(np.asarray(episode['start_rotation']))
                    sim.initialize_agent(0, state)
                    emit({'task_id': task_id, 'sequence': sequence})
                    continue
                if method != 'step' or request['task_id'] != task_id:
                    raise ValueError('FIXTURE_IDENTITY_MISMATCH')
                start = time.monotonic()
                action = 'TURN_LEFT' if sequence % 2 == 0 else 'TURN_RIGHT'
                raw = sim.step(action)
                # Force current GPU readback; do not count a cached PNG as rendering.
                raw = sim.get_sensor_observations()
                rgb = np.array(raw['rgb'][..., :3], copy=True)
                depth = np.array(raw['depth'], copy=True)
                # The GL owner stays in this process for its entire lifetime.
                import ctypes
                gl = ctypes.CDLL('libGL.so.1')
                gl.glFinish()
                step_readback_wall_s = time.monotonic() - start
                sequence += 1
                encoded = io.BytesIO()
                Image.fromarray(rgb).save(encoded, format='PNG')
                data = encoded.getvalue()
                emit({'task_id': task_id, 'sequence': sequence, 'action': action,
                      'step_readback_wall_s': step_readback_wall_s, 'stage_finished_epoch': time.time(),
                      'rgb_sha256': hashlib.sha256(rgb.tobytes()).hexdigest(),
                      'png_sha256': hashlib.sha256(data).hexdigest(),
                      'rgb_std': float(rgb.std()), 'depth_finite': float(np.isfinite(depth).mean()),
                      'rgb_shape': list(rgb.shape), 'depth_shape': list(depth.shape),
                      'image_base64': base64.b64encode(data).decode(), 'pid': os.getpid()})
            except Exception as exc:
                emit({'error': type(exc).__name__, 'task_id': request.get('task_id')})
    finally:
        if sim is not None:
            sim.close(destroy=True)


if __name__ == '__main__':
    run()
