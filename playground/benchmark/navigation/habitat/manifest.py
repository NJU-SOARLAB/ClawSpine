"""Official annotation compiler. No simulator, model calls, or score-based filtering.

All outputs are privileged until explicitly projected for a single admitted task.
A draft selection is NOT a scored-trial freeze or a scene admission receipt.
"""
from __future__ import annotations
import argparse
import copy
import gzip
import hashlib
import json
import os
import math
import re
import tempfile
from pathlib import Path

SEED = 20260918
SUITES = {'r2r_ce', 'rxr_ce', 'hm3d_objectnav', 'hm3d_ovon', 'goat_bench', 'mp3d_eqa'}
RXR_ALIGNMENT_POLICY = 'omit_optional_rxr_audio_alignment_v1'


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def nonfinite_paths(value, path='$'):
    """Find real nonfinite numbers AND the lossless tags in earlier drafts."""
    if isinstance(value, float) and not math.isfinite(value):
        return [path]
    if isinstance(value, dict):
        if '$source_nonfinite' in value:
            return [path]
        return [p for k, v in value.items() for p in nonfinite_paths(v, path + '.' + k)]
    if isinstance(value, list):
        return [p for i, v in enumerate(value) for p in nonfinite_paths(v, path + f'[{i}]')]
    return []


def runtime_episode(row):
    """Project only optional RxR audio alignment out of the simulator input.

    The pinned official ExtendedInstructionData declares timed_instruction
    optional, default None. Navigation uses verbatim instruction_text; official
    distance/SPL/nDTW use poses/goals/dense GT, never these audio timestamps.
    Original source bytes, tagged private episode and selection are untouched.
    No goal, pose, path, instruction text or unknown nonfinite field is repaired.
    """
    fields = nonfinite_paths(row['private'])
    declared = row.get('source_nonfinite_paths', [])
    if sorted(fields) != sorted(declared):
        raise ValueError('NONFINITE_SOURCE_INVENTORY_MISMATCH')
    episode = copy.deepcopy(row['private']['episode'])
    if not fields:
        return episode
    allowed = r'\$\.episode\.instruction\.timed_instruction\[\d+\]\.(start_time|end_time)'
    if row['suite'] != 'rxr_ce' or any(re.fullmatch(allowed, p) is None for p in fields):
        raise ValueError('NONFINITE_REQUIRED_SOURCE_FIELD')
    episode['instruction']['timed_instruction'] = None
    if nonfinite_paths(episode):
        raise ValueError('NONFINITE_RUNTIME_EPISODE')
    return episode


def source_resolution(row):
    projected = runtime_episode(row)
    return {'policy': RXR_ALIGNMENT_POLICY, 'unit_id': row['unit_id'],
            'source_sha256': row['source']['sha256'],
            'original_private_sha256': digest(row['private']),
            'source_nonfinite_paths': list(row.get('source_nonfinite_paths', [])),
            'runtime_episode_sha256': digest(projected),
            'instruction_text_unchanged': projected['instruction']['instruction_text'] == row['private']['episode']['instruction']['instruction_text']}


def scene_key(scene):
    # Share identity across HM3D v1/v2 paths, numbered folders, and basis/GLB names.
    name = Path(scene).name
    for suffix in ('.basis.glb', '.glb', '.scene_instance.json'):
        if name.endswith(suffix):
            name = name[:-len(suffix)]
            break
    return ('hm3d:' if 'hm3d' in scene.lower() else 'mp3d:') + name


def load_source(path):
    path = Path(path)
    raw = path.read_bytes()
    data = json.loads(gzip.decompress(raw) if path.suffix == '.gz' else raw)
    if not isinstance(data.get('episodes'), list):
        raise ValueError('ANNOTATION_EPISODES_REQUIRED')
    return data, hashlib.sha256(raw).hexdigest()


def compile_source(spec, *, include_private=True):
    suite = spec['suite']
    if suite not in SUITES:
        raise ValueError('UNSUPPORTED_SUITE')
    data, sha = load_source(spec['path'])
    if sha != spec['sha256']:
        raise ValueError('ANNOTATION_HASH_MISMATCH')
    rows = []
    for source_index, episode in enumerate(data['episodes']):
        scene = scene_key(episode['scene_id'])
        identity = {'suite': suite, 'split': spec['split'], 'role': spec.get('role'),
                    'scene': scene, 'episode_id': str(episode['episode_id']),
                    'object_category': episode.get('object_category'),
                    'instruction_id': episode.get('instruction', {}).get('instruction_id')}
        if not episode.get('start_position') or len(episode.get('start_rotation', [])) != 4:
            raise ValueError('INVALID_START')
        if not include_private:
            rows.append({'unit_id': digest(identity)[:24], **identity,
                         'source': {'path': spec['path'], 'episode_index': source_index, 'sha256': sha, 'archive_sha256': spec.get('archive_sha256')},
                         'subgoal_count': len(episode['tasks']) if suite == 'goat_bench' else 1,
                         'stratum': spec.get('stratum', spec['split']),
                         'language': episode.get('instruction', {}).get('language'),
                         'wall_seconds': 1800 if suite == 'goat_bench' else 600})
            continue
        goals = episode.get('goals') or []
        shared = data.get('goals_by_category', data.get('goals', {}))
        if suite in {'hm3d_objectnav', 'hm3d_ovon'}:
            categories = [episode['object_category']] + episode.get('children_object_categories', [])
            goals = [goal for category in categories for goal in shared.get(Path(episode['scene_id']).name + '_' + category, [])]
            if not goals:
                raise ValueError('MISSING_CATEGORY_GOALS')
        count = len(episode['tasks']) if suite == 'goat_bench' else 1
        if count < 1:
            raise ValueError('EMPTY_SEQUENCE')
        private = {'episode': episode, 'resolved_goals': goals}
        if suite == 'goat_bench':
            # Keep every goal and every task, including future goals, PRIVATE.
            categories = {task[0] for task in episode['tasks']}
            private['goal_catalog'] = {k: v for k, v in shared.items()
                                       if k in {Path(episode['scene_id']).name + '_' + c for c in categories}}
            if len(private['goal_catalog']) != len(categories):
                raise ValueError('MISSING_GOAT_GOALS')
        rows.append({'unit_id': digest(identity)[:24], **identity,
                     'source': {'path': spec['path'], 'episode_index': source_index, 'sha256': sha, 'archive_sha256': spec.get('archive_sha256')},
                     'subgoal_count': count, 'stratum': spec.get('stratum', spec['split']),
                     'language': episode.get('instruction', {}).get('language'),
                     'wall_seconds': 1800 if suite == 'goat_bench' else 600,
                     'private': private})
    return rows


def public_goal(row, index=0):
    """Only explicitly public fields. GOAT image/description resolution needs its official sensor."""
    ep, suite = row['private']['episode'], row['suite']
    if index != 0 and suite != 'goat_bench':
        raise ValueError('INVALID_SUBGOAL')
    if suite in {'r2r_ce', 'rxr_ce'}:
        return {'kind': 'instruction', 'text': ep['instruction']['instruction_text']}
    if suite in {'hm3d_objectnav', 'hm3d_ovon'}:
        return {'kind': 'object', 'category': ep['object_category']}
    if suite == 'mp3d_eqa':
        return {'kind': 'question', 'text': ep['question']['question_text']}
    task = ep['tasks'][index]
    if task[1] == 'object':
        return {'kind': 'object', 'category': task[0]}
    # Do not substitute category text for an image, or leak an object ID/position.
    raise ValueError('GOAT_OFFICIAL_GOAL_SENSOR_REQUIRED')


def select_units(rows, quotas, *, seed=SEED, scene_partition=None):
    """Stable balanced selection; common scene partition applies across ALL suites.

    Explicit scene_partition can encode admitted scenes; otherwise hash allocation
    is a proposal only. Quota keys: suite -> cohort -> stratum -> count.
    Empty/missing strata fail closed rather than shrink the denominator.
    """
    if len({r['unit_id'] for r in rows}) != len(rows):
        raise ValueError('DUPLICATE_UNIT')
    scenes = sorted({r['scene'] for r in rows})
    partition = scene_partition or {s: ('holdout' if int(digest([seed, s])[:8], 16) % 4 == 0 else 'development') for s in scenes}
    used, chosen = set(), []
    for suite in sorted(quotas):
        for cohort in ('dev', 'selection', 'holdout'):
            for stratum, count in sorted(quotas[suite].get(cohort, {}).items()):
                if not isinstance(count, int) or isinstance(count, bool) or count < 0:
                    raise ValueError('INVALID_QUOTA')
                pool = [r for r in rows if r['suite'] == suite and r['stratum'] == stratum and r['unit_id'] not in used
                        and partition.get(r['scene']) == ('holdout' if cohort == 'holdout' else 'development')]
                pool.sort(key=lambda r: digest([seed, cohort, r['unit_id']]))
                if len(pool) < count:
                    raise ValueError(f'INSUFFICIENT_POOL:{suite}:{cohort}:{stratum}:{len(pool)}/{count}')
                for row in pool[:count]:
                    chosen.append({**row, 'cohort': cohort, 'status': 'planned', 'goalSuccess': None})
                    used.add(row['unit_id'])
    return {'schema': 'navigation.habitat-manifest.v1', 'seed': seed,
            'status': 'draft_requires_protocol_asset_and_runtime_admission',
            'scene_partition': partition, 'units': chosen,
            'planned': len(chosen), 'subgoals_planned': sum(r['subgoal_count'] for r in chosen)}


def write_private(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    # Publish only complete strict JSON, atomically and without replacing a prior file.
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', dir=path.parent, prefix='.manifest-', delete=False) as f:
            temporary = Path(f.name)
            json.dump(value, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.write('\n')
            f.flush()
            os.fsync(f.fileno())
        os.link(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sources', required=True, help='Private JSON list of source specs with exact hashes')
    parser.add_argument('--quotas', required=True)
    parser.add_argument('--output', required=True, help='Private output; includes holdout identity and targets')
    args = parser.parse_args()
    specs = json.loads(Path(args.sources).read_text())
    rows = [row for spec in specs for row in compile_source(spec)]
    result = select_units(rows, json.loads(Path(args.quotas).read_text()))
    result['source_specs_sha256'] = digest(specs)
    result['manifest_content_sha256'] = digest(result)
    write_private(args.output, result)
    print(json.dumps({k: result[k] for k in ('status', 'planned', 'subgoals_planned', 'manifest_content_sha256')}))


if __name__ == '__main__':
    main()
