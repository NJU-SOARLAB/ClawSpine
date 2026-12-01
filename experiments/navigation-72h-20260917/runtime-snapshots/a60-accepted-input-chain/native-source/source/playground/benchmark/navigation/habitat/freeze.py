"""Fail-closed pre-score freeze checks. Never repairs or reduces a task pool."""
import hashlib
from pathlib import Path
from manifest import digest, write_private, nonfinite_paths, source_resolution
from runtime_contract import runtime_contract_matches

GATES = ('native_image_action_image', 'actor_filesystem_isolation', 'official_protocol_parity',
         'memory_observation_ingest', 'evaluator_parity', 'model_binding', 'source_snapshot')


def validate_freeze(manifest, suite_plan, receipts):
    errors = []
    units = manifest['units']
    for gate in GATES:
        row = receipts.get(gate, {})
        if row.get('passed') is not True or not row.get('sha256'):
            errors.append('GATE_NOT_PASSED:' + gate)
    identities = set()
    development, holdout = set(), set()
    for unit in units:
        if nonfinite_paths(unit['private']) or unit.get('source_nonfinite_paths'):
            try:
                if unit.get('source_nonfinite_resolution') != source_resolution(unit):
                    raise ValueError('UNBOUND_RESOLUTION')
            except (KeyError, TypeError, ValueError):
                errors.append('NONFINITE_SOURCE_FIELDS:' + unit['unit_id'])
        if unit['unit_id'] in identities:
            errors.append('DUPLICATE_UNIT')
        identities.add(unit['unit_id'])
        (holdout if unit['cohort'] == 'holdout' else development).add(unit['scene'])
        scene = receipts.get('scenes', {}).get(unit['scene'], {})
        if scene.get('passed') is not True or not all(scene.get(k) for k in ('geometry_sha256', 'navmesh_sha256', 'episode_alignment_sha256')):
            errors.append('SCENE_NOT_ADMITTED:' + unit['unit_id'])
        protocol = receipts.get('protocols', {}).get(unit['suite'], {})
        if not all(protocol.get(k) for k in ('sha256', 'max_primitive_steps', 'sensor_sha256', 'evaluator_sha256')):
            errors.append('PROTOCOL_NOT_FROZEN:' + unit['suite'])
        # A string digest alone cannot attest that the runtime used the intended
        # sensor geometry, collision body, actions and private scoring settings.
        contract = protocol.get('contract', {})
        effective = protocol.get('runtime_contract', {})
        if (protocol.get('passed') is not True or not contract or
                protocol.get('sha256') != digest({k: v for k, v in contract.items() if k != 'contract_sha256'}) or not runtime_contract_matches(contract, effective, protocol.get('runtime_conversion')) or
                contract.get('suite') != unit['suite'] or
                contract.get('max_primitive_steps') != protocol.get('max_primitive_steps') or
                contract.get('wall_seconds') != unit['wall_seconds'] or
                protocol.get('sensor_sha256') != digest(contract.get('sensors', {}))):
            errors.append('PROTOCOL_RUNTIME_PARITY_MISSING:' + unit['suite'])
        if protocol.get('sha256') not in scene.get('protocol_sha256s', []):
            errors.append('SCENE_PROTOCOL_NOT_ADMITTED:' + unit['unit_id'])
        if unit['suite'] in {'r2r_ce', 'rxr_ce'} and not receipts.get('dense_gt', {}).get(unit['unit_id'], {}).get('sha256'):
            errors.append('DENSE_GT_MISSING:' + unit['unit_id'])
        if unit['subgoal_count'] != (len(unit['private']['episode']['tasks']) if unit['suite'] == 'goat_bench' else 1):
            errors.append('SUBGOAL_DENOMINATOR_CHANGED:' + unit['unit_id'])
    if development & holdout:
        errors.append('CROSS_SUITE_SCENE_LEAKAGE')
    for suite in suite_plan['suites']:
        if suite['suite_slug'] == 'g1_sonic':
            continue  # G1 has its separate manifest, not silently part of this freeze.
        for cohort in ('dev', 'selection', 'holdout'):
            selected = [u for u in units if u['suite'] == suite['suite_slug'] and u['cohort'] == cohort]
            if len(selected) != suite[cohort]:
                errors.append('PLANNED_COUNT_MISMATCH:' + suite['suite_slug'] + ':' + cohort)
            if any(u['wall_seconds'] != suite['wall_seconds'] for u in selected):
                errors.append('WALL_BUDGET_CHANGED:' + suite['suite_slug'])
    return sorted(set(errors))


def freeze(manifest, suite_plan, receipts, output):
    errors = validate_freeze(manifest, suite_plan, receipts)
    if errors:
        raise ValueError(';'.join(errors))
    for unit in manifest['units']:
        source = unit['source']
        if hashlib.sha256(Path(source['path']).read_bytes()).hexdigest() != source['sha256']:
            raise ValueError('SOURCE_CHANGED_AFTER_SELECTION')
    for protocol in receipts['protocols'].values():
        evaluator_path = protocol.get('evaluator_path')
        if not evaluator_path or hashlib.sha256(Path(evaluator_path).read_bytes()).hexdigest() != protocol['evaluator_sha256']:
            raise ValueError('EVALUATOR_SOURCE_NOT_BOUND')
    frozen = {**manifest, 'status': 'frozen', 'admission_receipts': receipts}
    frozen['freeze_sha256'] = digest(frozen)
    write_private(output, frozen)
    return frozen['freeze_sha256']


# Local experimental conditions are a separate prospective route. The historical
# full/official freeze above remains unchanged and cannot be retroactively waived.
LOCAL_CLAIM_SCOPE = 'local_vln_ce_like'
LOCAL_EVIDENCE = ('native_memory_image_roundtrip', 'actor_filesystem_isolation',
                  'model_binding', 'hardware_runtime_admission', 'evaluator_correctness')


def _file_sha(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def _bound_json(ref):
    import json
    if _file_sha(ref['path']) != ref['sha256']:
        raise ValueError('COHORT_EVIDENCE_CHANGED')
    return json.loads(Path(ref['path']).read_text())


def _evidence(refs):
    """Existing receipts/logs are reusable; a bare passed boolean is not proof."""
    if not isinstance(refs, list) or not refs:
        raise ValueError('COHORT_EVIDENCE_REFERENCES_REQUIRED')
    for ref in refs:
        if not isinstance(ref, dict) or not ref.get('path') or not ref.get('sha256') or _file_sha(ref['path']) != ref['sha256']:
            raise ValueError('COHORT_EVIDENCE_CHANGED')


def validate_inventory(manifest, suite_plan, *, frozen=True):
    """Freeze task identities/counts/splits independently of runtime readiness."""
    if frozen and (manifest.get('status') != 'inventory_frozen' or
                   manifest.get('inventory_sha256') != digest({k:v for k,v in manifest.items() if k != 'inventory_sha256'})):
        raise ValueError('TASK_INVENTORY_NOT_FROZEN')
    units = manifest['units']
    if len({u['unit_id'] for u in units}) != len(units):
        raise ValueError('DUPLICATE_UNIT')
    dev, held = set(), set()
    for unit in units:
        (held if unit['cohort'] == 'holdout' else dev).add(unit['scene'])
        if unit['cohort'] not in {'dev', 'selection', 'holdout'}:
            raise ValueError('INVALID_INVENTORY_COHORT')
        if nonfinite_paths(unit['private']) or unit.get('source_nonfinite_paths'):
            if unit.get('source_nonfinite_resolution') != source_resolution(unit):
                raise ValueError('NONFINITE_SOURCE_FIELDS')
        if unit['subgoal_count'] != (len(unit['private']['episode']['tasks']) if unit['suite'] == 'goat_bench' else 1):
            raise ValueError('SUBGOAL_DENOMINATOR_CHANGED')
    if dev & held:
        raise ValueError('CROSS_SUITE_SCENE_LEAKAGE')
    expected = set()
    for suite in suite_plan['suites']:
        if suite['suite_slug'] == 'g1_sonic':
            continue
        expected.add(suite['suite_slug'])
        for cohort in ('dev', 'selection', 'holdout'):
            chosen = [u for u in units if u['suite'] == suite['suite_slug'] and u['cohort'] == cohort]
            if len(chosen) != suite[cohort] or any(u['wall_seconds'] != suite['wall_seconds'] for u in chosen):
                raise ValueError('PLANNED_INVENTORY_CHANGED')
    if {u['suite'] for u in units} != expected:
        raise ValueError('PLANNED_INVENTORY_CHANGED')
    return True


def freeze_inventory(manifest, suite_plan, output):
    """No model calls, scene loads, scores, task removal or holdout readback."""
    from copy import deepcopy
    frozen = deepcopy(manifest)
    frozen.pop('freeze_sha256', None)
    frozen.pop('inventory_sha256', None)
    frozen.pop('admission_receipts', None)
    validate_inventory(frozen, suite_plan, frozen=False)
    checked = {}
    for unit in frozen['units']:
        source = unit['source']
        if source['path'] not in checked:
            checked[source['path']] = _file_sha(source['path'])
        if checked[source['path']] != source['sha256']:
            raise ValueError('SOURCE_CHANGED_AFTER_SELECTION')
    frozen['status'] = 'inventory_frozen'
    frozen['inventory_sha256'] = digest(frozen)
    write_private(output, frozen)
    return frozen


def validate_execution_cohort(manifest, suite_plan, candidate, runtime_index, cohort, *, executing_unit_id=None):
    """Admit one complete original suite/split, preserving every pending slot.

    Local asset identity and effective protocol are checked, not equivalence to
    absent official RGB archives or old simulator versions. Receipts can refer
    to already obtained unchanged evidence; no new live calls are required here.
    """
    from manifest import runtime_episode
    validate_inventory(manifest, suite_plan)
    if (cohort.get('schema') != 'navigation.execution-cohort.v1' or
            cohort.get('sha256') != digest({k:v for k,v in cohort.items() if k != 'sha256'})):
        raise ValueError('EXECUTION_COHORT_NOT_FROZEN')
    condition = cohort.get('condition', {})
    if (not isinstance(condition.get('condition_id'), str) or not condition['condition_id'] or
            condition.get('claim_scope') != LOCAL_CLAIM_SCOPE or
            condition.get('official_equivalence') is not False or
            condition.get('runtime_version') != '0.3.3' or
            condition.get('geometry_policy') != 'frozen_local_assets' or
            cohort.get('condition_sha256') != digest(condition)):
        raise ValueError('LOCAL_CONDITION_DECLARATION_REQUIRED')
    if (cohort.get('inventory_sha256') != manifest['inventory_sha256'] or
            cohort.get('candidate_sha256') != candidate['sha256'] or
            cohort.get('runtime_index_sha256') != digest(runtime_index)):
        raise ValueError('COHORT_INPUT_BINDING_CHANGED')
    # Do not silently remove the separate preflight-only guard for non-VLN suites.
    if cohort.get('suite') not in {'r2r_ce', 'rxr_ce'} or cohort.get('cohort') not in {'dev', 'selection'}:
        raise ValueError('LOCAL_COHORT_RUNTIME_NOT_IMPLEMENTED')
    units = [u for u in manifest['units'] if u['suite'] == cohort['suite'] and u['cohort'] == cohort['cohort']]
    if cohort.get('unit_ids') != [u['unit_id'] for u in units]:
        raise ValueError('COMPLETE_ORIGINAL_COHORT_REQUIRED')
    if cohort.get('models') != candidate['models']:
        raise ValueError('COHORT_MODEL_BINDING_CHANGED')
    for gate in LOCAL_EVIDENCE:
        _evidence(cohort.get('gate_evidence', {}).get(gate))
    receipts = cohort.get('receipts', {})
    protocol_receipt = receipts.get('protocols', {}).get(cohort['suite'], {})
    evaluator = protocol_receipt.get('evaluator', {})
    _evidence([evaluator])
    if evaluator['sha256'] not in {r['sha256'] for r in candidate['files'] if r['role'] == 'evaluator'}:
        raise ValueError('COHORT_EVALUATOR_NOT_CANDIDATE_BOUND')
    if executing_unit_id is not None and executing_unit_id not in cohort['unit_ids']:
        raise ValueError('TRIAL_OUTSIDE_ADMITTED_COHORT')
    executing = units if executing_unit_id is None else [u for u in units if u['unit_id'] == executing_unit_id]
    for unit in executing:
        uid = unit['unit_id']
        item = runtime_index.get('units', {}).get(uid)
        if not item or item.get('env_factory') != 'sim_env:make_env':
            raise ValueError('COHORT_RUNTIME_BINDING_MISSING')
        env = _bound_json(item['env_config'])
        if env.get('purpose') != 'local_frozen_scored' or env.get('condition_sha256') != cohort['condition_sha256']:
            raise ValueError('LOCAL_RUNTIME_PURPOSE_REQUIRED')
        prepared = _bound_json({'path':env['unit_path'], 'sha256':env['unit_sha256']})
        if prepared.get('episode') != runtime_episode(unit):
            raise ValueError('ORIGINAL_EPISODE_NOT_PRESERVED')
        for key, value in env.items():
            if key.endswith('_path') and key[:-5] + '_sha256' in env and _file_sha(value) != env[key[:-5] + '_sha256']:
                raise ValueError('RUNTIME_INPUT_CHANGED')
        protocol = _bound_json({'path':env['protocol_path'], 'sha256':env['protocol_file_sha256']})
        contract_hash = digest({k:v for k,v in protocol.items() if k != 'contract_sha256'})
        if (protocol.get('contract_sha256') != contract_hash or protocol.get('suite') != unit['suite'] or
                protocol.get('wall_seconds') != unit['wall_seconds'] or
                protocol.get('max_primitive_steps') != item.get('max_primitive_steps') or
                protocol_receipt.get('contract_sha256') != contract_hash):
            raise ValueError('COHORT_PROTOCOL_BINDING_CHANGED')
        # Reuse actual engine readback and numeric-conversion evidence for this
        # protocol; local condition declaration does not weaken sensor matching.
        effective = _bound_json(protocol_receipt['effective_runtime'])
        if (effective.get('habitat_sim') != condition['runtime_version'] or
                effective.get('protocol_sha256') != contract_hash or
                not runtime_contract_matches(protocol, effective['effective_contract'], protocol_receipt.get('runtime_conversion'))):
            raise ValueError('DECLARED_RUNTIME_CONTRACT_MISMATCH')
        scene = receipts.get('units', {}).get(uid, {})
        if (scene.get('source_unit_sha256') != digest(unit) or
                scene.get('geometry_sha256') != env.get('geometry_sha256') or
                scene.get('navmesh_sha256') != env.get('navmesh_sha256') or
                scene.get('protocol_sha256') != contract_hash):
            raise ValueError('COHORT_SCENE_EPISODE_BINDING_CHANGED')
        for key in ('geometry_path','navmesh_path','stage_config_path','scene_instance_path','dataset_config_path','dense_gt_path'):
            if not env.get(key) or not env.get(key[:-5] + '_sha256'):
                raise ValueError('COHORT_SCENE_INPUTS_INCOMPLETE')
        _evidence(scene.get('alignment_evidence'))
    return {u['unit_id'] for u in units}


def freeze_execution_cohort(manifest, suite_plan, candidate, runtime_index, declaration, output):
    """Publish only after existing scoped evidence and executing files validate."""
    from copy import deepcopy
    from datetime import datetime, timezone
    row = deepcopy(declaration)
    row.update(schema='navigation.execution-cohort.v1', inventory_sha256=manifest['inventory_sha256'],
               candidate_sha256=candidate['sha256'], runtime_index_sha256=digest(runtime_index),
               condition_sha256=digest(row['condition']), created_at=datetime.now(timezone.utc).isoformat())
    row.pop('sha256', None)
    row['sha256'] = digest(row)
    validate_execution_cohort(manifest, suite_plan, candidate, runtime_index, row)
    write_private(output, row)
    return row
