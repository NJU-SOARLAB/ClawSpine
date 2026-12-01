"""Compact benchmark facts for the owner; no scheduling or scientific verdicts."""
from collections import defaultdict
import json
import time

CONTROL_KINDS = {'controller', 'conversation', 'controller_recovery', 'integrity'}
BLOCKED_STATES = {'failed', 'unavailable', 'cancelled', 'waiting_external'}
DETAIL_LIMIT = 8


def _task(task):
    return {key:task.get(key) for key in ('id', 'kind', 'state', 'candidate_id', 'updated_at')}


def _unresolved(tasks, by_id, historical):
    """Report current external waits and exact still-blocked dependency links.

    A failed candidate with no remaining dependent work is historical evidence,
    not a permanent campaign block. Explicit retirement/baseline replacement
    removes only terminal abandoned dependencies, never active task facts.
    """
    blocks = {}

    def add(task, dependent=None):
        row = blocks.setdefault(task['id'], {
            **_task(task), 'scope':task.get('scope'),
            'code':(task.get('failure') or {}).get('code'), 'blocked_task_ids':[]})
        if dependent and dependent not in row['blocked_task_ids']:row['blocked_task_ids'].append(dependent)

    for task in tasks:
        if task['state'] == 'waiting_external':add(task)
        pending = task['state'] in {'ready', 'running', 'waiting_external'}
        never_started = (task['state'] == 'unavailable' and task.get('attempts', 0) == 0 and
                         (task.get('failure') or {}).get('code') == 'DEPENDENCY_UNAVAILABLE' and
                         task.get('candidate_id') not in historical)
        if not (pending or never_started):continue
        for dependency in task.get('dependencies') or []:
            prior = by_id.get(dependency)
            if prior and prior['state'] in BLOCKED_STATES:add(prior, task['id'])
    ordered = sorted(blocks.values(), key=lambda row:(row.get('updated_at') or 0, row['id']), reverse=True)
    for row in ordered:
        row['blocked_task_count'] = len(row['blocked_task_ids'])
        row['blocked_task_ids_truncated'] = row['blocked_task_count'] > DETAIL_LIMIT
        row['blocked_task_ids'] = row['blocked_task_ids'][:DETAIL_LIMIT]
    return ordered


def summarize(store, config, now=None):
    """One row per configured scope, including scopes absent from recent tasks.

    Counts are recorded evaluation rows, including repeated attempts and invalid
    observations. They are not unique coverage or success rates. Timestamps are
    database receipt times. No elapsed-time threshold is interpreted here.
    """
    observed_at = time.time() if now is None else now
    # Select only necessary columns: prompts, results, scores and private metrics
    # are never loaded into this summary.
    tasks = []
    for raw in store.db.execute('SELECT id,kind,scope,candidate_id,state,attempts,dependencies,failure,updated_at FROM tasks'):
        row = dict(raw)
        row['dependencies'] = json.loads(row['dependencies'] or '[]')
        issue = json.loads(row['failure'] or '{}')
        row['failure'] = {'code':issue.get('code') if isinstance(issue, dict) else None}
        tasks.append(row)
    by_id = {task['id']:task for task in tasks}
    grouped = defaultdict(list)
    for task in tasks:
        if task['kind'] not in CONTROL_KINDS:grouped[task['scope']].append(task)
    measurements = defaultdict(list)
    for raw in store.db.execute('SELECT scope,model,COUNT(*) AS measurement_count,SUM(valid) AS valid_count,MAX(created_at) AS last_measurement_at,MAX(CASE WHEN valid THEN created_at END) AS last_valid_measurement_at FROM evaluations GROUP BY scope,model'):
        measurements[raw['scope']].append(dict(raw))
    retired = {row['id'] for row in store.db.execute("SELECT id FROM candidates WHERE status='retired'")}
    rows = []
    for scope, settings in config.get('search', {}).get('scopes', {}).items():
        own = sorted(grouped[scope], key=lambda task:(task.get('updated_at') or 0, task['id']), reverse=True)
        model = settings.get('model')
        observed = [row for row in measurements[scope] if model is None or row['model'] == model]
        timestamps = [row['last_measurement_at'] for row in observed if row['last_measurement_at'] is not None]
        valid_timestamps = [row['last_valid_measurement_at'] for row in observed if row['last_valid_measurement_at'] is not None]
        revision = settings.get('selection', {}).get('baseline_revision') or {}
        historical = set(retired)
        if revision.get('current_id') == settings.get('selection', {}).get('baseline_id'):
            historical.update(revision.get('superseded_ids') or [revision.get('original_id')])
        historical.discard(None)
        blocks = _unresolved(own, by_id, historical)
        active = {state:[_task(task) for task in own if task['state'] == state] for state in ('ready', 'running')}
        rows.append({'scope':scope, 'model':model,
            'last_measurement_at':max(timestamps) if timestamps else None,
            'last_valid_measurement_at':max(valid_timestamps) if valid_timestamps else None,
            'measurement_count':sum(row['measurement_count'] for row in observed),
            'valid_count':sum(row['valid_count'] or 0 for row in observed),
            'latest_task':_task(own[0]) if own else None,
            'active_work':{state:items[:DETAIL_LIMIT] for state, items in active.items()},
            'active_work_counts':{state:len(items) for state, items in active.items()},
            'active_work_truncated':{state:len(items)>DETAIL_LIMIT for state, items in active.items()},
            'has_active_work':any(active.values()),
            'unresolved_blocks':blocks[:DETAIL_LIMIT], 'unresolved_blocks_count':len(blocks),
            'unresolved_blocks_truncated':len(blocks)>DETAIL_LIMIT})
    return {'observed_at':observed_at,
            'measurement_count_basis':'recorded evaluation rows, including attempts and invalid observations',
            'unresolved_block_basis':'current external waits or failed prerequisites of active/unstarted dependent tasks; not a scope verdict',
            'scopes':rows}
