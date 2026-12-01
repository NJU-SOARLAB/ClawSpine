import json
from pathlib import Path
import struct
import tempfile
import unittest

from tools.self_evolution.habitat_material_repair import (
    binding, derive_runtime_index, neutralize_texture_factor,
)


def glb(path, factor=None, external=False):
    document = {'asset': {'version': '2.0'}, 'buffers': [{'byteLength': 16}],
                'bufferViews': [{'buffer': 0, 'byteOffset': 0, 'byteLength': 16}],
                'images': [{'bufferView': 0, 'mimeType': 'image/png'}],
                'meshes': [{'name': 'unchanged geometry'}],
                'materials': [
                    {'pbrMetallicRoughness': {'baseColorFactor': factor or [.4, .4, .4, .75],
                                              'baseColorTexture': {'index': 0}}},
                    {'pbrMetallicRoughness': {'baseColorFactor': [.2, .5, .8, 1],
                                              'baseColorTexture': {'index': 0}}}]}
    if external:
        document['images'][0] = {'uri': 'texture.png'}
    data = json.dumps(document).encode(); data += b' ' * (-len(data) % 4)
    binary = bytes(range(16))
    path.write_bytes(struct.pack('<4sII', b'glTF', 2, 28 + len(data) + len(binary)) +
                     struct.pack('<II', len(data), 0x4E4F534A) + data +
                     struct.pack('<II', len(binary), 0x004E4942) + binary)
    return document


def read_glb(path):
    data = path.read_bytes(); size, = struct.unpack('<I', data[12:16])
    return json.loads(data[20:20 + size]), data[20 + size:]


class MaterialRepairTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'original.glb'; glb(self.source)

    def test_only_matching_rgb_factor_changes_binary_and_alpha_are_identical(self):
        before = self.source.read_bytes(); target = self.root / 'derived.glb'
        receipt = neutralize_texture_factor(self.source, target, binding(self.source)['sha256'])
        old, old_binary = read_glb(self.source); new, new_binary = read_glb(target)
        self.assertEqual(new_binary, old_binary)
        self.assertEqual(new['materials'][0]['pbrMetallicRoughness']['baseColorFactor'], [1, 1, 1, .75])
        new['materials'][0] = old['materials'][0]
        self.assertEqual(new, old)
        self.assertEqual(self.source.read_bytes(), before)
        self.assertEqual(len(receipt['changes']), 1)
        self.assertNotEqual(receipt['source']['sha256'], receipt['derived']['sha256'])

    def test_no_overwrite_or_unverified_asset_or_external_texture_rebinding(self):
        ref = binding(self.source)
        with self.assertRaises(FileExistsError):
            neutralize_texture_factor(self.source, self.source, ref['sha256'])
        with self.assertRaisesRegex(ValueError, 'SOURCE_GLB_HASH_MISMATCH'):
            neutralize_texture_factor(self.source, self.root / 'bad.glb', 'bad')
        external = self.root / 'external.glb'; glb(external, external=True)
        with self.assertRaisesRegex(ValueError, 'EXTERNAL_GLB_PAYLOAD'):
            neutralize_texture_factor(external, self.root / 'bad.glb', binding(external)['sha256'])
        self.assertFalse((self.root / 'bad.glb').exists())

    def test_unmatched_material_is_not_silently_brightened(self):
        glb(self.source, factor=[.3, .3, .3, 1])
        with self.assertRaisesRegex(ValueError, 'NO_MATCHING_TEXTURE_TINT'):
            neutralize_texture_factor(self.source, self.root / 'derived.glb', binding(self.source)['sha256'])

    def test_runtime_derivation_preserves_task_camera_scoring_and_navmesh(self):
        def save(name, data):
            p = self.root / name; p.write_text(json.dumps(data)); return binding(p)
        env = {'unit_path': '/frozen/unit.json', 'unit_sha256': 'unit',
               'protocol_path': '/frozen/protocol.json', 'protocol_file_sha256': 'protocol',
               'navmesh_path': '/frozen/navmesh', 'navmesh_sha256': 'navmesh',
               'dense_gt_path': '/frozen/gt', 'dense_gt_sha256': 'gt',
               'condition_sha256': 'parent-condition', 'geometry_path': str(self.source),
               'geometry_sha256': binding(self.source)['sha256']}
        for key, value in {
            'stage_config': {'render_asset': str(self.source), 'collision_asset': str(self.source),
                             'shader_type': 'material', 'up': [0, 0, 1]},
            'scene_instance': {'stage_instance': {'template_name': 'stage', 'translation_origin': 'asset_local'}},
            'dataset_config': {'stages': {}, 'scene_instances': {}, 'semantic_scene_descriptor_instances': {}}
        }.items():
            ref = save(key + '.json', value)
            env[key + '_path'], env[key + '_sha256'] = ref['path'], ref['sha256']
        env_ref = save('env.json', env)
        index_ref = save('index.json', {'units': {uid: {'env_factory': 'sim_env:make_env',
                                'env_config': env_ref, 'scored_admitted': True} for uid in ['a', 'b']}})
        original = {p: p.read_bytes() for p in self.root.iterdir()}
        receipt = derive_runtime_index(index_ref['path'], self.root / 'new-condition')
        self.assertEqual(len(receipt['assets']), 1)
        index = json.loads(Path(receipt['runtime_index']['path']).read_text())
        for row in index['units'].values():
            actual = json.loads(Path(row['env_config']['path']).read_text())
            for key in ['unit_path', 'unit_sha256', 'protocol_path', 'protocol_file_sha256',
                        'navmesh_path', 'navmesh_sha256', 'dense_gt_path', 'dense_gt_sha256']:
                self.assertEqual(actual[key], env[key])
            self.assertNotEqual(actual['condition_sha256'], env['condition_sha256'])
            self.assertFalse(row['scored_admitted'])
            stage = json.loads(Path(actual['stage_config_path']).read_text())
            self.assertEqual(stage['shader_type'], 'material')
            self.assertEqual(stage['render_asset'], actual['geometry_path'])
        self.assertTrue(all(p.read_bytes() == contents for p, contents in original.items()))
        with self.assertRaises(FileExistsError):
            derive_runtime_index(index_ref['path'], self.root / 'new-condition')


if __name__ == '__main__':
    unittest.main()
