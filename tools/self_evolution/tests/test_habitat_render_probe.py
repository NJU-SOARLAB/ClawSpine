import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tools.self_evolution.habitat_adapter import binding
from tools.self_evolution.habitat_render_probe import RenderProbeAdapter, variant_config


class RenderProbeTests(unittest.TestCase):
    def fixture(self, root):
        values = {
            'stage_config': {'render_asset': '/immutable/scene.glb', 'collision_asset': '/immutable/scene.glb',
                             'up': [0, 0, 1], 'front': [0, 1, 0], 'shader_type': 'material'},
            'scene_instance': {'stage_instance': {'template_name': 'scene', 'translation_origin': 'asset_local'}},
            'dataset_config': {'stages': {'paths': {'.json': ['all-scenes']}},
                               'scene_instances': {'paths': {'.json': ['all-scenes']}},
                               'semantic_scene_descriptor_instances': {'scene': '/immutable/scene.ply'}}}
        config = {'geometry_path': '/immutable/scene.glb', 'geometry_sha256': 'frozen',
                  'navmesh_path': '/immutable/scene.navmesh', 'unit_path': '/immutable/unit.json'}
        for name, value in values.items():
            path = root / (name + '.json'); path.write_text(json.dumps(value))
            config[name + '_path'] = str(path)
            config[name + '_sha256'] = binding(path)['sha256']
        return config

    def test_isolation_preserves_source_and_rendering(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); source = self.fixture(root)
            before = {p: p.read_bytes() for p in root.iterdir()}
            result = variant_config(source, root / 'probe', 'isolated-original')
            self.assertEqual(json.loads(Path(result['stage_config_path']).read_text()),
                             json.loads(Path(source['stage_config_path']).read_text()))
            for key in ('geometry_path', 'geometry_sha256', 'navmesh_path', 'unit_path'):
                self.assertEqual(result[key], source[key])
            dataset = json.loads(Path(result['dataset_config_path']).read_text())
            self.assertEqual(dataset['stages']['paths']['.json'], [str(root / 'probe/derived-scene/stages')])
            self.assertTrue(all(p.read_bytes() == value for p, value in before.items()))

    def test_flat_variant_is_explicit_and_original_is_unchanged(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); source = self.fixture(root)
            result = variant_config(source, root / 'probe', 'isolated-flat')
            self.assertEqual(json.loads(Path(result['stage_config_path']).read_text())['shader_type'], 'flat')
            original = variant_config(source, root / 'repeat', 'original-repeat')
            self.assertEqual(original['stage_config_path'], source['stage_config_path'])
            self.assertEqual(json.loads(Path(source['stage_config_path']).read_text())['shader_type'], 'material')

    def test_probe_reports_failed_process_without_navigation_scores(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp); source = self.fixture(root)
            env = root / 'env.json'; env.write_text(json.dumps(source))
            adapter = RenderProbeAdapter({'probe_timeout_seconds': 1})
            adapter.index = {'units': {'episode': {'env_factory': 'sim_env:make_env', 'env_config': binding(env)}}}
            adapter.variants = ('original',)
            with patch.dict('os.environ', {'HABITAT_PYTHON': '/python'}), patch(
                    'tools.self_evolution.habitat_render_probe.Execution') as execution:
                execution.return_value.start.return_value.poll.return_value = {
                    'outcome': 'infra_error', 'failure': {'code': 'TIMEOUT', 'message': 'timed out'}}
                result = adapter.run({'id': 'episode'}, root / 'episode')
            self.assertEqual(result['outcome'], 'infra_error')
            self.assertFalse(result['scored'])
            self.assertEqual(result['evaluations'], [])
            self.assertEqual(adapter.close(), {'released': True, 'actor_started': False})


if __name__ == '__main__':
    unittest.main()
