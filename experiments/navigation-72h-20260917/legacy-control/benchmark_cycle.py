"""Durable outer benchmark obligations. No network, model, robot or job submission.

DEV completion is evidence, never benchmark completion. The resident supervisor
owns claims; native adapters own input materialization and factual event receipt
validation. Immutable plans/freezes and a locked journal survive interrupted turns.
"""
import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import time

CONFIG = 'control/benchmark-cycle-config.json'
STATE = 'control/benchmark-cycle-state.json'
REPORT = 'reports/benchmark-cycle.json'
TERMINAL = {'decided', 'incomplete', 'stopped'}
JOB_TERMINAL = {'SUCCEEDED', 'FAILED', 'STOPPED', 'CANCELLED', 'FINISHED', 'COMPLETED'}
ID = re.compile(r'[A-Za-z0-9_-]{1,120}\Z')
SHA = re.compile(r'[a-f0-9]{64}\Z')


def read(path, default=None):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return default


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'),
                                     ensure_ascii=False, allow_nan=False).encode()).hexdigest()


def sha(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for block in iter(lambda: stream.read(1048576), b''):
            h.update(block)
    return h.hexdigest()


def stamp(value):
    return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()


def utc(current=None):
    return datetime.fromtimestamp(time.time() if current is None else current, timezone.utc).isoformat()


def save(path, value, immutable=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    raw = (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + '\n').encode()
    if immutable and path.exists():
        if path.read_bytes() != raw:
            raise ValueError('IMMUTABLE_CHECKPOINT_CHANGED')
        return
    temp = path.with_name(path.name + '.' + str(os.getpid()) + '.tmp')
    with temp.open('wb') as stream:
        stream.write(raw); stream.flush(); os.fsync(stream.fileno())
    temp.replace(path)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


@contextmanager
def locked(root):
    (root / 'control').mkdir(parents=True, exist_ok=True)
    with (root / 'control/benchmark-cycle.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def public_path(root, value):
    if not isinstance(value, str) or Path(value).is_absolute() or '..' in Path(value).parts:
        raise ValueError('PUBLIC_RUN_RELATIVE_EVIDENCE_REQUIRED')
    p = (root / value).resolve(strict=True)
    rel = str(p.relative_to(root.resolve())).lower()
    if any(x in rel for x in ('private', 'holdout', 'secret', 'credential')) or not p.is_file():
        raise ValueError('PRIVATE_EVIDENCE_FORBIDDEN')
    return p


def ref(root, value):
    return {'path': value, 'sha256': sha(public_path(root, value))}


def bound(root, value):
    path = public_path(root, value['path'])
    if sha(path) != value['sha256']:
        raise ValueError('FROZEN_SOURCE_CHANGED')
    return read(path)


def config(root):
    return read(root / CONFIG, {})


def state_read(root):
    return read(root / STATE, {'version': 1, 'checkpoints': [], 'consumed_triggers': []})


def active_checkpoint(state):
    return next((c for c in state['checkpoints'] if c['status'] not in TERMINAL), None)


def plan(root, checkpoint):
    return bound(root, checkpoint['plan'])


def folder(root, checkpoint):
    return root / 'control/benchmark-checkpoints' / checkpoint['id']


def resource_snapshot(root, cfg, current=None, excluding=None):
    """Conservative accounting; never modify/refund another owner's reservation.

    Sum job max(observed allocation, explicit reservation), then retain research
    and benchmark allowances as additional conservative holds. Some overlap is
    intentionally double reserved until a future accounting owner proves joins.
    """
    current = time.time() if current is None else current
    run = read(root / 'run.json')
    jobs = read(root / 'control/jobs.json', {'jobs': []})['jobs']
    spent = 0.0; live = 0
    for job in jobs:
        if job.get('run_id') != run['run_id']:
            continue
        gpus = int(job.get('gpus', 0))
        terminal = str(job.get('status', '')).upper() in JOB_TERMINAL
        if not terminal:
            live += gpus
        seconds = job.get('gpu_allocation_seconds_observed')
        if seconds is None and job.get('submitted_at'):
            end = job.get('ended_at') or job.get('finished_at') or job.get('terminal_observed_at')
            seconds = max(0, min(current, stamp(end)) - stamp(job['submitted_at'])) if end else max(0, current - stamp(job['submitted_at']))
        allocated = max(0, float(seconds or 0)) * gpus / 3600
        reserved = float(job.get('reserved_gpu_hours') or 0)
        if not terminal and job.get('deadline') and job.get('submitted_at'):
            reserved = max(reserved, max(0, stamp(job['deadline']) - stamp(job['submitted_at'])) * gpus / 3600)
        spent += max(allocated, reserved)
    research = read(root / 'control/research-cycle-state.json', {})
    cycles = [*research.get('history', []), research.get('current')]
    research_hold = sum(float(c.get('resource_reservations', {}).get('gpu_hours',
                                  c.get('budget', {}).get('gpu_hours', 0))) for c in cycles if c)
    benchmark_hold = sum(c.get('reserved_gpu_hours', 0) for c in state_read(root)['checkpoints'] if c['id'] != excluding)
    cap = min(float(cfg.get('global_gpu_hours', 576)), float(run['limits']['max_gpu_hours']))
    concurrency = min(int(cfg.get('global_gpus', 8)), int(run['limits'].get('max_concurrent_gpus', 8)))
    return {'job_charge_gpu_hours': spent, 'research_hold_gpu_hours': research_hold,
            'benchmark_hold_gpu_hours': benchmark_hold, 'available_gpu_hours': max(0, cap - spent - research_hold - benchmark_hold),
            'available_gpus': max(0, concurrency - live), 'global_gpu_hours': cap,
            'global_gpus': concurrency, 'deadline': run['deadline'],
            'remaining_seconds': max(0, stamp(run['deadline']) - current),
            'accounting': 'conservative nonrefunding holds; possible overlap retained'}


def workload_capacity(root, p, current=None, frozen=None):
    """Whole executable inventory, including lifecycle, packing and margin."""
    current = time.time() if current is None else current
    inventory = bound(root, p['inventory'])
    budget = p['budget']; resource = resource_snapshot(root, config(root), current, excluding=p['id'])
    rows = frozen['rows'] if frozen else [r for r in inventory['rows'] for _ in range(2)]
    executable = [r for r in rows if r.get('unit_id') is not None and r.get('availability') != 'unavailable']
    lifecycle = budget.get('lifecycle_seconds_per_trial', 170)
    margin = budget.get('capacity_margin_fraction', 0.30)
    gpus = min(int(budget['gpus']), resource['available_gpus'])
    seconds = max(0, min(budget['wall_seconds'], resource['remaining_seconds'] - p['final_reserve_seconds']))
    durations = sorted((r['wall_seconds'] + lifecycle for r in executable), reverse=True)
    lanes = [0] * gpus
    for duration in durations:
        if lanes: lanes[lanes.index(min(lanes))] += duration
    raw = sum(r['wall_seconds'] for r in executable) / 3600
    with_lifecycle = sum(durations) / 3600
    required = with_lifecycle * (1 + margin)
    packed = max(lanes, default=float('inf')) * (1 + margin) if executable else 0
    capacity = min(budget['gpu_hours'], resource['available_gpu_hours'], gpus * seconds / 3600)
    reasons = []
    if not gpus: reasons.append('NO_AVAILABLE_REGISTERED_GPU_CAPACITY')
    if required > capacity: reasons.append('EXECUTABLE_WORKLOAD_WITH_MARGIN_EXCEEDS_REMAINING_CAPACITY')
    if packed > seconds: reasons.append('PACKED_EXECUTABLE_WALL_WITH_MARGIN_EXCEEDS_RESERVED_WINDOW')
    return {'selection_planned': inventory['planned'], 'comparison_planned': inventory['planned'] * 2,
            'executable_trials': len(executable), 'unavailable_selection_rows': sum(r.get('unit_id') is None for r in inventory['rows']),
            'raw_trial_gpu_hours': raw, 'lifecycle_gpu_hours': with_lifecycle - raw,
            'required_gpu_hours_with_lifecycle': with_lifecycle, 'margin_fraction': margin,
            'required_gpu_hours_with_margin': required, 'available_gpus': gpus,
            'remaining_window_seconds': seconds, 'raw_capacity_gpu_hours': capacity,
            'margin_adjusted_capacity_gpu_hours': capacity / (1 + margin),
            'packed_wall_seconds_with_margin': packed if math.isfinite(packed) else None,
            'full_executable_fits': not reasons, 'capacity_blockers': reasons,
            'resource_snapshot': resource,
            'availability_basis': 'current registered run allocations and conservative nonrefunding holds; physical worker admission rechecked by submission owner'}


def amend_budget(root, checkpoint_id, current=None):
    """Prospective revision only; never clear or duplicate an integration claim."""
    root = Path(root); current = time.time() if current is None else current
    with locked(root):
        state = state_read(root); c = next(c for c in state['checkpoints'] if c['id'] == checkpoint_id)
        if (c['status'] not in {'queued', 'blocked'} or c.get('freeze') or c.get('reservation')
                or c.get('materialization') or c.get('reserved_gpu_hours')
                or any(j.get('checkpoint_id') == c['id'] or j.get('benchmark_checkpoint_id') == c['id'] for j in read(root / 'control/jobs.json', {'jobs': []})['jobs'])
                or (folder(root, c) / 'freeze.json').exists()
                or (root / 'private/benchmark-checkpoints' / c['id'] / 'materialization.private.json').exists()):
            raise ValueError('BUDGET_AMENDMENT_REQUIRES_PREFREEZE_BOUNDARY')
        if (c.get('active_claim') or {}).get('phase', 'integration') != 'integration':
            raise ValueError('BUDGET_AMENDMENT_ACTIVE_PHASE')
        old = c['plan']; p = plan(root, c); cfg = config(root)
        new_budget = {**p['budget'], 'gpus': min(8, cfg.get('global_gpus', 8), read(root / 'run.json')['limits']['max_concurrent_gpus']),
                      'capacity_margin_fraction': 0.30, 'lifecycle_seconds_per_trial': 170}
        new_budget['rationale'] = 'Full executable original inventory; measured admission up to original8GPU; lifecycle plus30percent margin; final2h preserved.'
        if p['budget'] == new_budget: return c
        p = {**p, 'budget': new_budget, 'previous_plan': old, 'amended_at': utc(current),
             'amendment_reason': 'User-authorized removal of artificial4GPU cap; no workload subset or global/deadline increase'}
        p['capacity_at_amendment'] = workload_capacity(root, p, current)
        target = folder(root, c) / ('plan-budget-' + digest(p)[:16] + '.json')
        save(target, p, immutable=True)
        c.setdefault('plan_history', []).append(old); c['plan'] = ref(root, str(target.relative_to(root)))
        c.setdefault('budget_amendments', []).append({'at': utc(current), 'previous_plan': old, 'plan': c['plan']})
        # Revision belongs to the in-flight work claim and must remain stable.
        save(root / STATE, state); publish(root, state, current)
        return c


def validate_inventory(value):
    rows = value['rows']; models = value['models']
    if not rows or len(rows) != value['planned'] or len({r['row_id'] for r in rows}) != len(rows):
        raise ValueError('COMPLETE_UNIQUE_INVENTORY_REQUIRED')
    if any(r['scope'] != 'selection' or r['model'] not in models for r in rows):
        raise ValueError('SELECTION_SCOPE_REQUIRED')
    keys = [(r['suite'], r['planned_slot'], r['model']) for r in rows]
    if len(set(keys)) != len(keys):
        raise ValueError('DUPLICATE_TASK_MODEL')
    for suite in value['suites']:
        for model in models:
            group = [r for r in rows if r['suite'] == suite['suite'] and r['model'] == model]
            if len(group) != suite['selection']:
                raise ValueError('FULL_PLANNED_COVERAGE_REQUIRED')
        slots = [{r['planned_slot'] for r in rows if r['suite'] == suite['suite'] and r['model'] == m} for m in models]
        if any(s != slots[0] for s in slots):
            raise ValueError('CROSS_MODEL_TASK_MISMATCH')
    if {r['suite'] for r in rows} != {s['suite'] for s in value['suites']}:
        raise ValueError('UNDECLARED_SUITE')
    return value


def triggers(root, cfg, state, current):
    consumed = set(state['consumed_triggers']); result = []
    for stage in cfg.get('stage_checkpoints', []):
        key = 'stage:' + stage['id']
        if stamp(stage['due_at']) <= current and key not in consumed:
            result.append(key)
    rs = read(root / 'control/research-cycle-state.json', {})
    last = state['checkpoints'][-1]['created_at'] if state['checkpoints'] else cfg['cadence_anchor_at']
    completed = [c for c in [*rs.get('history', []), rs.get('current')] if c and c.get('implementation_completed_at')
                 and stamp(c['implementation_completed_at']) > stamp(last)]
    if completed and (len(completed) >= cfg['max_dev_cycles'] or current - stamp(last) >= cfg['max_dev_seconds']):
        result.append('dev:' + digest([c['id'] for c in completed]))
    offer = read(root / 'control/benchmark-candidate-offer.json', {})
    if offer.get('status') == 'ready_integrated' and offer.get('artifact'):
        # A local failed/dormant/improved label does not create an integrated offer.
        bound(root, offer['artifact'])
        key = 'candidate:' + digest(offer)
        if key not in consumed:
            result.append(key)
    return result


def project(root, current=None):
    root = Path(root); cfg = config(root)
    if not cfg.get('enabled'):
        return None
    current = time.time() if current is None else current
    with locked(root):
        state = state_read(root); checkpoint = active_checkpoint(state)
        due = triggers(root, cfg, state, current)
        if not checkpoint and due and not state.get('operator_stopped'):
            inventory = validate_inventory(bound(root, cfg['inventory']))
            generation = len(state['checkpoints']) + 1
            ident = 'benchmark-g%03d-' % generation + digest(due)[:12]
            resource = resource_snapshot(root, cfg, current)
            spec = {'schema': 'benchmark.checkpoint-plan.v1', 'id': ident, 'generation': generation,
                    'run_id': read(root / 'run.json')['run_id'], 'created_at': utc(current),
                    'triggers': due, 'inventory': cfg['inventory'], 'selection_planned': inventory['planned'],
                    'comparison_policy': cfg['comparison_policy'], 'budget': cfg['budget'],
                    'remaining_at_plan': resource, 'deadline': resource['deadline'],
                    'final_reserve_seconds': cfg['final_reserve_seconds'],
                    'holdout': {'sealed': True, 'repeated_tuning_use': False,
                                'full_estimated_seconds': cfg.get('full_holdout_estimated_seconds'),
                                'complete_feasible_at_plan': resource['remaining_seconds'] >= cfg.get('full_holdout_estimated_seconds', 0) + cfg['final_reserve_seconds']},
                    'integration': cfg.get('integration', {}), 'adapter': cfg['adapter']}
            offer = read(root / 'control/benchmark-candidate-offer.json', {})
            if offer.get('status') == 'ready_integrated' and offer.get('kind') == 'integrated_prepared_runtime_repair':
                repair = bound(root, offer['artifact'])
                auth = repair.get('authorization', {})
                if auth.get('path') != 'control/maintenance/benchmark-live-recovery-20260920T111902Z/SETUP_CONTINUATION.md':
                    raise ValueError('PREPARED_RUNTIME_USER_AUTHORIZATION_REQUIRED')
                if sha(public_path(root, auth['path'])) != auth.get('sha256'):
                    raise ValueError('PREPARED_RUNTIME_AUTHORIZATION_CHANGED')
                parent = next((x for x in state['checkpoints'] if x['id'] == repair.get('parent_checkpoint_id')), None)
                diagnostic = bound(root, repair['diagnostic'])
                jobs = read(root / 'control/jobs.json', {'jobs': []})['jobs']
                job = next((j for j in jobs if j.get('job_id') == diagnostic.get('job_id')), None)
                if (not parent or parent['status'] not in TERMINAL or repair.get('parent_freeze') != parent.get('freeze')
                        or repair.get('parent_decision') != parent.get('decision')
                        or not job or job.get('status') != 'SUCCEEDED' or job.get('run_id') != spec['run_id']
                        or diagnostic.get('status') != 'PREPARED_RUNTIME_FULL_SETUP_PASS'
                        or any(diagnostic.get(k) is not True for k in ('cross_trial_isolation', 'actor_permissions', 'released'))
                        or any(diagnostic.get(k) != 0 for k in ('model_calls', 'embedding_calls'))):
                    raise ValueError('ACTUAL_PREPARED_RUNTIME_REPAIR_REQUIRED')
                worker = repair['worker']
                if sha(public_path(root, worker['path'])) != worker['sha256']:
                    raise ValueError('PREPARED_RUNTIME_WORKER_CHANGED')
                if repair.get('service_diagnostic'):
                    service = bound(root, repair['service_diagnostic'])
                    service_job = next((j for j in jobs if j.get('job_id') == service.get('job_id')), None)
                    service_source = repair['service_source']
                    services = service.get('services', [])
                    if (not service_job or service_job.get('status') != 'SUCCEEDED'
                            or service_job.get('run_id') != spec['run_id']
                            or service.get('status') != 'SERVICES_READY' or service.get('released') is not True
                            or {s.get('name') for s in services} != {'body', 'memory'}
                            or any(s.get('socket_present') is not True or s.get('exit_before_cleanup') is not None for s in services)
                            or any(service.get(k) != 0 for k in ('model_calls', 'embedding_calls', 'new_native_actor_calls', 'new_provider_requests'))
                            or sha(public_path(root, service_source['path'])) != service_source['sha256']
                            or service.get('repair_sources', {}).get('sim_env.py') != service_source['sha256']):
                        raise ValueError('ACTUAL_SOURCE_BOUND_SERVICES_REQUIRED')
                spec['adapter'] = {**spec['adapter'], 'worker': worker}
                spec['budget'] = dict(plan(root, parent)['budget'])
                spec['integration'] = {'status': 'ready_integrated_prepared_runtime_repair',
                    'owner': 'original serialized primary SID', 'repair_continuation': offer['artifact'],
                    'scientific_selection_unchanged': True, 'missing': ['actual native qualification and fixed block results']}
                spec['repair_parent'] = {'checkpoint_id': parent['id'], 'decision': parent['decision'],
                    'reservation_gpu_hours_retained': parent['reserved_gpu_hours'], 'no_refund': True,
                    'new_reservation_required': True}
            if offer.get('status') == 'ready_integrated' and offer.get('kind') == 'cause_specific_bootstrap_repair':
                repair = bound(root, offer['artifact'])
                parent = next((x for x in state['checkpoints'] if x['id'] == repair.get('parent_checkpoint_id')), None)
                if (not parent or parent['status'] not in TERMINAL or repair.get('parent_freeze') != parent.get('freeze')
                        or repair.get('parent_decision') != parent.get('decision')
                        or repair.get('authorization_kind') != 'explicit_user_cause_specific_continuation'
                        or bound(root, repair['diagnostic']).get('gate_status') != 'PASS'
                        or bound(root, repair['diagnostic']).get('scheduler_status') != 'SUCCEEDED'):
                    raise ValueError('CAUSE_SPECIFIC_REPAIR_EVIDENCE_REQUIRED')
                bound(root, repair['authorization'])
                diagnostic = bound(root, repair['diagnostic'])
                jobs = read(root / 'control/jobs.json', {'jobs':[]})['jobs']
                job = next((j for j in jobs if j.get('job_id') == diagnostic.get('job_id')), None)
                if (not job or job.get('run_id') != spec['run_id'] or job.get('status') != 'SUCCEEDED'
                        or any(diagnostic.get(k) != 0 for k in ('native_calls','model_calls','embedding_calls'))):
                    raise ValueError('ACTUAL_HARDWARE_ONLY_JOB_REQUIRED')
                for key, observed in [('runner','runner_source_sha256'),('hardware_gate','gate_source_sha256')]:
                    binding = repair[key]
                    if sha(public_path(root, binding['path'])) != binding['sha256'] or diagnostic.get(observed) != binding['sha256']:
                        raise ValueError('ACTUAL_REPAIR_SOURCE_BINDING_REQUIRED')
                spec['integration'] = {'status':'ready_integrated_bootstrap_repair',
                    'owner':'original serialized primary SID', 'repair_continuation':offer['artifact'],
                    'parent_checkpoint_id':parent['id'], 'parent_freeze':parent['freeze'],
                    'missing':repair['remaining_work'], 'scientific_selection_unchanged':True}
                spec['budget'] = dict(plan(root, parent)['budget'])
                spec['repair_parent'] = {'checkpoint_id':parent['id'], 'decision':parent['decision'],
                    'reservation_gpu_hours_retained':parent['reserved_gpu_hours'],
                    'no_refund':True, 'new_reservation_required':True}
            checkpoint = {'id': ident, 'generation': generation, 'created_at': utc(current), 'status': 'queued',
                          'revision': 0, 'reserved_gpu_hours': 0, 'claims': []}
            target = folder(root, checkpoint) / 'plan.json'; save(target, spec, immutable=True)
            checkpoint['plan'] = ref(root, str(target.relative_to(root)))
            state['checkpoints'].append(checkpoint)
            state['consumed_triggers'] = sorted(set(state['consumed_triggers'] + due))
        if checkpoint:
            # An unresolved integration cannot silently consume the final reserve.
            final_due = [x for x in due if x == 'stage:final-artifact-freeze']
            if final_due and not checkpoint.get('active_claim') and checkpoint['status'] not in {'running', 'preparing', 'decision_ready'}:
                checkpoint.update(status='finalization_ready', revision=checkpoint['revision'] + 1)
                state['consumed_triggers'] = sorted(set(state['consumed_triggers'] + final_due))
            # One claim survives crashes. Unchanged evidence never starts another LLM.
            active = read(root / 'control/active-review.json', {})
            claim = checkpoint.get('active_claim')
            if claim and active.get('review_id') == claim['review_id'] and active.get('status') in {'completed', 'failed'}:
                checkpoint.update(status='blocked', blocker='UNCONSUMED_OWNER_TURN', active_claim=None)
            if checkpoint['status'] == 'running':
                from navigation_benchmark import collect_events
                frozen = bound(root, checkpoint['freeze'])
                collection = collect_events(root, frozen)
                target = folder(root, checkpoint) / ('collection-' + digest(collection)[:16] + '.json')
                save(target, collection, immutable=True)
                checkpoint['collection'] = ref(root, str(target.relative_to(root)))
                if collection['terminal'] == collection['planned_executable'] or current >= stamp(checkpoint['evaluation_deadline']):
                    checkpoint.update(status='decision_ready', revision=checkpoint['revision'] + 1)
        save(root / STATE, state)
        return publish(root, state, current)


def publish(root, state, current=None):
    values = []
    for c in state['checkpoints']:
        p = plan(root, c)
        inventory = bound(root, p['inventory'])
        required_hours = sum(r['wall_seconds'] + 170 for r in inventory['rows']) * 2 / 3600
        available_window_hours = p['budget']['gpus'] * min(p['budget']['wall_seconds'],
            max(0, stamp(p['deadline']) - (time.time() if current is None else current) - p['final_reserve_seconds'])) / 3600
        collection = bound(root, c['collection']) if c.get('collection') else {}
        values.append({'id': c['id'], 'generation': c['generation'], 'status': c['status'],
                       'created_at': c['created_at'], 'triggers': p['triggers'], 'plan': c['plan'],
                       'selection_planned': p['selection_planned'],
                       'comparison_planned': p['selection_planned'] * 2,
                       'terminal': collection.get('terminal', 0), 'valid': collection.get('valid', 0),
                       'full_comparable': collection.get('full_comparable', False),
                       'measured_groups': collection.get('groups', []),
                       'reserved_gpu_hours': c['reserved_gpu_hours'], 'deadline': p['deadline'],
                       'evaluation_deadline': c.get('evaluation_deadline'),
                       'blocker': c.get('blocker'), 'decision': c.get('decision'),
                       'holdout_sealed': True, 'promotion': False})
        values[-1]['executable_capacity'] = workload_capacity(root, p, current, bound(root, c['freeze']) if c.get('freeze') else None)
        values[-1]['feasibility'] = {'full_selection_required_gpu_hours': required_hours,
            'remaining_capped_gpu_hours': available_window_hours,
            'full_selection_fits_caps': required_hours <= min(p['budget']['gpu_hours'], available_window_hours),
            'unavailable_task_rows': sum(r.get('unit_id') is None for r in inventory['rows']),
            'complete_holdout_fits_original_estimate': p['holdout']['complete_feasible_at_plan']}
    report = {'schema': 'benchmark.progress.v1', 'at': utc(current), 'checkpoints': values,
              'active_id': (active_checkpoint(state) or {}).get('id'),
              'final_artifact_freeze': state.get('final_artifact_freeze'),
              'lifecycle_is_score': False, 'original_history_unchanged': True}
    save(root / REPORT, report)
    from benchmark_trends import publish_trends
    publish_trends(root, state)
    return report


def research_barrier(root, current=None):
    cfg = config(root)
    if not cfg.get('enabled'):
        return None
    c = active_checkpoint(state_read(root))
    if state_read(root).get('operator_stopped'):
        return 'explicit_benchmark_operator_stop'
    if c:
        return 'benchmark:' + c['id'] + ':' + c['status']
    current = time.time() if current is None else current
    if stamp(read(root / 'run.json')['deadline']) - current <= cfg['final_reserve_seconds']:
        return 'final_freeze_time_reserved'
    return None


def operator_stopped(root):
    cfg = read(root / 'control/supervisor.json', {})
    return cfg.get('mode') != 'autonomous' or bool(cfg.get('pause_current')) or bool(config(root).get('operator_stop'))


# Explicit internal causes only. Unknown/external/scientific blockers stay closed.
INTEGRATION_CAUSES = {'scored-deployment-bindings-incomplete', 'integration-incomplete'}


def integration_progress(root, c):
    """Verify current dependency documents and their declared artifact files.

    Historical citations inside those documents are not current deployment inputs.
    Fingerprint artifact content, not review IDs, paths or report timestamps.
    """
    evidence = c.get('dependency_evidence', [])
    if not evidence:
        raise ValueError('NO_INTEGRATION_EVIDENCE')
    artifacts = set()
    def inspect(value):
        if isinstance(value, dict):
            if 'files' in value:
                for item in value['files']:
                    if not isinstance(item, dict) or not item.get('role'):
                        continue
                    path = public_path(root, item['path'])
                    if sha(path) != item['sha256']:
                        raise ValueError('INTEGRATION_ARTIFACT_CHANGED')
                    artifacts.add((item['role'], item['sha256']))
            for key, child in value.items():
                if key != 'files':
                    inspect(child)
        elif isinstance(value, list):
            for child in value:
                inspect(child)
    for item in evidence:
        inspect(bound(root, item))
    if not any(role == 'source' for role, _ in artifacts):
        raise ValueError('BOUND_SOURCE_ARTIFACT_REQUIRED')
    return {'fingerprint': digest(sorted(artifacts)), 'artifact_hashes': sorted({value for _, value in artifacts})}


def integration_continuation(root, state, c, current):
    """Queue at most one unreserved engineering turn per new artifact identity."""
    if (c['status'] != 'blocked' or c.get('active_claim') or c.get('freeze')
            or c.get('reserved_gpu_hours') or c.get('reservation') or c.get('decision')
            or c.get('blocker') not in INTEGRATION_CAUSES or not c.get('claims')):
        return
    history = c.get('integration_continuations', [])
    limit = config(root).get('max_integration_continuations', 4)
    if not isinstance(limit, int) or len(history) >= max(0, min(12, limit)):
        return
    owner = c['claims'][-1]
    if owner.get('phase') != 'integration' or not ID.fullmatch(owner.get('review_id', '')):
        return
    completion_path = 'control/reviews/' + owner['review_id'] + '/completion.json'
    try:
        completion_ref = ref(root, completion_path)
        done = bound(root, completion_ref); result = done.get('result', {})
        run = read(root / 'run.json')
        sid = read(root / 'control/phase-sessions.json', {}).get(run.get('stage_id'), {}).get('session_id')
        if (done.get('review_id') != owner['review_id'] or done.get('status') != 'completed'
                or done.get('returncode') != 0 or done.get('failure') or done.get('failure_kind')
                or done.get('provider_error') or done.get('benchmark_checkpoint_id') != c['id']
                or done.get('benchmark_phase') != 'integration' or not sid or done.get('session_id') != sid
                or result.get('work_remaining') is not True or result.get('needs_user') is not False
                or result.get('next_task_kind') not in {'development', 'repair'}):
            return
        p = plan(root, c)
        due = max(stamp(done['next_review_at']), stamp(done['ended_at']) + max(5, int(result['next_review_minutes'])) * 60)
        cutoff = min(stamp(p['deadline']), stamp(run['deadline'])) - p['final_reserve_seconds']
        if current < due or current >= cutoff:
            return
        # Every current dependency must be reported by this successful owner.
        if not all(item['path'] in result.get('evidence_paths', []) for item in c.get('dependency_evidence', [])):
            return
        progress = integration_progress(root, c); fingerprint = progress['fingerprint']
        consumed = {value for entry in history for value in entry.get('artifact_hashes', [])}
        if (any(x['evidence_fingerprint'] == fingerprint for x in history)
                or not set(progress['artifact_hashes']) - consumed):
            return
    except (OSError, ValueError, KeyError, TypeError):
        return  # Missing/mutated bindings never count as progress.
    entry = {'evidence_fingerprint': fingerprint, 'artifact_hashes': progress['artifact_hashes'], 'completion': completion_ref,
             'dependency_evidence': c['dependency_evidence'], 'review_id': owner['review_id'],
             'session_id': sid, 'not_before': utc(due), 'queued_at': utc(current),
             'unresolved_blocker': c['blocker']}
    c.setdefault('integration_continuations', []).append(entry)
    c.update(status='queued', revision=c['revision'] + 1, continuation_pending=entry)
    save(root / STATE, state)
    publish(root, state, current)


def continuation_valid(root, c, current):
    entry = c.get('continuation_pending')
    if not entry:
        return True
    try:
        bound(root, entry['completion'])
        p = plan(root, c); run = read(root / 'run.json')
        sid = read(root / 'control/phase-sessions.json', {}).get(run.get('stage_id'), {}).get('session_id')
        return (sid == entry['session_id'] and current >= stamp(entry['not_before'])
                and current < min(stamp(p['deadline']), stamp(run['deadline'])) - p['final_reserve_seconds']
                and c.get('dependency_evidence') == entry['dependency_evidence']
                and integration_progress(root, c)['fingerprint'] == entry['evidence_fingerprint'])
    except (OSError, ValueError, KeyError, TypeError):
        return False


def dispatch(root):
    cfg = config(root)
    if not cfg.get('enabled') or operator_stopped(root):
        return None
    active = read(root / 'control/active-review.json', {})
    if active.get('status') in {'starting', 'running'}:
        return {'blocked': True, 'status': 'in_flight_turn'}
    with locked(root):
        state = state_read(root)
        c = active_checkpoint(state)
        if state.get('operator_stopped') or read(root / 'control/codex-capacity.json', {}).get('active'):
            return {'blocked': True, 'status': 'operator_or_capacity_stop'}
        if c:
            integration_continuation(root, state, c, time.time())
    if not c:
        return {'blocked': True, 'status': 'final_freeze_time_reserved'} if research_barrier(root) else None
    p = plan(root, c)
    if c['status'] == 'queued' and not continuation_valid(root, c, time.time()):
        return {'blocked': True, 'status': 'continuation_binding_or_time_changed', 'checkpoint_id': c['id']}
    if c['status'] not in {'queued', 'frozen', 'decision_ready', 'finalization_ready'} or c.get('active_claim'):
        return {'blocked': True, 'status': c['status'], 'checkpoint_id': c['id']}
    phase = {'queued': 'integration', 'frozen': 'evaluation', 'decision_ready': 'decision', 'finalization_ready': 'finalization'}[c['status']]
    return {'checkpoint_id': c['id'], 'revision': c['revision'], 'phase': phase,
            'task_kind': 'science' if phase == 'decision' else 'development',
            'research_effort': 'xhigh' if phase == 'decision' else None,
            'wall_seconds': min(p['budget']['owner_turn_seconds'], max(1, int(stamp(p['deadline']) - time.time() - (p['final_reserve_seconds'] if c.get('continuation_pending') and phase == 'integration' else 0)))),
            'reason': 'Integrated benchmark checkpoint ' + c['id'] + ': ' + phase}


def claim(root, work, review_id):
    with locked(root):
        cstate = state_read(root); c = active_checkpoint(cstate)
        if operator_stopped(root) or not c or c['id'] != work['checkpoint_id'] or c['revision'] != work['revision'] or c.get('active_claim'):
            raise ValueError('STALE_OR_STOPPED_BENCHMARK_CLAIM')
        if (cstate.get('operator_stopped') or read(root / 'control/codex-capacity.json', {}).get('active')
                or read(root / 'control/active-review.json', {}).get('status') in {'starting', 'running'}
                or (work['phase'] == 'integration' and not continuation_valid(root, c, time.time()))):
            raise ValueError('CONTINUATION_BINDING_OR_STOP_CHANGED')
        key = digest(work)
        if any(v['key'] == key for v in c['claims']):
            raise ValueError('UNCHANGED_BENCHMARK_WORK_ALREADY_CLAIMED')
        entry = {'key': key, 'phase': work['phase'], 'review_id': review_id, 'at': utc()}
        if work['phase'] == 'integration':
            c.pop('continuation_pending', None)
        c['claims'].append(entry); c['active_claim'] = entry
        save(root / STATE, cstate); publish(root, cstate)


def finish(root, work, completion, directory):
    """A general LLM completed JSON is never an evaluation result."""
    with locked(root):
        state = state_read(root)
        c = next(c for c in state['checkpoints'] if c['id'] == work['checkpoint_id'])
        if not c.get('active_claim'):
            return c  # Explicit CLI transition already persisted, repeat safe.
        if c['active_claim']['review_id'] != completion.get('review_id'):
            raise ValueError('STALE_BENCHMARK_COMPLETION')
        c.update(status='blocked', blocker='OWNER_RETURNED_WITHOUT_BOUND_TRANSITION', active_claim=None)
        save(root / STATE, state); publish(root, state)
        return c


def update(root, checkpoint_id, action, value, current=None):
    """Explicit source-bound transitions used by the original serialized owner."""
    root = Path(root); current = time.time() if current is None else current
    with locked(root):
        state = state_read(root); c = next(c for c in state['checkpoints'] if c['id'] == checkpoint_id)
        p = plan(root, c); cfg = config(root)
        transition = digest({'action': action, 'input': value})
        if transition in c.get('transitions', []):
            return c
        if c['status'] in TERMINAL:
            raise ValueError('CLOSED_CHECKPOINT_NOT_REOPENED')
        if action != 'stop' and operator_stopped(root):
            raise ValueError('OPERATOR_STOP_PRESERVED')
        if action == 'freeze':
            if c['status'] not in {'queued', 'blocked'}:
                raise ValueError('FREEZE_ALREADY_BOUND')
            from navigation_benchmark import validate_freeze
            frozen = validate_freeze(root, p, value)
            target = folder(root, c) / 'freeze.json'; save(target, frozen, immutable=True)
            c.update(status='frozen', freeze=ref(root, str(target.relative_to(root))), blocker=None)
        elif action == 'start':
            recovery = value.get('preparation_recovery')
            if recovery:
                proof = bound(root, recovery)
                if (c['status'] != 'blocked' or c.get('blocker') != 'MATERIALIZATION_FAILED_RESERVATION_RETAINED'
                        or c.get('materialization') or c.get('preparation_recovery')
                        or proof.get('checkpoint_id') != c['id'] or proof.get('freeze') != c['freeze']
                        or proof.get('request_sha256') != digest({k:v for k,v in value.items() if k != 'preparation_recovery'})
                        or proof.get('cause') != 'MATERIALIZER_LAZY_IMPORT_PATH_LIFETIME'
                        or value.get('reservation') != c.get('reservation')
                        or any(j.get('checkpoint_id') == c['id'] for j in read(root / 'control/jobs.json', {}).get('jobs', []))):
                    raise ValueError('PREPARATION_RECOVERY_BINDING_OR_PRIOR_EXECUTION')
                base = root / 'private/benchmark-checkpoints' / c['id']
                if (base / 'materialization.private.json').exists():
                    raise ValueError('PREPARATION_ALREADY_MATERIALIZED')
                archive = base / 'failed-preparation-001'
                if archive.exists():
                    raise ValueError('PREPARATION_RECOVERY_ALREADY_ATTEMPTED')
            elif c['status'] != 'frozen':
                raise ValueError('FROZEN_CHECKPOINT_REQUIRED')
            frozen = bound(root, c['freeze'])
            from navigation_benchmark import validate_freeze, materialize
            validate_freeze(root, p, frozen)
            resource = resource_snapshot(root, cfg, current, excluding=c['id'])
            requested = value['reservation']
            if any(not isinstance(requested.get(k), (int, float)) or isinstance(requested[k], bool) or not math.isfinite(requested[k]) or requested[k] <= 0 for k in ('gpu_hours', 'gpus', 'wall_seconds')):
                raise ValueError('FINITE_POSITIVE_RESERVATION_REQUIRED')
            if (requested['gpu_hours'] > min(p['budget']['gpu_hours'], resource['available_gpu_hours'])
                    or requested['gpus'] > min(p['budget']['gpus'], resource['available_gpus'])
                    or requested['wall_seconds'] > min(p['budget']['wall_seconds'], resource['remaining_seconds'] - p['final_reserve_seconds'])):
                raise ValueError('DEADLINE_OR_RESOURCE_RESERVE')
            from navigation_benchmark import execution_rows
            executable = execution_rows(root, p, frozen, value)
            required_hours = sum(r['wall_seconds'] + p['budget'].get('lifecycle_seconds_per_trial', 170) for r in executable) / 3600 * (1 + p['budget'].get('capacity_margin_fraction', 0.30))
            if requested['gpu_hours'] < required_hours or requested['wall_seconds'] * requested['gpus'] / 3600 < required_hours:
                raise ValueError('EXECUTABLE_COVERAGE_EXCEEDS_RESERVED_CAPS')
            if int(requested['gpus']) != requested['gpus']:
                raise ValueError('INTEGER_GPU_RESERVATION_REQUIRED')
            lanes = [0] * int(requested['gpus'])
            for duration in sorted((r['wall_seconds'] + p['budget'].get('lifecycle_seconds_per_trial', 170) for r in executable), reverse=True):
                lanes[lanes.index(min(lanes))] += duration
            if max(lanes, default=0) * (1 + p['budget'].get('capacity_margin_fraction', 0.30)) > requested['wall_seconds']:
                raise ValueError('PACKED_EXECUTABLE_COVERAGE_EXCEEDS_RESERVED_WALL')
            if value.get('deadline') != p['deadline'] or read(root / 'run.json')['deadline'] != p['deadline']:
                raise ValueError('ORIGINAL_DEADLINE_CHANGED')
            # Persist intent before materializing/submission. No job is launched here.
            if recovery:
                if current + max(lanes, default=0) * (1 + p['budget'].get('capacity_margin_fraction', 0.30)) > stamp(c['evaluation_deadline']):
                    raise ValueError('RECOVERY_CANNOT_EXTEND_RESERVED_DEADLINE')
                archive.mkdir(mode=0o700)
                for partial in sorted(base.glob('batch-*')):
                    partial.rename(archive / partial.name)
                save(archive / 'failure.private.json', {'cause':proof['cause'], 'state':dict(c), 'recovery':recovery}, immutable=True)
                c['preparation_recovery'] = recovery
                c['status'] = 'preparing'
            else:
                c.update(reserved_gpu_hours=requested['gpu_hours'], evaluation_deadline=utc(current + requested['wall_seconds']),
                         status='preparing', reservation=requested)
                if value.get('execution_scope'):
                    c['execution_scope'] = value['execution_scope']
                    c['scheduled_trials'] = len(executable)
            save(root / STATE, state)
            # The bound materializer has lazy sibling imports during materialize,
            # after its loader returns. Keep only that verified directory scoped
            # for the whole call; restore the original interpreter search path.
            import sys
            prior_path = list(sys.path)
            sys.path.insert(0, str(public_path(root, p['adapter']['materializer']['path']).parent))
            try:
                prepared = materialize(root, p, frozen, value, folder(root, c))
            except Exception:
                c.update(status='blocked', blocker='MATERIALIZATION_FAILED_RESERVATION_RETAINED', active_claim=None)
                save(root / STATE, state); publish(root, state)
                raise
            finally:
                sys.path[:] = prior_path
            c.update(status='running', materialization=prepared, blocker=None)
        elif action == 'decide':
            decision = value['decision']
            if decision not in {'keep', 'revert', 'no_gain', 'inconclusive'}:
                raise ValueError('EXPLICIT_BENCHMARK_DECISION_REQUIRED')
            collection = bound(root, c['collection']) if c.get('collection') else {}
            if decision != 'inconclusive' and (c['status'] != 'decision_ready' or not collection.get('full_comparable')):
                raise ValueError('COMPLETE_COMPARABLE_EVENT_GATE')
            if decision == 'keep' and not collection.get('nonregression_and_gain'):
                raise ValueError('PREREGISTERED_KEEP_RULE_FAILED')
            if decision == 'no_gain' and collection.get('nonregression_and_gain'):
                raise ValueError('NO_GAIN_CONTRADICTS_MEASURED_RULE')
            evidence = value.get('evidence', [])
            if not evidence or not value.get('reason') or not value.get('next_action'):
                raise ValueError('DECISION_EVIDENCE_AND_NEXT_ACTION_REQUIRED')
            for r in evidence:
                bound(root, r)
            result = {'schema': 'benchmark.decision.v1', 'checkpoint_id': c['id'], 'at': utc(current),
                      'decision': decision, 'reason': value['reason'], 'next_action': value['next_action'],
                      'evidence': evidence, 'collection': c.get('collection'), 'freeze': c.get('freeze'),
                      'full_comparable': collection.get('full_comparable', False), 'promotion': False,
                      'holdout_sealed': True}
            target = folder(root, c) / 'decision.json'; save(target, result, immutable=True)
            c.update(status='incomplete' if decision == 'inconclusive' else 'decided', decision=ref(root, str(target.relative_to(root))))
        elif action == 'block':
            if not ID.fullmatch(value.get('cause', '')) or not value.get('evidence'):
                raise ValueError('BLOCK_CAUSE_AND_EVIDENCE_REQUIRED')
            for r in value['evidence']:
                bound(root, r)
            c.update(status='blocked', blocker=value['cause'], dependency_evidence=value['evidence'])
        elif action == 'resume':
            if c['status'] != 'blocked' or c.get('reserved_gpu_hours'):
                raise ValueError('NO_BLIND_PAID_RETRY')
            evidence = value.get('evidence', [])
            if not evidence or evidence == c.get('dependency_evidence'):
                raise ValueError('NEW_CAUSE_SPECIFIC_EVIDENCE_REQUIRED')
            for r in evidence:
                bound(root, r)
            c.update(status='frozen' if c.get('freeze') else 'queued', dependency_evidence=evidence, blocker=None)
        elif action == 'stop':
            c.update(status='stopped', blocker='EXPLICIT_OPERATOR_STOP')
            state['operator_stopped'] = True
        else:
            raise ValueError('UNKNOWN_TRANSITION')
        c.update(revision=c['revision'] + 1, active_claim=None, updated_at=utc(current))
        c.setdefault('transitions', []).append(transition)
        save(root / STATE, state); publish(root, state, current)
        return c


def prompt(root, work):
    c = next(c for c in state_read(root)['checkpoints'] if c['id'] == work['checkpoint_id'])
    p = plan(root, c)
    return f'''Complete the user-authorized outer integrated benchmark checkpoint {c['id']} ({work['phase']}).
Read {c['plan']['path']} and control/benchmark-checkpoint-contract.md. Original stage SID/CODEX_HOME/provider and inner models remain unchanged.
This obligation has priority over starting another cheap DEV research cycle. Preserve the completed/in-flight research candidate and all frozen trials. DEV actual-use/improved/closed is not full selection.
Integrate one common candidate, accounting for ALL local outcomes including failed/dormant/rejected candidates; do not select by favorable benchmark rows. Freeze exact deployed source/dependencies/prompt/model/task/evaluator/observation/condition identities. Missing integration or unavailable suites stay explicit.
The complete selection denominator is {p['selection_planned']} across both models; contemporaneous control adds the same inventory. No cross-model/scope/condition merge, historical denominator rewrite, or paid retry without new cause-specific evidence. Inspect the bound adapter; materialization calls the existing native worker entrypoint. Existing serialized supervisor owns actual authorized md-ak dispatch only. Register jobs and honor ALL prior reservations before submission.
Use python control/benchmark_cycle.py --root . --checkpoint {c['id']} --action freeze|start|decide|block --input <public transition JSON>. Native input locators may appear only in the private native request, never the public receipt. start reserves within the original envelope and prepares worker commands but does not submit jobs. The native receipt/event chain drives deterministic collection; do not fabricate scores or register a lifecycle claim as success. Keep/revert/no_gain require complete comparable evidence; if time/integration/coverage cannot fit, persist inconclusive with exact missing work and feasible remaining plan.
Deadline {p['deadline']}; retain {p['final_reserve_seconds']} seconds for final freeze/feasible sealed evaluation/audit. Full original holdout may no longer fit: report incomplete honestly, never reveal it or use it repeatedly for tuning. Use the preserved final stage obligation to freeze the actual final artifact and disposition feasible work. Read control/HANDOFF.md/current operations policy and applicable steering.
Write progress/HANDOFF under checkpoint-write.lock with atomic replacement. Return review-schema-v2 JSON. Keep recoverable unreserved integration blocked with cause integration-incomplete (or scored-deployment-bindings-incomplete), current dependency evidence containing declared artifact files, and work_remaining=true/needs_user=false/next_task_kind=development. A successful same-primary completion with new verified artifact content can queue one bounded integration continuation (default maximum4); the blocker remains unresolved until freeze. External/user dependencies and scientific decisions never use this continuation. Merely returning completed without bound progress remains blocked.
'''


def freeze_final_artifact(root, value):
    """Explicit artifact-only obligation; never selection, promotion or dispatch."""
    root = Path(root).resolve()
    with locked(root):
        state = state_read(root)
        key = digest(value)
        previous = state.get('final_artifact_freeze')
        if previous:
            receipt = bound(root, previous)
            if receipt['transition_digest'] != key:
                raise ValueError('FINAL_ARTIFACT_ALREADY_FROZEN')
            return receipt
        if operator_stopped(root):
            raise ValueError('OPERATOR_STOP_PRESERVED')
        cfg = config(root); run = read(root / 'run.json')
        if time.time() >= stamp(run['deadline']):
            raise ValueError('EXPERIMENT_DEADLINE_PASSED')
        auth = bound(root, value['authorization'])
        active = read(root / 'control/active-review.json', {})
        if (auth.get('id') != value.get('authorization_task_id')
                or active.get('review_id') != value.get('review_id')
                or active.get('status') != 'running'
                or value.get('promotion') is not False):
            raise ValueError('ACTIVE_AUTHORIZED_ARTIFACT_OWNER_REQUIRED')
        manifest = bound(root, value['preparation'])
        parent = next(c for c in state['checkpoints'] if c['id'] == manifest['basis_checkpoint'])
        frozen = bound(root, parent['freeze'])
        decision = bound(root, parent['decision'])
        if (parent['status'] not in TERMINAL or decision['decision'] != 'inconclusive'
                or manifest['artifacts'] != frozen['artifacts']
                or manifest['deadline'] != run['deadline']
                or manifest['final_reserve_seconds'] != cfg['final_reserve_seconds']):
            raise ValueError('FINAL_ARTIFACT_PARENT_OR_LIMIT_CHANGED')
        for row in manifest['verified_files']:
            path = public_path(root, row['path'])
            if sha(path) != row['sha256'] or path.stat().st_size != row['bytes']:
                raise ValueError('FINAL_ARTIFACT_FILE_CHANGED')
        due = next(s['due_at'] for s in cfg['stage_checkpoints'] if s['id'] == 'final-artifact-freeze')
        if manifest['final_artifact_due_at'] != due:
            raise ValueError('FINAL_ARTIFACT_DUE_CHANGED')
        receipt = {'schema': 'benchmark.final-artifact-freeze.v1', 'at': utc(),
            'transition_digest': key, 'review_id': value['review_id'],
            'status': 'FROZEN', 'obligation': 'stage:final-artifact-freeze',
            'due_at': due, 'deadline': run['deadline'], 'final_reserve_seconds': cfg['final_reserve_seconds'],
            'preparation': value['preparation'], 'authorization': value['authorization'],
            'parent_checkpoint': parent['id'], 'parent_freeze': parent['freeze'], 'parent_decision': parent['decision'],
            'artifacts': manifest['artifacts'], 'verified_files': manifest['verified_files'],
            'retention': 'Retain deployed control and experimental candidate separately; no new selection or default promotion.',
            'promotion': False, 'full_comparison_complete': False, 'holdout_sealed': True,
            'denominator': manifest['denominator'], 'reserved_gpu_hours_added': 0,
            'next_owner': value['next_owner'], 'remaining_work': value['remaining_work'],
            'loaded_code_sha256': sha(Path(__file__))}
        target = root / 'control/final-artifact/freeze.json'
        save(target, receipt, immutable=True)
        state['final_artifact_freeze'] = ref(root, str(target.relative_to(root)))
        state['consumed_triggers'] = sorted(set(state['consumed_triggers'] + ['stage:final-artifact-freeze']))
        save(root / STATE, state)
        publish(root, state)
        save(root / 'reports/final-artifact.json', {'schema':'benchmark.final-artifact-projection.v1',
            'status':'FROZEN', 'receipt':state['final_artifact_freeze'], 'promotion':False,
            'full_comparison_complete':False, 'next_owner':value['next_owner'], 'remaining_work':value['remaining_work']})
        return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', type=Path, default=Path(__file__).resolve().parents[1])
    parser.add_argument('--checkpoint'); parser.add_argument('--action', choices=['project', 'freeze', 'start', 'decide', 'block', 'resume', 'stop', 'budget-amend', 'final-freeze'], default='project')
    parser.add_argument('--input', type=Path)
    args = parser.parse_args(); root = args.root.resolve()
    value = freeze_final_artifact(root, read(args.input, {})) if args.action == 'final-freeze' else project(root) if args.action == 'project' else amend_budget(root, args.checkpoint) if args.action == 'budget-amend' else update(root, args.checkpoint, args.action, read(args.input, {}) if args.input else {})
    print(json.dumps(value, ensure_ascii=False))


if __name__ == '__main__':
    main()
