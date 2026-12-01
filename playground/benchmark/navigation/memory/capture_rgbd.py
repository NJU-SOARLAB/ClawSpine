"""Scheduled, unscored development sensor fixture. Not a navigation actor."""
from pathlib import Path
import argparse
import gzip
import hashlib
import json
import os
import time
import numpy as np
from PIL import Image
import habitat_sim as hs
import magnum as mn
from habitat_sim.utils.common import quat_from_coeffs


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    base = Path(os.environ['NAVIGATION_RUN_NAS'])
    args.output.mkdir(mode=0o700, parents=True, exist_ok=False)
    runtime = base / 'runtime/navigation-axis-v1'
    registry = json.loads((runtime / 'scene-registry.json').read_text())
    row = next(row for row in registry['scenes'] if row['scene_id'] == '17DRP5sb8fy')
    admission = json.loads(Path(os.environ['SCENE_ADMISSION']).read_text())
    admitted = next(item for item in admission['scenes'] if item['scene_id'] == row['scene_id'])
    assert hashlib.sha256(Path(row['navmesh_path']).read_bytes()).hexdigest() == admitted['navmesh_sha256']
    annotations = base / 'datasets/r2r_ce/extracted/R2R_VLNCE_v1-3/train/train.json.gz'
    with gzip.open(annotations, 'rt') as stream:
        episode = next(item for item in json.load(stream)['episodes'] if row['scene_id'] in item['scene_id'])
    cfg = hs.SimulatorConfiguration()
    cfg.scene_dataset_config_file = str(runtime / 'navigation.scene_dataset_config.json')
    cfg.scene_id = row['scene_instance_path']; cfg.enable_physics = False; cfg.gpu_device_id = 0
    agent = hs.agent.AgentConfiguration(); agent.height = 1.5; agent.radius = .1
    specs = []
    for key, kind, size in [('rgb', hs.SensorType.COLOR, 224), ('depth', hs.SensorType.DEPTH, 256)]:
        sensor = hs.CameraSensorSpec(); sensor.uuid = key; sensor.sensor_type = kind
        sensor.resolution = mn.Vector2i(size, size); sensor.position = mn.Vector3(0, 1.5, 0)
        sensor.hfov = mn.Deg(90); specs.append(sensor)
    agent.sensor_specifications = specs
    agent.action_space = {'TURN_LEFT': hs.agent.ActionSpec('turn_left', hs.agent.ActuationSpec(amount=15.))}
    simulator = hs.Simulator(hs.Configuration(cfg, [agent]))
    frames = []
    try:
        assert simulator.pathfinder.load_nav_mesh(row['navmesh_path'])
        state = hs.AgentState(); state.position = np.asarray(episode['start_position'])
        state.rotation = quat_from_coeffs(np.asarray(episode['start_rotation']))
        simulator.initialize_agent(0, state)
        for index in range(2):
            observation = simulator.get_sensor_observations() if index == 0 else simulator.step('TURN_LEFT')
            timestamp = time.monotonic()
            rgb_name, depth_name = f'rgb-{index}.png', f'depth-{index}.npy'
            Image.fromarray(np.asarray(observation['rgb'])[..., :3]).save(args.output / rgb_name)
            np.save(args.output / depth_name, np.asarray(observation['depth']).squeeze().astype(np.float32))
            frames.append(dict(observation_id=f'memory-development-sentinel:{index}', timestamp_seconds=timestamp,
                               rgb=rgb_name, depth=depth_name,
                               intrinsics=[[112., 0, 112.], [0, 112., 112.], [0, 0, 1]],
                               depth_intrinsics=[[128., 0, 128.], [0, 128., 128.], [0, 0, 1]],
                               rgb_depth_registered=True,
                               sha256={name: hashlib.sha256((args.output / name).read_bytes()).hexdigest()
                                       for name in [rgb_name, depth_name]}))
    finally:
        simulator.close()
    (args.output / 'frames.json').write_text(json.dumps(dict(schema='navigation.memory-rgbd-fixture.v1',
        scored=False, native_dsh=False, purpose='real sensor/detector/prefix admission only',
        simulator_version=hs.__version__, frames=frames, primitive_actions=['TURN_LEFT'], released=True), indent=2) + '\n')
    print(json.dumps(dict(captured_frames=len(frames), released=True, scored=False)))


if __name__ == '__main__':
    main()
