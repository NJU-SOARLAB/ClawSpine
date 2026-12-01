"""Navigation adapter for the outer benchmark queue, using native frozen batches.

Public identities contain hashes/opaque task IDs only. Native authorities and
receipt bodies stay private. Preparation never invokes a model or scheduler.
"""
import importlib.util
import json
import math
from pathlib import Path
import sys
import fcntl
import os

from benchmark_cycle import (bound, digest, public_path, read, ref, save, sha,
                             stamp, validate_inventory, SHA)

NAV = 'src/ClawSpine/playground/benchmark/navigation/habitat'
ROLES = {'source', 'dependencies', 'prompt', 'runtime', 'modules'}


def verify(root, binding):
    path = public_path(root, binding['path'])
    if sha(path) != binding['sha256']:
        raise ValueError('FROZEN_ARTIFACT_CHANGED')
    return path


def validate_freeze(root, plan, value):
    inventory = validate_inventory(bound(root, plan['inventory']))
    if (value.get('checkpoint_id') != plan['id'] or value.get('scope') != 'selection'
            or value.get('inventory') != plan['inventory'] or value.get('models') != inventory['models']):
        raise ValueError('FREEZE_SCOPE_IDENTITY')
    if value.get('decision_rule') != plan['comparison_policy']:
        raise ValueError('COMPARISON_POLICY_CHANGED')
    if value.get('run_id') != plan['run_id'] or value.get('generation') != plan['generation']:
        raise ValueError('RUN_GENERATION_MISMATCH')
    if value.get('event_sources') != ['results/events/integrated-benchmark-native.jsonl']:
        raise ValueError('VERIFIED_NATIVE_EVENT_PRODUCER_REQUIRED')
    for arm in ('control', 'candidate'):
        artifact = value['artifacts'][arm]
        if artifact.get('status') != 'integrated_frozen' or set(artifact['models']) != set(inventory['models']):
            raise ValueError('FAILED_DORMANT_OR_MODEL_LOCAL_CANDIDATE')
        if not ROLES <= {f['role'] for f in artifact['files']}:
            raise ValueError('INCOMPLETE_INTEGRATED_SOURCE_BINDING')
        for f in artifact['files']:
            verify(root, f)
        if artifact.get('sha256') != digest({k: v for k, v in artifact.items() if k != 'sha256'}):
            raise ValueError('CANDIDATE_HASH_BINDING')
    expected = {(r['row_id'], arm): r for r in inventory['rows'] for arm in ('control', 'candidate')}
    rows = value['rows']
    if len(rows) != len(expected) or len({(r['row_id'], r['arm']) for r in rows}) != len(expected):
        raise ValueError('FULL_CONTROL_CANDIDATE_COVERAGE_REQUIRED')
    seen_trials = set()
    for row in rows:
        original = expected[(row['row_id'], row['arm'])]
        if any(row.get(k) != original[k] for k in ('suite', 'model', 'scope', 'unit_id', 'planned_slot', 'wall_seconds')):
            raise ValueError('ROW_IDENTITY_CHANGED')
        if row.get('availability') == 'unavailable':
            if not row.get('reason') or row.get('trial_id') is not None:
                raise ValueError('EXPLICIT_UNAVAILABLE_ROW_REQUIRED')
            continue
        if original.get('unit_id') is None:
            raise ValueError('UNAUTHORED_TASK_CANNOT_BECOME_EXECUTABLE')
        for key in ('configuration_sha256', 'condition_sha256', 'evaluator_sha256', 'observation_sha256', 'task_sha256', 'candidate_sha256'):
            if not SHA.fullmatch(row.get(key, '')):
                raise ValueError('MISSING_FROZEN_' + key.upper())
        if not row.get('trial_id') or row['trial_id'] in seen_trials:
            raise ValueError('UNIQUE_TRIAL_ID_REQUIRED')
        seen_trials.add(row['trial_id'])
        if row['candidate_sha256'] != value['artifacts'][row['arm']]['sha256']:
            raise ValueError('CANDIDATE_ROW_MISMATCH')
        if row['condition_sha256'] != digest(value['condition']):
            raise ValueError('BENCHMARK_CONDITION_HASH')
        if row['task_sha256'] != original['task_sha256']:
            raise ValueError('FROZEN_TASK_CHANGED')
        verify(root, row['evaluator']); verify(root, row['observation'])
        if row['evaluator']['sha256'] != row['evaluator_sha256'] or row['observation']['sha256'] != row['observation_sha256']:
            raise ValueError('EVALUATOR_OBSERVATION_BINDING')
    for original in inventory['rows']:
        pair = [r for r in rows if r['row_id'] == original['row_id']]
        if all(r.get('availability') != 'unavailable' for r in pair):
            for key in ('condition_sha256', 'evaluator_sha256', 'observation_sha256', 'task_sha256'):
                if pair[0][key] != pair[1][key]:
                    raise ValueError('UNPAIRED_CONTROL_CONDITIONS')
    # A frozen candidate may be evaluated incompletely; missing rows never vanish.
    if stamp(value['frozen_at']) < stamp(plan['created_at']):
        raise ValueError('FREEZE_BACKDATING')
    return value


def private_bound(root, binding):
    path = Path(binding['path'])
    path = (root / path).resolve() if not path.is_absolute() else path.resolve()
    path.relative_to((root / 'private').resolve())
    if 'holdout' in str(path).lower() or sha(path) != binding['sha256']:
        raise ValueError('PRIVATE_NATIVE_AUTHORITY_CHANGED')
    return path


def execution_rows(root, plan, frozen, request):
    """Keep the full freeze; optionally execute an authorized complete prefix.

    The prefix is chosen before results, by original suite/model inventory order.
    Both arms and every available row of each chosen block are mandatory.
    Unavailable and deferred rows remain in the frozen comparison denominator.
    """
    all_rows = [r for r in frozen['rows'] if r.get('availability') != 'unavailable']
    scope = request.get('execution_scope')
    if scope is None:
        return all_rows
    if set(scope) != {'kind', 'block_count', 'authorization'} or scope['kind'] != 'original_inventory_complete_block_prefix':
        raise ValueError('COMPLETE_ORIGINAL_BLOCK_PREFIX_REQUIRED')
    authorization = scope['authorization']
    approved = 'control/maintenance/benchmark-live-recovery-20260920T111902Z/SETUP_CONTINUATION.md'
    if authorization.get('path') != approved:
        raise ValueError('PARTIAL_EXECUTION_USER_AUTHORIZATION_REQUIRED')
    verify(root, authorization)
    inventory = bound(root, plan['inventory'])
    blocks = list(dict.fromkeys((r['suite'], r['model']) for r in inventory['rows'] if r.get('unit_id') is not None))
    count = scope['block_count']
    if isinstance(count, bool) or not isinstance(count, int) or not 1 <= count <= len(blocks):
        raise ValueError('INVALID_COMPLETE_BLOCK_COUNT')
    chosen = set(blocks[:count])
    selected = [r for r in all_rows if (r['suite'], r['model']) in chosen]
    expected = {(r['row_id'], arm) for r in inventory['rows']
                if r.get('unit_id') is not None and (r['suite'], r['model']) in chosen
                for arm in ('control', 'candidate')}
    if {(r['row_id'], r['arm']) for r in selected} != expected:
        raise ValueError('PARTIAL_BLOCK_OR_ARM_NOT_COMPARABLE')
    return selected


def materialize(root, plan, frozen, request, checkpoint_dir):
    """Call the existing native materializer, then validate all emitted configs.

    The owner supplies already integrated native candidate/cohort/runtime inputs.
    Each emitted batch still has the original 228 rows; only selection rows may
    contain executable configurations. No old row or historical namespace is used.
    """
    native_request = read(private_bound(root, request['native_request']))
    if native_request.get('checkpoint_id') != plan['id']:
        raise ValueError('NATIVE_REQUEST_CHECKPOINT')
    module_path = verify(root, plan['adapter']['materializer'])
    sys.path.insert(0, str(module_path.parent))
    try:
        spec = importlib.util.spec_from_file_location('benchmark_native_materializer', module_path)
        module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    finally:
        sys.path.pop(0)
    base = root / 'private/benchmark-checkpoints' / plan['id']
    base.mkdir(parents=True, mode=0o700, exist_ok=True)
    if (base / 'materialization.private.json').exists():
        raise ValueError('PREVIOUS_NATIVE_MATERIALIZATION_REQUIRES_RECONCILIATION')
    expected = {r['trial_id']: r for r in frozen['rows'] if r.get('availability') != 'unavailable'}
    selected = {r['trial_id'] for r in execution_rows(root, plan, frozen, request)}
    actual = {}; commands = []
    worker = verify(root, plan['adapter']['worker'])
    for index, item in enumerate(native_request['batches']):
        paths = {k: private_bound(root, item[k]) for k in ('manifest', 'plan', 'candidate', 'runtime_index', 'execution_cohort')}
        output = base / ('batch-%03d' % index)
        module.materialize(paths['manifest'], paths['plan'], paths['candidate'], paths['runtime_index'], output,
                           scored=True, execution_cohort_path=paths['execution_cohort'])
        batch = read(output / 'batch.private.json')
        for r in batch['rows']:
            if not r.get('configuration'):
                continue
            if r['cohort'] != 'selection' or r['trial_id'] not in expected or r['trial_id'] in actual:
                raise ValueError('NATIVE_BATCH_SCOPE_OR_DUPLICATION')
            cfg = module.read_bound(r['configuration']); row = expected[r['trial_id']]
            if any(cfg[k] != row[k] for k in ('configuration_sha256', 'model', 'unit_id', 'candidate_id')):
                raise ValueError('NATIVE_FROZEN_CONFIG_MISMATCH')
            if cfg.get('condition_sha256') != row['condition_sha256'] or cfg['source_unit_sha256'] != row['task_sha256']:
                raise ValueError('NATIVE_TASK_CONDITION_MISMATCH')
            candidate = read(paths['candidate'])
            if candidate['sha256'] != frozen['artifacts'][row['arm']]['native_candidate_sha256']:
                raise ValueError('NATIVE_DEPLOYMENT_CANDIDATE_MISMATCH')
            actual[r['trial_id']] = r['configuration']
        # The real worker supports modulo shards. One logical row per shard makes
        # the evaluated packing executable without changing the frozen228 batch.
        for slot, native_row in enumerate(batch['rows']):
            if not native_row.get('configuration'):
                continue
            if native_row['trial_id'] not in selected:
                continue
            row = expected[native_row['trial_id']]
            commands.append({'batch_sha256': batch['sha256'], 'trial_id': row['trial_id'],
                             'required_seconds': row['wall_seconds'] + plan['budget'].get('lifecycle_seconds_per_trial', 170),
                             'argv': ['python', str(worker), '--batch', str(output / 'batch.private.json'),
                                      '--shard-index', str(slot), '--shard-count', '228',
                                      '--output', '<fresh-worker-private-output>/batch-%03d-shard-%03d' % (index, slot),
                                      '--persistent-output', '<fresh-NAS-private-output>/batch-%03d-shard-%03d' % (index, slot),
                                      '--node', '<frozen-PUBLIC_NODE>'], 'requires_registered_md_ak_job': True,
                             'environment_required': ['NAVIGATION_SCHEDULER_JOB_ID', 'NAVIGATION_JOB_DEADLINE'],
                             'submission_owner': 'original serialized primary'})
    if set(actual) != set(expected):
        raise ValueError('NATIVE_MATERIALIZATION_MISSING_ROWS')
    schedule = schedule_commands(commands, request['reservation'], plan['budget'].get('capacity_margin_fraction', 0.30))
    receipt = {'checkpoint_id': plan['id'], 'configurations': actual, 'commands': commands, 'schedule': schedule,
               'execution_scope': request.get('execution_scope'),
               'deferred_trial_ids': sorted(set(expected) - selected),
               'request': request['native_request'], 'submitted': False}
    save(base / 'materialization.private.json', receipt)
    return {'prepared': len(actual), 'planned': len(frozen['rows']), 'submitted': False,
            'scheduled_trials': len(commands), 'deferred_executable_trials': len(expected) - len(commands),
            'execution_scope': request.get('execution_scope'),
            'native_receipt_sha256': sha(base / 'materialization.private.json'),
            'worker_sha256': sha(worker), 'materializer_sha256': sha(module_path), 'schedule': schedule}


def schedule_commands(commands, reservation, margin):
    lanes = [0] * int(reservation['gpus'])
    for command in sorted(commands, key=lambda c: (-c['required_seconds'], c['trial_id'])):
        lane = lanes.index(min(lanes))
        command['gpu_lane'] = lane; command['lane_start_seconds'] = lanes[lane]
        lanes[lane] += command['required_seconds']
    if max(lanes, default=0) * (1 + margin) > reservation['wall_seconds']:
        raise ValueError('NATIVE_WORKER_SCHEDULE_EXCEEDS_RESERVED_WALL')
    return {'kind': 'native_modulo228_shards_lpt_lanes', 'lanes': len(lanes),
            'logical_shards': len(commands), 'lane_seconds': lanes, 'margin_fraction': margin,
            'required_wall_seconds_with_margin': max(lanes, default=0) * (1 + margin),
            'execution': 'owner executes commands sequentially within each gpu_lane; lanes run concurrently only inside registered admitted allocation'}


def collect_events(root, frozen):
    """Consume the real trial_admitted/trial_finished chain, never lifecycle scores."""
    expected = {r['trial_id']: r for r in frozen['rows'] if r.get('availability') != 'unavailable'}
    events = {}; problems = []
    for source in frozen.get('event_sources', []):
        # Do not ingest private logs/answers, or follow aliases into private data.
        try:
            path = public_path(root, source)
        except FileNotFoundError:
            continue
        with path.open() as stream:
            for line in stream:
                if not line.endswith('\n'):
                    continue
                e = json.loads(line)
                if e.get('attempt_id') not in expected or e.get('type') not in {'trial_admitted', 'trial_finished'}:
                    continue
                row = expected[e['attempt_id']]; payload = e.get('payload', {})
                if (e.get('run_id') != frozen['run_id'] or e.get('split') != 'selection'
                        or any(e.get(k) != row[k] for k in ('model', 'candidate_id', 'suite'))
                        or e.get('episode_id') != row['unit_id']
                        or payload.get('configuration_sha256') != row['configuration_sha256']
                        or payload.get('condition_sha256') != row['condition_sha256']
                        or stamp(e['occurred_at']) < stamp(frozen['frozen_at'])):
                    problems.append({'trial_id': row['trial_id'], 'cause': 'EVENT_IDENTITY_MISMATCH'})
                    continue
                key = (row['trial_id'], e['type'])
                if key in events and events[key] != e:
                    problems.append({'trial_id': row['trial_id'], 'cause': 'CONFLICTING_TERMINAL_OR_ADMISSION'})
                else:
                    events[key] = e
    bad = {p['trial_id'] for p in problems}; rows = []
    for frozen_row in frozen['rows']:
        tid = frozen_row.get('trial_id'); done = events.get((tid, 'trial_finished'))
        payload = (done or {}).get('payload', {}); metrics = payload.get('metrics', {})
        valid = (tid not in bad and (tid, 'trial_admitted') in events and payload.get('scored') is True
                 and payload.get('status') in {'completed', 'timed_out'} and type(payload.get('success')) is bool
                 and not (payload.get('status') == 'timed_out' and payload.get('success') is True)
                 and payload.get('released') is True and SHA.fullmatch(payload.get('receipt_sha256', '')) is not None
                 and all(type(v) in (int, float) and math.isfinite(v) for v in metrics.values())
                 and all(k in metrics for k in frozen_row.get('required_metrics', [])))
        rows.append({k: frozen_row.get(k) for k in ('row_id', 'arm', 'suite', 'model', 'trial_id')} |
                    {'status': 'valid' if valid else 'invalid' if done else 'unavailable' if frozen_row.get('availability') == 'unavailable' else 'unrun',
                     'success': payload['success'] if valid else None, 'metrics': metrics if valid else {},
                     'event_id': (done or {}).get('event_id'), 'receipt_sha256': payload.get('receipt_sha256'),
                     'available_at': (done or {}).get('occurred_at'),
                     'observed_metrics': metrics, 'observed_success': payload.get('observed_success', payload.get('success')),
                     'native_status': payload.get('native_status', payload.get('status'))})
    groups = []
    for suite, model in sorted({(r['suite'], r['model']) for r in rows}):
        group = [r for r in rows if r['suite'] == suite and r['model'] == model]
        arms = {a: [r for r in group if r['arm'] == a] for a in ('control', 'candidate')}
        complete = all(r['status'] == 'valid' for r in group)
        groups.append({'suite': suite, 'model': model, 'scope': 'selection', 'planned_per_arm': len(arms['candidate']),
                       'complete_comparable': complete,
                       'arms': {a: {'valid': sum(r['status'] == 'valid' for r in arm),
                                    'successes': sum(r['success'] is True for r in arm) if complete else None} for a, arm in arms.items()},
                       'delta_successes': sum(r['success'] is True for r in arms['candidate']) - sum(r['success'] is True for r in arms['control']) if complete else None})
    complete = bool(rows) and all(r['status'] == 'valid' for r in rows)
    return {'schema': 'benchmark.collection.v1', 'checkpoint_id': frozen['checkpoint_id'],
            'freeze_sha256': digest(frozen), 'planned': len(rows), 'planned_executable': len(expected),
            'terminal': sum(r['status'] in {'valid', 'invalid'} for r in rows),
            'valid': sum(r['status'] == 'valid' for r in rows), 'rows': rows, 'groups': groups,
            'problems': problems, 'full_comparable': complete,
            'nonregression_and_gain': complete and all(g['delta_successes'] >= 0 for g in groups) and any(g['delta_successes'] > 0 for g in groups)}


def project_native_metrics(root, row, cfg, raw):
    """Use the frozen official evaluator projection; never infer new success rules."""
    binding = row.get('metrics_evaluator')
    if not binding:
        return raw  # Earlier frozen generations retain their original behavior.
    path = verify(root, binding)
    spec = importlib.util.spec_from_file_location('frozen_metric_projection', path)
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    result = module.official_metrics(cfg['suite'], raw, subgoal_count=cfg.get('subgoal_count'))
    if cfg['suite'] == 'goat_bench':
        result['goat_subgoal_sr'] = result['partial_success']
    elif cfg['suite'] == 'mp3d_eqa':
        # This is the existing evaluator.aggregate success fallback, not SPL.
        result['success'] = result['answer_accuracy']
        result['eqa_accuracy'] = result['answer_accuracy']
    return result


def ingest_receipts(root, frozen, request):
    """Publish verified real native receipts in the existing benchmark event format.

    Run only after the original owner recovered immutable worker outputs. Native
    receipts retain their times; no launch/queue/stop status is a measured score.
    """
    prepared = read(root / 'private/benchmark-checkpoints' / frozen['checkpoint_id'] / 'materialization.private.json')
    expected = {r['trial_id']: r for r in frozen['rows'] if r.get('availability') != 'unavailable'}
    out = root / 'results/events/integrated-benchmark-native.jsonl'
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open('a+') as stream:
        fcntl.flock(stream, fcntl.LOCK_EX); stream.seek(0)
        prior = [json.loads(line) for line in stream if line.strip()]
        known = {e['event_id']: e for e in prior}; seq = max((e['source_seq'] for e in prior), default=0)
        for item in request['receipts']:
            raw_path = private_bound(root, item); receipt = read(raw_path); tid = receipt['trial_id']
            row = expected[tid]
            binding = prepared['configurations'][tid]
            cfg = read(private_bound(root, binding))
            if any(receipt.get(k) != cfg[k] or cfg[k] != row[k] for k in ('trial_id', 'model', 'unit_id', 'candidate_id', 'configuration_sha256')):
                raise ValueError('NATIVE_RECEIPT_IDENTITY_MISMATCH')
            if not receipt.get('finished_at'):
                continue
            body = receipt.get('body_receipt') or {}; metrics = body.get('metrics') or {}
            try:
                metrics = project_native_metrics(root, row, cfg, metrics)
            except (ValueError, TypeError, KeyError):
                metrics = {}  # Invalid official evidence stays an invalid outcome.
            native_valid = (all(receipt.get(k) is True for k in ('inputs_unchanged', 'prompt_wire_verified', 'model_binding_verified', 'released'))
                            and receipt.get('admitted') is True and receipt.get('scored') is True
                            and receipt.get('status') in {'completed', 'timeout'}
                            and body.get('status') not in {'backend_error', 'model_incomplete'}
                            and type(metrics.get('success')) in (int, float) and metrics.get('success') in (0, 1)
                            and not (metrics.get('success') == 1 and (receipt.get('status') == 'timeout' or body.get('status') in {'timeout', 'timed_out'})))
            public_metrics = {target: metrics[source] for source, target in
                              [('spl', 'spl'), ('distance_to_goal', 'ne'), ('ndtw', 'ndtw'),
                               ('goat_subgoal_sr', 'goat_subgoal_sr'), ('eqa_accuracy', 'eqa_accuracy')] if source in metrics}
            native_valid = native_valid and all(type(v) in (int, float) and math.isfinite(v) for v in public_metrics.values())
            common = {'configuration_sha256': row['configuration_sha256'], 'condition_sha256': row['condition_sha256'],
                      'benchmark_condition': frozen['condition'], 'receipt_sha256': item['sha256']}
            envelope = {'run_id': frozen['run_id'], 'candidate_id': row['candidate_id'], 'model': row['model'], 'suite': row['suite'],
                        'split': 'selection', 'episode_id': row['unit_id'], 'attempt_id': tid, 'generation': frozen['generation']}
            wire = receipt.get('wire') or []
            generated = []
            if receipt.get('admitted') is True and wire:
                generated.append({'type': 'trial_admitted', 'occurred_at': wire[0]['at'], 'payload': common})
            generated.append({'type': 'trial_finished', 'occurred_at': receipt['finished_at'], 'payload': {**common,
                              'status': ('timed_out' if receipt['status'] == 'timeout' else 'completed') if native_valid else 'invalidated',
                              'scored': bool(native_valid), 'success': bool(metrics['success']) if native_valid else None,
                              'metrics': {k: v for k, v in public_metrics.items() if type(v) in (int, float) and math.isfinite(v)},
                              'native_status': receipt.get('status'), 'body_status': body.get('status'),
                              'observed_success': metrics.get('success') if metrics.get('success') in (0, 1) else None,
                              'released': receipt.get('released') is True}})
            for event in generated:
                eid = frozen['checkpoint_id'] + '-' + tid + '-' + event['type']
                event = {**envelope, **event, 'event_id': eid, 'source_id': 'integrated-benchmark-native'}
                if eid in known:
                    if {k: v for k, v in known[eid].items() if k != 'source_seq'} != event:
                        raise ValueError('NATIVE_EVENT_HISTORY_CHANGED')
                    continue
                seq += 1; event['source_seq'] = seq; known[eid] = event
                stream.write(json.dumps(event, separators=(',', ':'), allow_nan=False) + '\n')
        stream.flush(); os.fsync(stream.fileno())
    return {'source': str(out.relative_to(root)), 'source_seq': seq}


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, required=True)
    parser.add_argument('--freeze', type=Path, required=True)
    parser.add_argument('--receipt-index', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(ingest_receipts(args.root.resolve(), read(args.freeze), read(args.receipt_index))))
