"""Unscored, actor-free diagnosis of native RGB readback at a frozen pose.

Runs only through an authorized scheduled development worker. Each variant has a
fresh process and private output. A flat-shader variant is an explicit diagnostic
intervention, never a benchmark result or an implicit runtime repair.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import time

REPO = Path(__file__).resolve().parents[2]
if str(REPO) not in sys.path:
    sys.path.insert(0, str(REPO))
from tools.self_evolution.habitat_adapter import binding, read_bound
from tools.self_evolution.worker import Execution, _atomic_json, failure

DEFAULT_VARIANTS = ('original', 'original-repeat', 'isolated-original', 'isolated-flat')
VARIANTS = (*DEFAULT_VARIANTS,
            'isolated-unlit', 'isolated-flat-unlit', 'isolated-local',
            'isolated-minimal-rgb', 'isolated-minimal-rgbd', 'isolated-minimal-glb',
            'isolated-minimal-no-depth-read', 'isolated-driver-default',
            'isolated-cache-off', 'isolated-thread-off', 'isolated-cache-thread-off',
            'isolated-driver-unset', 'isolated-cache-off-thread-unset', 'isolated-thread-off-cache-unset')


def variant_config(original, output, variant):
    """Write new derived configs; do not mutate frozen scene or task inputs."""
    if variant not in VARIANTS:
        raise ValueError('UNKNOWN_RENDER_PROBE_VARIANT')
    output = Path(output)
    config = {**original, 'private_output': str(output / 'body-private')}
    if not variant.startswith('isolated-'):
        return config
    dataset_path = Path(original['dataset_config_path'])
    dataset = read_bound({'path': str(dataset_path), 'sha256': original['dataset_config_sha256']})
    # The known VLN dataset has paths plus absolute semantic descriptors. Reject
    # additional registries rather than accidentally change their relative base.
    if set(dataset) - {'stages', 'scene_instances', 'semantic_scene_descriptor_instances'}:
        raise ValueError('UNSUPPORTED_PROBE_DATASET_REGISTRY')
    derived = output / 'derived-scene'
    if variant == 'isolated-local':
        import tempfile
        local = Path(tempfile.mkdtemp(prefix='render-asset-'))
        for key in ('geometry', 'navmesh'):
            target = local / Path(original[key + '_path']).name
            shutil.copyfile(original[key + '_path'], target)
            if binding(target)['sha256'] != original[key + '_sha256']:
                raise ValueError('LOCAL_ASSET_COPY_CHANGED')
            config[key + '_path'] = str(target)
    for field, folder in [('stage_config', 'stages'), ('scene_instance', 'scenes')]:
        source = Path(original[field + '_path'])
        content = read_bound({'path': str(source), 'sha256': original[field + '_sha256']})
        if field == 'stage_config' and variant == 'isolated-local':
            content['render_asset'] = config['geometry_path']
            content['collision_asset'] = config['geometry_path']
        if field == 'stage_config' and variant in {'isolated-flat', 'isolated-flat-unlit'}:
            content['shader_type'] = 'flat'
            content['force_flat_shading'] = True
        target = derived / folder / source.name
        _atomic_json(target, content)
        config[field + '_path'] = str(target)
        config[field + '_sha256'] = binding(target)['sha256']
        dataset['stages' if field == 'stage_config' else 'scene_instances'] = {
            **dataset.get('stages' if field == 'stage_config' else 'scene_instances', {}),
            'paths': {'.json': [str(target.parent)]}}
    target = derived / 'probe.scene_dataset_config.json'
    _atomic_json(target, dataset)
    config['dataset_config_path'] = str(target)
    config['dataset_config_sha256'] = binding(target)['sha256']
    return config


class RenderProbeAdapter:
    def __init__(self, config):
        self.config = dict(config)
        self.active = None

    def prepare(self):
        self.index = read_bound(binding(self.config['runtime_index']))
        self.variants = tuple(self.config.get('probe_variants', DEFAULT_VARIANTS))
        if not self.variants or any(v not in VARIANTS for v in self.variants):
            raise ValueError('INVALID_RENDER_PROBE_VARIANTS')

    def run(self, unit, episode):
        episode = Path(episode)
        unit_id = unit.get('episode_id', unit.get('id'))
        runtime = self.index['units'][unit_id]
        if runtime['env_factory'] != 'sim_env:make_env':
            raise ValueError('RENDER_PROBE_REQUIRES_VLN_ENV')
        config = read_bound(runtime['env_config'])
        results = []
        for variant in self.variants:
            directory = episode / variant
            directory.mkdir(parents=True, exist_ok=False)
            path = directory / 'probe-input.json'
            _atomic_json(path, {'env': config, 'variant': variant,
                               'readback_diagnostic': bool(self.config.get('readback_diagnostic')),
                               'body_probe': bool(self.config.get('body_probe')),
                               'plain_reads': bool(self.config.get('plain_reads'))})
            spec = {'argv': [os.environ['HABITAT_PYTHON'], str(Path(__file__).resolve()),
                             'capture', str(path), str(directory), '{result_file}'],
                    'cwd': str(REPO), 'timeout_seconds': self.config.get('probe_timeout_seconds', 100),
                    'log_tail_bytes': 65536,
                    'env_from': {'PYTHONPATH': 'HABITAT_EXTRA_PYTHONPATH'}}
            self.active = Execution(spec, directory / 'execution', self.config.get('deadline_epoch')).start()
            try:
                while (result := self.active.poll()) is None:
                    time.sleep(.05)
            except BaseException:
                self.active.cancel('render probe interrupted')
                raise
            finally:
                self.active = None
            results.append({'variant': variant, **result})
            _atomic_json(episode / 'render-probe.json', {'scored': False, 'unit_id': unit_id, 'variants': results})
        failures = [r for r in results if r['outcome'] != 'completed']
        return {'outcome': 'infra_error' if failures else 'completed', 'evaluations': [], 'usage': [],
                'failure': failures[0].get('failure') if failures else None,
                'artifacts': {'render_probe': str(episode / 'render-probe.json')},
                'release': {'all_variant_processes_ended': True}, 'scored': False}

    def close(self):
        if self.active is not None:
            self.active.cancel('render probe closed')
            self.active = None
        return {'released': True, 'actor_started': False}


def factory(config):
    return RenderProbeAdapter(config)


def capture(input_path, output, result_path):
    if not os.environ.get('NAVIGATION_SCHEDULER_JOB_ID'):
        raise RuntimeError('SCHEDULED_WORKER_REQUIRED')
    import numpy as np
    from PIL import Image
    habitat = REPO / 'playground/benchmark/navigation/habitat'
    sys.path.insert(0, str(habitat))
    from sim_env import HabitatSimVLNEnv, camera_intrinsics
    from startup_guard import assess
    from step_telemetry import step_snapshot
    data = json.loads(Path(input_path).read_text())
    if data['variant'] in {'isolated-driver-default', 'isolated-cache-off',
                           'isolated-thread-off', 'isolated-cache-thread-off'}:
        os.environ['__GL_SHADER_DISK_CACHE'] = '0' if 'cache' in data['variant'] else '1'
        os.environ['__GL_THREADED_OPTIMIZATIONS'] = '0' if 'thread' in data['variant'] else '1'
    if data['variant'] in {'isolated-driver-unset', 'isolated-cache-off-thread-unset', 'isolated-thread-off-cache-unset'}:
        for key in ('__GL_SHADER_DISK_CACHE', '__GL_THREADED_OPTIMIZATIONS'):
            os.environ.pop(key, None)
        if data['variant'] == 'isolated-cache-off-thread-unset': os.environ['__GL_SHADER_DISK_CACHE'] = '0'
        if data['variant'] == 'isolated-thread-off-cache-unset': os.environ['__GL_THREADED_OPTIMIZATIONS'] = '0'
    output = Path(output)
    config = variant_config(data['env'], output, data['variant'])
    _atomic_json(output / 'effective-probe-input.json', config)
    _atomic_json(output / 'driver-environment.json', {key: os.environ.get(key) for key in (
        '__GL_SHADER_DISK_CACHE', '__GL_SHADER_DISK_CACHE_PATH', '__GL_THREADED_OPTIMIZATIONS',
        'MAGNUM_GPU_VALIDATION', 'LD_LIBRARY_PATH')})
    env = None
    rows = []
    start = time.monotonic()
    result = {'outcome': 'completed', 'evaluations': [], 'usage': [], 'scored': False,
              'artifacts': {'frames': str(output / 'frames.json')}, 'release': {}}
    try:
        if data['variant'].startswith('isolated-minimal-'):
            from tools.self_evolution.habitat_readback_diagnostic import minimal_capture
            minimal_capture(config, output, single_rgb=data['variant'] in {'isolated-minimal-rgb', 'isolated-minimal-glb'},
                            direct_glb=data['variant'] == 'isolated-minimal-glb',
                            skip_depth_read=data['variant'] == 'isolated-minimal-no-depth-read')
            result['artifacts'] = {'frames': str(output / 'minimal-capture.json')}
            result['release'] = {'environment_closed': True, 'actor_started': False}
            _atomic_json(Path(result_path), result)
            return 0
        if data['variant'] in {'isolated-unlit', 'isolated-flat-unlit'}:
            import habitat_sim as hs
            original_simulator = hs.Simulator
            def unlit_simulator(configuration):
                configuration.sim_cfg.scene_light_setup = 'no_lights'
                configuration.sim_cfg.override_scene_light_defaults = True
                return original_simulator(configuration)
            hs.Simulator = unlit_simulator
            try:
                env = HabitatSimVLNEnv(config)
            finally:
                hs.Simulator = original_simulator
        else:
            env = HabitatSimVLNEnv(config)
        if data.get('body_probe'):
            from tools.self_evolution.habitat_readback_diagnostic import body_capture
            body_capture(env, output)
            result['artifacts'] = {'body_probe': str(output / 'body-probe.json')}
            _atomic_json(Path(result_path), result)
            return 0
        if data.get('readback_diagnostic'):
            from tools.self_evolution.habitat_readback_diagnostic import install_gl_debug
            install_gl_debug(env, output)
        sensors = env.protocol['sensors']; depth = sensors['depth']
        contract = {'depth': {'normalized': depth['normalize_depth'], 'min_m': depth['min_depth_m'],
                              'max_m': depth['max_depth_m']},
                    'intrinsics': camera_intrinsics(sensors['rgb']),
                    'depth_intrinsics': camera_intrinsics(depth)}
        for index in range(4):
            frame = (env.reset() if index == 0 else
                     env._observation(env.sim.get_sensor_observations()) if data.get('plain_reads') else env.read_current())
            frame = {key: np.array(value, copy=True) for key, value in frame.items()}
            path = output / f'{index}-rgb.png'
            Image.fromarray(frame['rgb']).save(path)
            np.savez_compressed(output / f'{index}-rgbd.npz', **frame)
            rows.append({'index': index, 'png': str(path), 'png_sha256': binding(path)['sha256'],
                         'elapsed_seconds': time.monotonic() - start,
                         'triage': assess(frame['rgb'], frame['depth'], contract),
                         'readback': getattr(env, 'readback_diagnostics', None),
                         'state': step_snapshot(env, frame, 0, 'UNSCORED_RENDER_PROBE')})
            _atomic_json(output / 'frames.json', {'variant': data['variant'], 'scored': False,
                                                'source_sha256': binding(__file__)['sha256'], 'frames': rows})
        if data.get('readback_diagnostic'):
            from tools.self_evolution.habitat_readback_diagnostic import inspect_readback
            inspect_readback(env, output)
    except Exception as error:
        result.update(outcome='infra_error', failure=failure(type(error).__name__, str(error)))
    finally:
        if env is not None:
            env.close()
        if data['variant'] == 'isolated-local':
            shutil.rmtree(Path(config['geometry_path']).parent, ignore_errors=True)
        result['release'] = {'environment_closed': env is not None or
                             result.get('release', {}).get('environment_closed', False), 'actor_started': False}
        _atomic_json(Path(result_path), result)


if __name__ == '__main__':
    if len(sys.argv) != 5 or sys.argv[1] != 'capture':
        raise SystemExit('Usage: habitat_render_probe.py capture INPUT OUTPUT RESULT')
    capture(*sys.argv[2:])
