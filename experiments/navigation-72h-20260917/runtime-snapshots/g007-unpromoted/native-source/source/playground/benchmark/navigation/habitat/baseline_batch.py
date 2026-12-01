"""Materialize fixed-denominator native trials; no simulator or model imports.

All inputs and outputs are PRIVATE. An unscored authoring batch can be prepared
before admission; it cannot be upgraded by changing a trial's scored boolean.
No submission, best-attempt selection, retry or holdout reveal is performed here.
"""
from __future__ import annotations
import argparse
import copy
import hashlib
import json
from pathlib import Path
from datetime import datetime, timezone

from manifest import digest, write_private, runtime_episode
from freeze import validate_freeze, validate_inventory, validate_execution_cohort

MODELS = ('qwen3.8-flash', 'deepseek-v4.1-flash')
DEADLINE = '2026-09-20T18:30:02.152112+00:00'
REQUIRED_ROLES = {'prompt', 'modules', 'source', 'evaluator', 'runtime'}
REQUIRED_GATES = {'native_memory_image_roundtrip', 'actor_filesystem_isolation',
                  'model_binding', 'hardware_runtime_admission'}
PLANNED_SUITES = {'r2r_ce': (16, 8, 16, 600), 'rxr_ce': (8, 4, 8, 600),
                  'hm3d_objectnav': (8, 4, 8, 600), 'hm3d_ovon': (16, 8, 16, 600),
                  'goat_bench': (4, 2, 4, 1800), 'mp3d_eqa': (8, 4, 8, 600),
                  'g1_sonic': (16, 8, 16, 1080)}


def validate_plan(plan):
    actual = {r['suite_slug']: tuple(r[k] for k in ('dev', 'selection', 'holdout', 'wall_seconds')) for r in plan['suites']}
    if (actual != PLANNED_SUITES or len(plan['suites']) != 7 or plan.get('seed') != 20260918 or
            plan.get('models') != list(MODELS) or plan.get('baseline_dev_selection_both_models') != 228):
        raise ValueError('PREREGISTERED_SUITE_PLAN_CHANGED')


def file_sha(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def read_bound(ref):
    if file_sha(ref['path']) != ref['sha256']:
        raise ValueError('FROZEN_FILE_CHANGED')
    return json.loads(Path(ref['path']).read_text())


def binding(path):
    return {'path': str(Path(path).resolve()), 'sha256': file_sha(path)}


def validate_candidate(candidate, *, scored):
    if candidate.get('models') != list(MODELS):
        raise ValueError('EXACT_MODEL_PAIR_REQUIRED')
    files = candidate.get('files', [])
    if not REQUIRED_ROLES <= {r.get('role') for r in files}:
        raise ValueError('CANDIDATE_BINDINGS_INCOMPLETE')
    if len({r['path'] for r in files}) != len(files):
        raise ValueError('DUPLICATE_CANDIDATE_FILE')
    for row in files:
        if file_sha(row['path']) != row['sha256']:
            raise ValueError('CANDIDATE_FILE_CHANGED')
    prompts = [r for r in files if r['role'] == 'prompt']
    if len(prompts) != 1 or not Path(prompts[0]['path']).read_text().strip():
        raise ValueError('ONE_NONEMPTY_PROMPT_REQUIRED')
    if candidate.get('sha256') != digest({k: v for k, v in candidate.items() if k != 'sha256'}):
        raise ValueError('CANDIDATE_IDENTITY_CHANGED')
    if scored and (candidate.get('status') != 'frozen' or
                   any(candidate.get('gates', {}).get(g) is not True for g in REQUIRED_GATES)):
        raise ValueError('CANDIDATE_NOT_ADMITTED')
    return prompts[0]


def verify_deployment(candidate, environment):
    """Bind what is actually copied/imported, not just a nominal source digest.

    Source trees use an explicit complete file inventory (including deployed JS
    and dependencies where applicable); only interpreter bytecode is ignored.
    They must be prepared on the namespaced NAS before worker submission.
    """
    deployment = candidate.get('deployment', {})
    binaries = deployment.get('files', {})
    if set(binaries) != {'PUBLIC_NODE', 'PUBLIC_RUNTIME_TAR', 'PUBLIC_OVERLAY_TAR', 'HABITAT_PYTHON', 'MEMORY_PYTHON'}:
        raise ValueError('DEPLOYMENT_BINARY_BINDINGS_REQUIRED')
    for name, ref in binaries.items():
        if str(Path(environment.get(name, '')).resolve()) != str(Path(ref['path']).resolve()) or file_sha(ref['path']) != ref['sha256']:
            raise ValueError('DEPLOYED_BINARY_CHANGED')
    trees = deployment.get('source_trees', {})
    if set(trees) != {'INTEGRATED_SOURCE', 'MEMORY_SOURCE'}:
        raise ValueError('DEPLOYMENT_SOURCE_BINDINGS_REQUIRED')
    for name, ref in trees.items():
        root = Path(environment.get(name, '')).resolve()
        if root != Path(ref['root']).resolve():
            raise ValueError('DEPLOYED_SOURCE_ROOT_CHANGED')
        files = read_bound(ref['manifest'])['files']
        actual = {str(p.relative_to(root)) for p in root.rglob('*') if p.is_file()
                  and '__pycache__' not in p.parts and p.suffix != '.pyc'}
        if actual != set(files):
            raise ValueError('DEPLOYED_SOURCE_FILE_SET_CHANGED')
        for name, expected in files.items():
            path = root / name
            if not path.resolve().is_relative_to(root) or file_sha(path) != expected:
                raise ValueError('DEPLOYED_SOURCE_CHANGED')
    return True


def validate_manifest(manifest, plan, *, scored):
    validate_plan(plan)
    if scored:
        if manifest.get('status') != 'frozen' or manifest.get('freeze_sha256') != digest(
                {k: v for k, v in manifest.items() if k != 'freeze_sha256'}):
            raise ValueError('MANIFEST_NOT_FROZEN')
        errors = validate_freeze(manifest, plan, manifest.get('admission_receipts', {}))
        if errors:
            raise ValueError('FREEZE_GATES_NOT_PASSED')
    # Authoring still retains the full planned denominator and original sequence.
    for suite in plan['suites']:
        if suite['suite_slug'] == 'g1_sonic':
            continue
        for cohort in ('dev', 'selection', 'holdout'):
            units = [u for u in manifest['units'] if u['suite'] == suite['suite_slug'] and u['cohort'] == cohort]
            if len(units) != suite[cohort]:
                raise ValueError('PLANNED_COUNT_CHANGED')
            if any(u['wall_seconds'] != suite['wall_seconds'] for u in units):
                raise ValueError('PLANNED_WALL_CHANGED')
            if any(u['subgoal_count'] != (len(u['private']['episode']['tasks']) if u['suite'] == 'goat_bench' else 1) for u in units):
                raise ValueError('SUBGOAL_DENOMINATOR_CHANGED')
    if len({u['unit_id'] for u in manifest['units']}) != len(manifest['units']):
        raise ValueError('DUPLICATE_UNIT')


def fixed_rows(manifest, plan, candidate_id, g1_manifest=None, condition_sha256=None):
    """Keep G1 pending slots explicit until its independent scene freeze exists."""
    validate_plan(plan)
    rows = []
    for suite in plan['suites']:
        slug = suite['suite_slug']
        for cohort in ('dev', 'selection'):
            pool = (g1_manifest or {}).get('units', []) if slug == 'g1_sonic' else manifest['units']
            chosen = [u for u in pool if u['suite'] == slug and u['cohort'] == cohort]
            if chosen and len(chosen) != suite[cohort]:
                raise ValueError('PARTIAL_MANIFEST_NOT_PERMITTED')
            if not chosen and slug != 'g1_sonic':
                raise ValueError('HABITAT_UNITS_MISSING')
            for index in range(suite[cohort]):
                unit = chosen[index] if chosen else None
                slot = unit['unit_id'] if unit else f'pending-g1-{cohort}-{index:03d}'
                # Alternating model order prevents a fixed first-model cache advantage.
                models = MODELS if index % 2 == 0 else MODELS[::-1]
                for model in models:
                    rows.append({'trial_id': digest([candidate_id, model, slot, 1] + ([condition_sha256] if condition_sha256 else []))[:32],
                                 'candidate_id': candidate_id, 'model': model, 'suite': slug,
                                 'cohort': cohort, 'unit_id': unit['unit_id'] if unit else None,
                                 'planned_slot': slot, 'attempt': 1, 'wall_seconds': suite['wall_seconds'],
                                 'subgoal_count': unit['subgoal_count'] if unit else None,
                                 'status': 'not-run', 'reason': None if unit else 'G1_MANIFEST_NOT_FROZEN'})
    if len(rows) != plan['baseline_dev_selection_both_models'] or len(rows) != 228:
        raise ValueError('B0_DENOMINATOR_MUST_BE_228')
    return rows


def materialize(manifest_path, plan_path, candidate_path, runtime_index_path, output, *, scored=False, g1_path=None, execution_cohort_path=None):
    refs = {name: binding(path) for name, path in [('manifest', manifest_path), ('plan', plan_path),
            ('candidate', candidate_path), ('runtime_index', runtime_index_path)]}
    manifest, plan, candidate, runtime = [read_bound(refs[k]) for k in ('manifest', 'plan', 'candidate', 'runtime_index')]
    validate_candidate(candidate, scored=scored)
    cohort, admitted_units = None, None
    if execution_cohort_path:
        if not scored:
            raise ValueError('EXECUTION_COHORT_REQUIRES_PROSPECTIVE_SCORE')
        refs['execution_cohort'] = binding(execution_cohort_path)
        cohort = read_bound(refs['execution_cohort'])
        validate_manifest(manifest, plan, scored=False)
        admitted_units = validate_execution_cohort(manifest, plan, candidate, runtime, cohort)
    else:
        validate_manifest(manifest, plan, scored=scored)
    g1 = json.loads(Path(g1_path).read_text()) if g1_path else None
    if scored and cohort is None and (not g1 or g1.get('status') != 'frozen' or
                   g1.get('freeze_sha256') != digest({k: v for k, v in g1.items() if k != 'freeze_sha256'}) or
                   g1.get('admission_passed') is not True):
        raise ValueError('FULL_B0_G1_FREEZE_REQUIRED')
    if g1_path:
        refs['g1_manifest'] = binding(g1_path)
    rows = fixed_rows(manifest, plan, candidate['candidate_id'], g1, cohort['condition_sha256'] if cohort else None)
    root = Path(output)
    root.mkdir(mode=0o700, parents=True, exist_ok=False)
    units = {u['unit_id']: u for u in manifest['units']}
    for slot_index, row in enumerate(rows):
        if row['suite'] == 'g1_sonic':
            row['reason'] = row['reason'] or 'SEPARATE_G1_NATIVE_DRIVER_REQUIRED'
            continue
        if admitted_units is not None and row['unit_id'] not in admitted_units:
            row['reason'] = 'COHORT_NOT_YET_ADMITTED'
            continue
        item = runtime.get('units', {}).get(row['unit_id'])
        if not item:
            row['reason'] = 'RUNTIME_BINDING_MISSING'
            if scored:
                raise ValueError('ALL_RUNTIME_BINDINGS_REQUIRED')
            continue
        if type(item.get('max_primitive_steps')) is not int or item['max_primitive_steps'] < 1:
            raise ValueError('FROZEN_PRIMITIVE_BUDGET_REQUIRED')
        trial = {'schema': 'navigation.native-habitat-trial.v1', **copy.deepcopy(row),
                 'mode': 'scored' if scored else 'unscored_authoring', 'scored': scored,
                 'deadline': DEADLINE, 'startup_seconds': 120, 'cleanup_seconds': 30,
                 'bindings': refs, 'runtime': copy.deepcopy(item),
                 'memory_max_observations': item['max_primitive_steps'] + 1,
                 'actor_uid': 61001 + slot_index,
                 'source_unit_sha256': digest(units[row['unit_id']]),
                 'clarification_policy': 'no_outer_followup_except_original_goat_current_goal_v1'}
        if cohort:
            trial.update(condition=cohort['condition'], condition_sha256=cohort['condition_sha256'], execution_cohort_sha256=cohort['sha256'])
        trial['configuration_sha256'] = digest(trial)
        path = root / (row['trial_id'] + '.private.json')
        write_private(path, trial)
        row['configuration'] = binding(path)
    batch = {'schema': 'navigation.fixed-denominator-batch.v1', 'candidate_id': candidate['candidate_id'],
             'mode': 'scored' if scored else 'unscored_authoring', 'scored': scored, 'bindings': refs,
             'deadline': DEADLINE, 'planned': 228, 'habitat_planned': 180, 'g1_planned': 48,
             'rows': rows, 'created_at': datetime.now(timezone.utc).isoformat()}
    if cohort:
        batch.update(condition=cohort['condition'], condition_sha256=cohort['condition_sha256'], execution_cohort_sha256=cohort['sha256'])
    batch['sha256'] = digest(batch)
    write_private(root / 'batch.private.json', batch)
    return {'planned': len(rows), 'prepared_habitat': sum('configuration' in r for r in rows),
            'scored': scored, 'not_run': len(rows), 'batch_sha256': batch['sha256']}


def verify_trial_config(path):
    """Called again by the scheduled worker before any service/model startup."""
    trial = json.loads(Path(path).read_text())
    if trial.get('schema') != 'navigation.native-habitat-trial.v1' or trial.get('configuration_sha256') != digest(
            {k: v for k, v in trial.items() if k != 'configuration_sha256'}):
        raise ValueError('TRIAL_CONFIGURATION_CHANGED')
    scored = trial.get('mode') == 'scored'
    if trial.get('mode') not in {'scored', 'unscored_authoring'} or trial.get('scored') is not scored:
        raise ValueError('TRIAL_MODE_MISMATCH')
    if trial['model'] not in MODELS or trial['cohort'] not in {'dev', 'selection'} or trial['deadline'] != DEADLINE:
        raise ValueError('TRIAL_SCOPE_INVALID')
    values = {k: read_bound(v) for k, v in trial['bindings'].items()}
    cohort = values.get('execution_cohort')
    condition_hash = cohort['condition_sha256'] if cohort else None
    if (trial['candidate_id'] != values['candidate']['candidate_id'] or trial['attempt'] != 1 or
            trial['trial_id'] != digest([trial['candidate_id'], trial['model'], trial['unit_id'], 1] + ([condition_hash] if condition_hash else []))[:32]):
        raise ValueError('TRIAL_IDENTITY_CHANGED')
    if cohort:
        if not scored or trial.get('condition_sha256') != condition_hash or trial.get('condition') != cohort['condition'] or trial.get('execution_cohort_sha256') != cohort['sha256']:
            raise ValueError('TRIAL_CONDITION_CHANGED')
        validate_manifest(values['manifest'], values['plan'], scored=False)
        admitted = validate_execution_cohort(values['manifest'], values['plan'], values['candidate'], values['runtime_index'], cohort, executing_unit_id=trial['unit_id'])
        if trial['unit_id'] not in admitted:
            raise ValueError('TRIAL_OUTSIDE_ADMITTED_COHORT')
    else:
        validate_manifest(values['manifest'], values['plan'], scored=scored)
    prompt = validate_candidate(values['candidate'], scored=scored)
    if scored and cohort is None:
        g1 = values.get('g1_manifest', {})
        if g1.get('status') != 'frozen' or g1.get('admission_passed') is not True or g1.get('freeze_sha256') != digest({k: v for k, v in g1.items() if k != 'freeze_sha256'}):
            raise ValueError('FULL_B0_G1_FREEZE_REQUIRED')
    unit = next(u for u in values['manifest']['units'] if u['unit_id'] == trial['unit_id'])
    if digest(unit) != trial['source_unit_sha256'] or any(unit[k] != trial[k] for k in ('suite', 'cohort', 'wall_seconds', 'subgoal_count')):
        raise ValueError('TRIAL_UNIT_BINDING_CHANGED')
    runtime = values['runtime_index']['units'][trial['unit_id']]
    planned_rows = fixed_rows(values['manifest'], values['plan'], trial['candidate_id'], values.get('g1_manifest'), condition_hash)
    expected_uid = 61001 + next(i for i, row in enumerate(planned_rows) if row['trial_id'] == trial['trial_id'])
    if trial.get('actor_uid') != expected_uid:
        raise ValueError('ACTOR_IDENTITY_BINDING_CHANGED')
    if runtime != trial['runtime'] or runtime.get('env_factory') not in {'sim_env:make_env', 'suite_env:make_env'}:
        raise ValueError('RUNTIME_BINDING_CHANGED')
    if scored and cohort is None and runtime.get('scored_admitted') is not True:
        raise ValueError('SUITE_SCORED_RUNTIME_NOT_ADMITTED')
    env = read_bound(runtime['env_config'])
    prepared = json.loads(Path(env['unit_path']).read_text())
    if file_sha(env['unit_path']) != env['unit_sha256'] or prepared.get('episode') != runtime_episode(unit):
        raise ValueError('ORIGINAL_EPISODE_NOT_PRESERVED')
    for key, value in env.items():
        if key.endswith('_path') and key[:-5] + '_sha256' in env:
            if file_sha(value) != env[key[:-5] + '_sha256']:
                raise ValueError('RUNTIME_INPUT_CHANGED')
    if file_sha(env['protocol_path']) != env['protocol_file_sha256']:
        raise ValueError('PROTOCOL_FILE_CHANGED')
    protocol = json.loads(Path(env['protocol_path']).read_text())
    if (protocol.get('max_primitive_steps') != runtime.get('max_primitive_steps') or
            trial.get('memory_max_observations') != protocol['max_primitive_steps'] + 1):
        raise ValueError('MEMORY_OBSERVATION_BUDGET_CHANGED')
    if scored and env.get('purpose') == 'preflight_admission':
        raise ValueError('PREFLIGHT_RUNTIME_CANNOT_BE_SCORED')
    return trial, values['candidate'], prompt, unit, env


def collect(batch, receipts):
    """Never drop a failed/unrun slot or silently select the best retry."""
    if batch.get('planned') != 228 or len(batch['rows']) != 228:
        raise ValueError('B0_DENOMINATOR_MUST_BE_228')
    planned = {row['trial_id']: copy.deepcopy(row) for row in batch['rows']}
    if len(planned) != 228:
        raise ValueError('DUPLICATE_PLANNED_TRIAL')
    seen = set()
    for receipt in receipts:
        tid = receipt['trial_id']
        if tid not in planned or tid in seen:
            raise ValueError('UNKNOWN_OR_DUPLICATE_RECEIPT')
        seen.add(tid)
        row = planned[tid]
        if any(receipt.get(k) != row[k] for k in ('model', 'unit_id', 'candidate_id', 'attempt')):
            raise ValueError('RECEIPT_IDENTITY_MISMATCH')
        if receipt.get('status') not in {'completed', 'model_incomplete', 'timeout', 'infra_failure', 'integrity_failure', 'cancelled'}:
            raise ValueError('RECEIPT_TERMINAL_STATUS_REQUIRED')
        if not receipt.get('finished_at'):
            raise ValueError('UNFINISHED_RECEIPT_IS_NOT_TERMINAL')
        if receipt.get('scored') is not batch['scored']:
            raise ValueError('AUTHORING_RESULT_IS_NOT_SCORE')
        row['receipt'] = receipt
        row['status'] = receipt['status']
    rows = list(planned.values())
    return {'planned': 228, 'not_run': sum(r['status'] == 'not-run' for r in rows),
            'terminal': len(seen), 'rows': rows, 'scored': batch['scored'],
            **({k: batch[k] for k in ('condition', 'condition_sha256', 'execution_cohort_sha256')} if 'condition' in batch else {})}


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    for arg in ('manifest', 'plan', 'candidate', 'runtime-index', 'output'):
        p.add_argument('--' + arg, required=True)
    p.add_argument('--g1-manifest')
    p.add_argument('--scored', action='store_true')
    p.add_argument('--execution-cohort')
    args = p.parse_args()
    print(json.dumps(materialize(args.manifest, args.plan, args.candidate, args.runtime_index,
                                args.output, scored=args.scored, g1_path=args.g1_manifest, execution_cohort_path=args.execution_cohort)))
