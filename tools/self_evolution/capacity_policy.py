"""Soft, evidence-backed execution plans; the user GPU ceiling stays separate.

The site TOML supplies a starting point, not certified hardware capacity. Plans
affect future work only. Reviews do not automatically raise capacity or retry a
failed scored episode, and performance facts never include selection scores.
"""
import hashlib
import json
import math
from pathlib import Path
import time
try:
    import tomllib
except ImportError:
    import tomli as tomllib

from .resource_policy import config_path, snapshot as resource_snapshot

KEY = 'execution_capacity:'
COVERAGE_POLICY = 'capacity-window-v1'


def _positive(value, name):
    if type(value) is not int or value < 1:
        raise ValueError(name + ' must be a positive integer')
    return value


def measurement_window(values):
    """Work worth dispatching in one wave of the chosen execution plan.

    The owner accounts for pool availability and module footprint when choosing
    this plan. This is a scheduling target, never a hardware measurement.
    """
    return min(_positive(values[key], key) for key in
               ('active_episodes', 'batch_size', 'provider_limit'))


def reference(root, config):
    path = config_path(root, config)
    doc = tomllib.loads(path.read_text()) if path else {}
    raw = doc.get('evolution', {}).get('scheduling')
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError('evolution.scheduling must be a table')
    values = {key: _positive(raw[key], key) for key in
              ('gpus_per_job', 'episodes_per_gpu', 'batch_size', 'provider_limit')}
    values['active_episodes'] = values['gpus_per_job'] * values['episodes_per_gpu']
    fallbacks = raw.get('fallback_gpus_per_job', [])
    if (not isinstance(fallbacks, list) or any(type(n) is not int or n < 1 or n >= values['gpus_per_job'] for n in fallbacks)
            or fallbacks != sorted(set(fallbacks), reverse=True)):
        raise ValueError('fallback_gpus_per_job must be distinct descending positive GPU counts below the reference')
    values['fallback_gpus_per_job'] = fallbacks
    values['review_after_jobs'] = _positive(raw.get('review_after_jobs', 2), 'review_after_jobs')
    # Hash only this policy: editing an unrelated site setting is not a new
    # instruction to discard an observed heavy-module capacity plan.
    revision = hashlib.sha256(json.dumps(values, sort_keys=True).encode()).hexdigest()
    return {**values, 'revision': revision, 'source': str(path),
            'field': 'evolution.scheduling', 'kind': 'user_starting_point'}


def plan(store, config, candidate_id):
    target = reference(store.root, config)
    if target is None:
        return None
    previous = store.meta(KEY + candidate_id)
    current = previous if previous and previous.get('reference_revision') == target['revision'] else None
    effective = {key: (current or target)[key] for key in
                 ('gpus_per_job', 'active_episodes', 'batch_size', 'provider_limit')}
    completed = store.db.execute("SELECT COUNT(*) FROM tasks WHERE kind='evaluate' "
        "AND candidate_id=? AND attempts>0 AND state NOT IN ('ready','running') AND updated_at>?",
        (candidate_id, (current or {}).get('at', 0))).fetchone()[0]
    review_after = (current or target)['review_after_jobs']
    return {'reference': target, 'effective': effective, 'decision': current,
            'dev_measurement_window': measurement_window(effective),
            'coverage_policy': COVERAGE_POLICY,
            'review_due': current is None or completed >= review_after,
            'completed_since_review': completed, 'review_after_jobs': review_after,
            'has_evidence_references': bool(current and current.get('evidence_tasks')),
            'note': 'Reference is a target, not certified residency. Keep the last plan while review is due; no automatic upshift.'}


def adjust(store, config, candidate_id, *, gpus_per_job, active_episodes=None,
           batch_size=None, provider_limit=None, reason, evidence_tasks=(),
           module_overhead='', resource_observation='', review_after_jobs=None):
    target = reference(store.root, config)
    if target is None:
        raise ValueError('Configure evolution.scheduling in the site TOML first')
    if not any(c['id'] == candidate_id for c in store.candidates()):
        raise ValueError('Unknown candidate')
    if not reason.strip() or not module_overhead.strip():
        raise ValueError('Give a reason and describe local module overhead, including unknowns')
    gpus_per_job = _positive(gpus_per_job, 'gpus_per_job')
    active_episodes = gpus_per_job * target['episodes_per_gpu'] if active_episodes is None else active_episodes
    batch_size = active_episodes if batch_size is None else batch_size
    provider_limit = min(active_episodes, target['provider_limit']) if provider_limit is None else provider_limit
    if gpus_per_job < target['gpus_per_job'] and not resource_observation.strip():
        raise ValueError('Reducing the reference GPU count needs a fresh resource observation')
    values = {key: _positive(value, key) for key, value in dict(
        gpus_per_job=gpus_per_job, active_episodes=active_episodes,
        batch_size=batch_size, provider_limit=provider_limit).items()}
    ceiling = resource_snapshot(store.root, config)
    if ceiling['status'] == 'invalid' or values['gpus_per_job'] > ceiling['max_gpus']:
        raise ValueError('Execution plan exceeds the readable user GPU ceiling')
    refs = []
    for task_id in dict.fromkeys(evidence_tasks):
        task = store.task(task_id)
        if not task or task['kind'] not in {'evaluate', 'smoke', 'preflight'}:
            raise ValueError('Evidence must reference a recorded execution task')
        refs.append(task_id)
    # A reason may explicitly be a provisional estimate. Do not convert that
    # into a fabricated measurement or demand proof before doing an experiment.
    decision = {**values, 'candidate_id': candidate_id,
                'reference_revision': target['revision'], 'at': time.time(),
                'reason': reason.strip(), 'evidence_tasks': refs,
                'module_overhead': module_overhead.strip(),
                'resource_observation': resource_observation.strip(),
                'review_after_jobs': _positive(target['review_after_jobs'] if review_after_jobs is None else review_after_jobs, 'review_after_jobs')}
    with store.transaction():
        store.set_meta(KEY + candidate_id, decision)
        store.event('execution_capacity_decision', candidate_id=candidate_id, **{
            key: value for key, value in decision.items() if key != 'candidate_id'})
    return plan(store, config, candidate_id)


def apply(spec, chosen, batch_size):
    """Remove the old hidden per-card cap when applying an explicit plan."""
    if spec.get('kind') != 'mdak' or not spec.get('batch', {}).get('infra', {}).get('enabled'):
        raise ValueError('Execution capacity requires the native md_ai_kit bridge')
    spec['gpus'] = chosen['gpus_per_job']
    spec.setdefault('job', {})['num_gpus'] = chosen['gpus_per_job']
    infra = spec['batch']['infra']
    infra.update(max_active_episodes=chosen['active_episodes'],
                 episodes_per_gpu=math.ceil(chosen['active_episodes'] / chosen['gpus_per_job']),
                 provider_limit=chosen['provider_limit'])
    return {'gpus_per_job': chosen['gpus_per_job'], 'batch_size': batch_size,
            'infra': dict(infra)}


def projection(store, config):
    target = reference(store.root, config)
    if target is None:
        return {'enabled': False}
    rows = []
    # DEV and smoke can guide the owner. The final selection boundary remains
    # intact; neither scores nor trace/usage details are included here.
    identifiers = store.db.execute("SELECT id FROM tasks WHERE kind IN ('evaluate','smoke') "
        "AND attempts>0 AND COALESCE(json_extract(spec,'$.split'),'')!='selection' "
        "ORDER BY updated_at DESC LIMIT 8").fetchall()
    for row in identifiers:
        task = store.task(row['id'])
        result = task.get('result') or {}
        infra = result.get('infra') or {}
        if task['attempts'] == 0:
            continue
        attempt = store.db.execute('SELECT started_at,ended_at FROM attempts WHERE task_id=? ORDER BY number DESC LIMIT 1', (task['id'],)).fetchone()
        seconds = (attempt['ended_at'] - attempt['started_at']) if attempt and attempt['ended_at'] else None
        valid = sum(bool(r.get('valid')) for r in result.get('evaluations', []))
        rows.append({'task_id': task['id'], 'kind': task['kind'], 'candidate_id': task['candidate_id'],
                     'state': task['state'], 'scheduling_plan': task['spec'].get('scheduling_plan'),
                     'planned_units': len(task['spec'].get('units', [])), 'valid_units': valid,
                     'attempt_wall_seconds': seconds,
                     'valid_units_per_minute': valid * 60 / seconds if seconds else None,
                     'failure': task.get('failure'), 'peak_active_episodes': infra.get('peak_active_episodes'),
                     'devices': infra.get('allocated_devices', []), 'provider': infra.get('providers', {}),
                     'gpu_memory_peak_mib': None,
                     'memory_note': 'Not collected by this frozen worker; measure module/device footprint before assuming capacity.'})
        if len(rows) == 8:
            break
    return {'enabled': True, 'reference': target,
            'candidates': {c['id']: {k:v for k,v in plan(store, config, c['id']).items() if k != 'reference'} for c in store.candidates()
                           if c['status'] == 'active'},
            'recent_executions': rows,
            'review_policy': 'Start at the user GPU count and tasks-per-GPU ratio. Query actual ordinary-pool availability before falling back through the configured GPU counts. Review after the configured number of jobs and whenever modules/hardware change. Unknown memory is not zero. Change future admission only.'}
