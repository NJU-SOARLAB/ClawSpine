"""Mechanical wake conditions for native handoffs; no task-content classifier."""
import math


EXCLUDED = {'controller', 'conversation', 'integrity', 'controller_recovery'}
CONTROL = {'controller', 'conversation', 'controller_recovery'}
ACTIVE = {'ready', 'running'}
PROGRESS_KINDS = {'proposal', 'development', 'repair', 'deployment', 'evaluate', 'smoke', 'research'}
WAIT_ERROR = ('Autonomous wait needs an unfinished worker task, --seconds, or '
              '--wait-for external|operator --scope SCOPE --needed-action ACTION. '
              'Use continue to perform the next research/engineering step; failed candidates are evidence, not a wake condition.')


def live_tasks(store):
    return [t['id'] for t in store.tasks() if t['kind'] not in EXCLUDED and t['state'] in ACTIVE]


def external_dependency(value):
    if not isinstance(value, dict) or value.get('kind') not in {'external', 'operator'}:
        return False
    return all(isinstance(value.get(k), str) and bool(value[k].strip()) for k in ('scope', 'needed_action'))


def finite_wake(value):
    return not isinstance(value, bool) and isinstance(value, (int, float)) and math.isfinite(value)


def validate_wait(store, handoff, *, required=True):
    """Validate before persistence; infer live work only when no IDs were supplied."""
    value = dict(handoff)
    ids = value.get('task_ids', [])
    for tid in ids:
        task = store.task(tid)
        if not task or task['kind'] in CONTROL or task['state'] not in ACTIVE:
            raise ValueError('Wait task must be an unfinished non-controller worker: ' + str(tid))
    if 'external_dependency' in value and not external_dependency(value['external_dependency']):
        raise ValueError('External wait requires kind external|operator, scope and needed_action')
    if 'wake_at' in value and not finite_wake(value['wake_at']):
        raise ValueError('Wait wake time must be finite')
    if not ids and not external_dependency(value.get('external_dependency')) and 'wake_at' not in value:
        value['task_ids'] = live_tasks(store)
    if required and not (value['task_ids'] or finite_wake(value.get('wake_at')) or external_dependency(value.get('external_dependency'))):
        raise ValueError(WAIT_ERROR)
    return value


def wake_condition(store, handoff):
    """A formerly live watched task may finish between tool return and handoff."""
    if external_dependency((handoff or {}).get('external_dependency')):return 'external'
    if finite_wake((handoff or {}).get('wake_at')):return 'timer'
    ids = (handoff or {}).get('task_ids', [])
    if ids:
        tasks = [store.task(tid) for tid in ids]
        if any(t and t['kind'] not in CONTROL and t['state'] in ACTIVE for t in tasks):return 'tasks'
        if any(t and t['kind'] not in CONTROL for t in tasks):return 'settled'
    return None


def progress_since(store, after):
    """Durable experiment work only; health incidents and diagnostics are not progress."""
    for row in store.db.execute('SELECT type,task_id FROM events WHERE id>?', (after,)):
        if row['type'] == 'candidate_created':return True
        if row['type'] not in {'task_created', 'task_finished'}:continue
        task = store.task(row['task_id'])
        if task and task['kind'] in PROGRESS_KINDS:return True
    return False
