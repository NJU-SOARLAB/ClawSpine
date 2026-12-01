"""Publish a new texture-color condition without touching frozen scene assets.

This is an explicit outer rendering intervention. Geometry/texture BIN bytes,
poses, sensors, navigation meshes and scoring rules are retained. Existing
evaluations cannot be relabelled as results under the derived condition.
"""
from __future__ import annotations

import argparse
import copy
import hashlib
import json
from pathlib import Path
import struct


def digest_file(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def binding(path):
    return {'path': str(Path(path).resolve()), 'sha256': digest_file(path)}


def read_bound(ref):
    path = Path(ref['path'])
    if digest_file(path) != ref['sha256']:
        raise ValueError('SOURCE_HASH_MISMATCH: ' + str(path))
    return json.loads(path.read_text())


def write_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x') as stream:
        json.dump(value, stream, ensure_ascii=False, indent=2, sort_keys=True)
        stream.write('\n')
    return binding(path)


def neutralize_texture_factor(source, target, expected_sha256, expected_factor=0.4):
    """Change only matching textured RGB factors in a new GLB, preserving alpha.

    The binary chunk(s) are copied verbatim and hashed. No rendering, resampling,
    pixel correction, geometry conversion or overwrite of the source occurs.
    """
    source, target = Path(source).resolve(), Path(target).resolve()
    if target == source or target.exists():
        raise FileExistsError('Output must be a new scene asset')
    if not 0 < expected_factor < 1:
        raise ValueError('Expected tint factor must lie between zero and one')
    if digest_file(source) != expected_sha256:
        raise ValueError('SOURCE_GLB_HASH_MISMATCH')
    with source.open('rb') as stream:
        header = stream.read(12)
        if len(header) != 12:
            raise ValueError('INVALID_GLB_HEADER')
        magic, version, size = struct.unpack('<4sII', header)
        if magic != b'glTF' or version != 2 or size != source.stat().st_size:
            raise ValueError('INVALID_GLB_HEADER')
        json_size, kind = struct.unpack('<II', stream.read(8))
        if kind != 0x4E4F534A or json_size > 16 * 1024 * 1024 or json_size > size - 20:
            raise ValueError('INVALID_GLB_JSON_CHUNK')
        original = json.loads(stream.read(json_size))
        document = copy.deepcopy(original)
        # GLB BIN is the only external payload allowed. Moving a relative URI
        # would otherwise silently rebind the supposedly unchanged texture.
        if any(row.get('uri') and not row['uri'].startswith('data:')
               for key in ('buffers', 'images') for row in document.get(key, [])):
            raise ValueError('EXTERNAL_GLB_PAYLOAD_UNSUPPORTED')
        changes = []
        for index, material in enumerate(document.get('materials', [])):
            pbr = material.get('pbrMetallicRoughness', {})
            factor = pbr.get('baseColorFactor')
            if (isinstance(factor, list) and len(factor) == 4 and
                    factor[:3] == [expected_factor] * 3 and 'baseColorTexture' in pbr):
                corrected = [1.0, 1.0, 1.0, factor[3]]
                changes.append({'material_index': index, 'before': factor, 'after': corrected})
                pbr['baseColorFactor'] = corrected
        if not changes:
            raise ValueError('NO_MATCHING_TEXTURE_TINT')
        payload = json.dumps(document, ensure_ascii=False, separators=(',', ':')).encode()
        payload += b' ' * (-len(payload) % 4)
        target.parent.mkdir(parents=True, exist_ok=True)
        suffix_hash = hashlib.sha256()
        with target.open('xb') as result:
            result.write(struct.pack('<4sII', magic, version, size - json_size + len(payload)))
            result.write(struct.pack('<II', len(payload), kind))
            result.write(payload)
            for chunk in iter(lambda: stream.read(1024 * 1024), b''):
                suffix_hash.update(chunk)
                result.write(chunk)
    # Reconstruct the original JSON semantically to guard the change boundary.
    for change in changes:
        document['materials'][change['material_index']]['pbrMetallicRoughness']['baseColorFactor'] = change['before']
    if document != original or digest_file(source) != expected_sha256:
        raise ValueError('UNEXPECTED_SOURCE_OR_MATERIAL_CHANGE')
    return {'source': binding(source), 'derived': binding(target), 'changes': changes,
            'unchanged_binary_chunks_sha256': suffix_hash.hexdigest(),
            'geometry_and_textures_unchanged': True, 'alpha_unchanged': True,
            'intervention': 'explicit_textured_base_color_factor_neutralization'}


def derive_runtime_index(index_path, output_root, expected_factor=0.4):
    """Derive bound scene/env files and a new runtime index on the consumer NAS."""
    index_path, output = Path(index_path).resolve(), Path(output_root).resolve()
    source_index = binding(index_path)
    index = read_bound(source_index)
    output.mkdir(parents=True, exist_ok=False)
    derived = copy.deepcopy(index)
    asset_receipts, unit_receipts = {}, []
    for uid, row in derived['units'].items():
        if not uid or any(c not in 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_.-' for c in uid):
            raise ValueError('INVALID_UNIT_ID')
        if row.get('env_factory') not in ('sim_env:make_env', 'suite_env:make_env'):
            raise ValueError('UNSUPPORTED_ENV_FACTORY')
        original_ref = row['env_config']
        env = read_bound(original_ref)
        old_geometry = Path(env['geometry_path']).resolve()
        stage = read_bound({'path': env['stage_config_path'], 'sha256': env['stage_config_sha256']})
        if any(Path(stage[key]).resolve() != old_geometry for key in ('render_asset', 'collision_asset')):
            raise ValueError('STAGE_GEOMETRY_BINDING_MISMATCH')
        sha = env['geometry_sha256']
        if sha not in asset_receipts:
            asset_receipts[sha] = neutralize_texture_factor(old_geometry, output / 'assets' / sha[:20] / old_geometry.name,
                                                            sha, expected_factor)
        asset = asset_receipts[sha]
        env['geometry_path'], env['geometry_sha256'] = asset['derived']['path'], asset['derived']['sha256']
        stage['render_asset'] = stage['collision_asset'] = env['geometry_path']
        unit_dir = output / 'units' / uid
        stage_ref = write_json(unit_dir / 'stages' / Path(env['stage_config_path']).name, stage)
        scene = read_bound({'path': env['scene_instance_path'], 'sha256': env['scene_instance_sha256']})
        scene_ref = write_json(unit_dir / 'scenes' / Path(env['scene_instance_path']).name, scene)
        dataset = read_bound({'path': env['dataset_config_path'], 'sha256': env['dataset_config_sha256']})
        if set(dataset) - {'stages', 'scene_instances', 'semantic_scene_descriptor_instances'}:
            raise ValueError('UNSUPPORTED_DATASET_REGISTRY')
        for key, ref in [('stages', stage_ref), ('scene_instances', scene_ref)]:
            dataset[key] = {**dataset.get(key, {}), 'paths': {'.json': [str(Path(ref['path']).parent)]}}
        dataset_ref = write_json(unit_dir / 'derived.scene_dataset_config.json', dataset)
        for key, ref in [('stage_config', stage_ref), ('scene_instance', scene_ref), ('dataset_config', dataset_ref)]:
            env[key + '_path'], env[key + '_sha256'] = ref['path'], ref['sha256']
        condition = {'version': 'texture-color-neutral-v1', 'source_geometry_sha256': sha,
                     'geometry_sha256': asset['derived']['sha256'], 'source_env_sha256': original_ref['sha256'],
                     'original_condition_sha256': env.get('condition_sha256'), 'expected_factor': expected_factor,
                     'base_color_rgb': [1, 1, 1], 'geometry_and_textures_unchanged': True,
                     'historical_results_comparable': False, 'requires_new_admission': True}
        env['rendering_condition'] = condition
        env['condition_sha256'] = hashlib.sha256(json.dumps(condition, sort_keys=True).encode()).hexdigest()
        row['env_config'] = write_json(unit_dir / 'env.json', env)
        row['scored_admitted'] = False
        row['rendering_condition_sha256'] = env['condition_sha256']
        unit_receipts.append({'unit_id': uid, 'source_env': original_ref, 'derived_env': row['env_config'],
                              'rendering_condition_sha256': env['condition_sha256']})
    result = write_json(output / 'runtime-index.json', derived)
    receipt = {'schema': 'habitat-texture-color-repair.v1', 'source_index': source_index,
               'runtime_index': result, 'assets': list(asset_receipts.values()), 'units': unit_receipts,
               'scored_admitted': False, 'applies_to': 'new versioned tasks only; no historical rewrite'}
    write_json(output / 'repair-receipt.json', receipt)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--index', required=True)
    parser.add_argument('--output', required=True)
    parser.add_argument('--expected-factor', type=float, default=0.4)
    args = parser.parse_args()
    receipt = derive_runtime_index(args.index, args.output, args.expected_factor)
    print(json.dumps({'runtime_index': receipt['runtime_index'], 'assets': len(receipt['assets']),
                      'units': len(receipt['units']), 'receipt': str(Path(args.output) / 'repair-receipt.json')}))


if __name__ == '__main__':
    main()
