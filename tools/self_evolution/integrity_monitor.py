"""Opt-in active checks on the existing queue; idle ticks never call a model."""
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import re
import sqlite3
import time

from .store import dump, epoch, positive, utc
from .worker import _atomic_json

KEY = 'integrity_monitor'
PENDING = {'ready', 'running', 'waiting_external'}


def _argument(argv, name):
    try:return argv[argv.index(name) + 1]
    except (ValueError, IndexError):return None


def _activity(controller, profile):
    """Read only the explicitly bound current session, never probe usage."""
    owner = controller.store.meta('native_controller', {})
    sid = owner.get('current_session_id')
    if not sid or owner.get('execution', {}).get('profile') != profile:return {}, None
    history = next((s for s in reversed(owner.get('session_history', [])) if s.get('session_id') == sid), {})
    # Read a bounded native telemetry tail. Rate-limit repeats share the same
    # cumulative counters; zero-request context checkpoints are not responses.
    if re.fullmatch(r'[a-fA-F0-9-]{36}', sid) and history.get('started_at'):
        home = Path(controller.config.get(KEY, {}).get('codex_home', Path.home() / '.codex'))
        try:
            started = datetime.fromtimestamp(epoch(history['started_at']), timezone.utc)
            for shift in (-1, 0, 1):
                directory = home / 'sessions' / (started + timedelta(days=shift)).strftime('%Y/%m/%d')
                for path in directory.glob('*-' + sid + '.jsonl'):
                    with path.open('rb') as stream:
                        offset = max(0, path.stat().st_size - 2 * 1024 * 1024)
                        stream.seek(offset)
                        if offset:stream.readline()
                        lines = stream.read().splitlines()
                    latest = None
                    for line in lines:
                        try:row = json.loads(line)
                        except (ValueError, UnicodeError):continue
                        if not isinstance(row, dict) or not isinstance(row.get('payload'), dict):continue
                        info = (row.get('payload') or {}).get('info') or {}
                        if not isinstance(info, dict):continue
                        usage = info.get('last_token_usage') or {}
                        if not isinstance(usage, dict):continue
                        if row.get('type') != 'event_msg' or (row.get('payload') or {}).get('type') != 'token_count':continue
                        if not any(isinstance(usage.get(k), (int, float)) and usage[k] > 0 for k in ('input_tokens', 'output_tokens')):continue
                        try:epoch(row['timestamp'])
                        except (KeyError, ValueError, TypeError):continue
                        latest = (hashlib.sha256(dump([info.get('total_token_usage'), usage]).encode()).hexdigest(), row['timestamp'])
                    if latest:return {'session:' + sid: latest[0]}, latest[1]
        except (OSError, ValueError, TypeError):pass
    # Completed owner turns retain real usage even if session files are absent.
    for task in reversed(controller.store.tasks()):
        result = task.get('result') or {}
        if task['kind'] != 'controller' or result.get('session_id') != sid:continue
        if any(u.get('provider') == owner.get('execution', {}).get('provider') and
               u.get('model') == owner.get('execution', {}).get('model') and
               any(isinstance(u.get(k), (int, float)) and u[k] > 0 for k in ('input_tokens', 'output_tokens'))
               for u in result.get('usage', [])):
            return {'receipt:' + sid: task['id'] + ':' + str(task['attempts'])}, utc(task['updated_at'])
    return {}, None


def tick(controller):
    """Schedule once per interval only after new response evidence, with one attempt."""
    store, cfg, now = controller.store, controller.config.get(KEY, {}), time.time()
    enabled = isinstance(cfg, dict) and cfg.get('enabled') is True
    value = {'schema': 'integrity-monitor.v1', 'enabled': enabled, 'status': 'DISABLED',
             'interval_seconds': None, 'profile': None, 'last_task_id': None, 'last_task_state': None,
             'last_check_at': None, 'next_due_at': None, 'last_activity_at': None, 'error': None}
    changed = False
    if enabled:
        try:
            interval = positive(cfg.get('interval_seconds', 1800), 'interval_seconds')
            timeout = positive(cfg.get('timeout_seconds', 1200), 'timeout_seconds')
            actual_route=controller.config.get('agent_native', {})
            argv = cfg.get('argv')
            if argv is None:
                argv=[cfg.get('node','node'),str(Path(__file__).resolve().parents[1]/'self-evolution-dashboard/scripts/integrity-check.mjs'),
                      '--run-root',str(controller.root),'--algorithm','quick','--profile',actual_route.get('profile','krill'),'--reason','periodic']
            if not isinstance(argv, list) or not argv or not all(isinstance(s, str) and s for s in argv):raise ValueError('argv')
            profile = cfg.get('profile') or _argument(argv, '--profile')
            actual = store.meta('native_controller', {}).get('execution', {}).get('profile') or controller.config.get('agent_native', {}).get('profile')
            if not profile or profile != actual or _argument(argv, '--profile') != profile or _argument(argv, '--algorithm') != 'quick':raise ValueError('binding')
            if _argument(argv,'--run-root') is None or Path(_argument(argv,'--run-root')).resolve()!=controller.root.resolve():raise ValueError('wrong run root')
            require_activity=cfg.get('require_activity',True)
            accepted=cfg.get('accepted_models',[])
            threshold=cfg.get('min_match_probability',.8)
            if not isinstance(accepted,list) or not all(isinstance(m,str) and m for m in accepted):raise ValueError('accepted_models')
            if type(threshold) not in (int,float) or not 0<=threshold<=1:raise ValueError('match threshold')
            if type(require_activity) is not bool:raise ValueError('require_activity')
            if _argument(argv, '--task-id') is not None:raise ValueError('task-id is controller-owned')
            binding = hashlib.sha256(dump([profile, actual_route.get('provider'),actual_route.get('model'),argv, interval, timeout,require_activity]).encode()).hexdigest()
            state = store.meta(KEY, {})
            if state.get('binding') != binding:state = {'binding': binding}
            if not state.get('active'):state.update(enabled_at=now, active=True)
            activity, observed_at = _activity(controller, profile)
            tasks = [t for t in store.tasks() if t['kind'] == 'integrity']
            matching = [t for t in tasks if _argument(t['spec'].get('argv', []), '--profile') == profile and
                        _argument(t['spec'].get('argv', []), '--algorithm') in {'quick', 'full'} and
                        _argument(t['spec'].get('argv', []), '--run-root')==str(controller.root)]
            latest = matching[-1] if matching else None
            # Adopting manual checks shares the cadence and prevents a paid burst
            # on first enable. The task checkpoint also survives enqueue/meta crashes.
            if latest and latest['id'] != state.get('last_task_id') and (not actual_route.get('model') or
                    (latest.get('result') or {}).get('artifacts',{}).get('integrity_binding',{}).get('model',actual_route['model'])==actual_route['model']):
                checkpoint = latest['spec'].get(KEY, {})
                state.update(last_task_id=latest['id'], last_check_at=latest['created_at'],
                             activity=checkpoint.get('activity', activity))
            pending = next((t for t in tasks if t['state'] in PENDING), None)
            due = state.get('last_check_at', now - interval) + interval
            value.update(interval_seconds=interval, profile=profile, last_activity_at=observed_at,
                         last_task_id=state.get('last_task_id'), last_task_state=latest['state'] if latest else None,
                         last_check_at=utc(state['last_check_at']) if state.get('last_check_at') is not None else None,
                         next_due_at=utc(due), status='SCHEDULED',model=actual_route.get('model'),require_activity=require_activity,accepted_models=accepted,min_match_probability=threshold)
            stop_event = store.db.execute("SELECT MAX(at) FROM events WHERE type='run_stopped'").fetchone()[0]
            explicit_stop = store.meta('integrity_monitor_stop_at', stop_event)
            stopped = controller.service_stopping or (explicit_stop is not None and explicit_stop >= state['enabled_at']) or (
                not controller.conversation_only and controller.deadline is not None and now >= controller.deadline) or (
                not controller.conversation_only and store.meta('status') in {'paused', 'stopped', 'finished'})
            deployment = (controller.root / 'native-pending-deployment.json').exists() or any(
                t['spec'].get('native_deployment') and t['state'] in PENDING for t in store.tasks())
            if stopped:value.update(status='STOPPED', next_due_at=None)
            elif deployment:value.update(status='PAUSED_DEPLOYMENT')
            elif pending:
                value.update(status={'ready': 'QUEUED', 'running': 'RUNNING', 'waiting_external': 'WAITING_EXTERNAL'}[pending['state']],
                             last_task_id=pending['id'], last_task_state=pending['state'])
            elif now >= due:
                if require_activity and latest and not any(signature != state.get('activity', {}).get(source) for source, signature in activity.items()):
                    value['status'] = 'WAITING_ACTIVITY'
                else:
                    key = 'integrity-monitor-' + hashlib.sha256(dump([binding, state.get('last_task_id')]).encode()).hexdigest()[:24]
                    spec = {key: cfg[key] for key in ('cwd', 'env_from') if key in cfg}
                    spec.update(argv=[*argv, '--task-id', key], gpus=0, require_result=True,
                                resource_key='integrity-check', timeout_seconds=timeout,
                                integrity_monitor={'binding': binding, 'activity': activity, 'scheduled_at': now})
                    task_id = store.enqueue('integrity', spec, dedupe_key=key, max_attempts=1)
                    task = store.task(task_id)
                    state.update(last_task_id=task_id, last_check_at=task['created_at'], activity=activity)
                    value.update(status='QUEUED', last_task_id=task_id, last_task_state=task['state'],
                                 last_check_at=utc(task['created_at']), next_due_at=utc(task['created_at'] + interval))
                    changed = True
            if state != store.meta(KEY):store.set_meta(KEY, state)
        except (ValueError, KeyError, TypeError):
            value.update(status='ERROR', error={'code': 'INTEGRITY_MONITOR_CONFIG_INVALID'})
        except (OSError, sqlite3.Error):
            value.update(status='ERROR', error={'code': 'INTEGRITY_MONITOR_ENQUEUE_FAILED'})
    elif store.meta(KEY, {}).get('active'):
        store.set_meta(KEY, {**store.meta(KEY), 'active': False})
    previous = getattr(controller, '_integrity_projection', None)
    if previous != value or now - getattr(controller, '_integrity_published_at', 0) >= 15:
        _atomic_json(controller.root / 'reports/integrity-monitor.json', {**value, 'checked_at': utc(now), 'updated_at': utc(now)})
        controller._integrity_projection, controller._integrity_published_at = value, now
    return changed
