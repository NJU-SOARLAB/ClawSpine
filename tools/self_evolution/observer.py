"""Cheap campaign observation; recovery uses the existing task queue, never a second scheduler."""
import argparse
import hashlib
import json
from pathlib import Path
import time

from .store import Store, epoch, utc
from .worker import _atomic_json


def read(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}


def inspect(store, config, now):
    tasks = store.tasks()
    findings = []
    terminal = store.meta('status') in {'finished', 'stopped'}
    if terminal or (config.get('deadline') and now >= epoch(config['deadline'])):
        return findings, True

    def add(code, scope, detail, evidence, task_ids=()):
        key = code + ':' + scope
        findings.append({'id': hashlib.sha256(key.encode()).hexdigest()[:16], 'cause_id': key,
                         'component': 'self-evolution', 'scope': scope, 'title': detail,
                         'evidence': [{'path': str(p), 'observed_at': utc(now)} for p in evidence],
                         'task_ids': list(task_ids)})

    service = read(store.root / 'controller-service.json')
    try:
        alive = service.get('active') and now - epoch(service.get('heartbeat_at', 0)) < 120
    except (TypeError, ValueError):
        alive = False
    if not alive:
        add('CONTROLLER_HEARTBEAT_STALE', config['id'], 'Controller 心跳过期，需要核查进程',
            [store.root / 'controller-service.json'])
    publication_file = read(store.root / 'observer.json').get('publication_status_file')
    if publication_file:
        publication = read(publication_file)
        if publication.get('stage') == 'failed':
            add('ENGINEERING_HANDOFF_FAILED', config['id'], '已准备的工程修复发布失败，需处理具体发布错误',
                [publication_file])
    active = [t for t in tasks if t['state'] in {'ready', 'running', 'waiting_external'}]
    last = store.db.execute('SELECT MAX(at) FROM events').fetchone()[0] or now
    draining = any(store.meta('drain:' + scope) for scope in config.get('search', {}).get('scopes', {}))
    if not active and now - last > 600 and config.get('search', {}).get('enabled') and not draining and store.meta('status') != 'paused':
        add('NO_RUNNABLE_WORK', config['id'], '仍在实验窗口内，但已空闲超过十分钟', [store.root / 'state.sqlite'])
    superseded = set(store.meta('superseded_tasks', []))
    candidates = {c['id']: c for c in store.candidates()}
    for task in tasks:
        if task['id'] in superseded:
            continue
        if task['kind'] == 'repair' and task['state'] == 'done' and not store.meta('applied:' + task['id']):
            deployments = [t for t in tasks if t['dedupe_key'] == 'runtime-publication:' + task['id']]
            if now - task['updated_at'] > 300 and not any(t['state'] in {'ready', 'running'} for t in deployments):
                add('REPAIR_NOT_APPLIED', task['id'], '工程修复已完成，但尚未应用发布结果',
                    [store.root / 'attempts' / (task['id'] + '-' + str(task['attempts']))], [task['id']])
        if task['state'] == 'waiting_external' and now - task['updated_at'] > 600:
            release = (task.get('result') or {}).get('release', {})
            remote = task['spec'].get('kind') == 'mdak' or task['spec'].get('remote')
            if remote and not any(release.get(k) for k in ('scheduler_released', 'remote_release_confirmed', 'execution_not_started')):
                add('REMOTE_RELEASE_PENDING', task['id'], '远端资源释放仍未确认', [store.root / 'state.sqlite'], [task['id']])
            elif not remote and not store.meta('observer_resolved:' + task['id']):
                add('ENGINEERING_HANDOFF_PENDING', task['id'], '本地工程产物待发布或需外部处理；不是GPU释放问题',
                    [store.root / 'attempts' / (task['id'] + '-' + str(task['attempts']))], [task['id']])
        if task['kind'] not in {'smoke', 'evaluate'} or task['state'] != 'unavailable':
            continue
        candidate = candidates.get(task['candidate_id'], {})
        if candidate.get('status') != 'active':
            continue
        directory = store.root / 'attempts' / (task['id'] + '-' + str(task['attempts']))
        # Only exact startup contract errors are inferred from logs. A failed
        # navigation score, ordinary actor timeout or outer uncertain review is not one.
        for log in directory.glob('**/native-evidence/process-2.private.log'):
            with log.open('rb') as stream:
                stream.seek(max(0, log.stat().st_size - 32000))
                tail = stream.read(32000).decode(errors='replace')
            if 'unsupported JSON schema' in tail:
                add('NATIVE_PLUGIN_SCHEMA', task['candidate_id'], '候选插件不兼容 DSH 的 JSON Schema 接口，导航未启动', [log], [task['id']])
                break
    return findings, False


def observe(root, *, now=None, force=False):
    now = time.time() if now is None else now
    root = Path(root).resolve()
    config = read(root / 'evolution.json')
    policy = read(root / 'observer.json')
    if policy.get('run_id') != config.get('id'):
        raise ValueError('Observer must be explicitly bound to this run')
    previous = read(root / 'reports/observer-status.json')
    if not force and previous.get('next_check_epoch', 0) > now:
        return {'status': 'not_due'}
    store = Store(root)
    try:
        findings, terminal = inspect(store, config, now)
        tasks = store.tasks()
        engineers = [t for t in tasks if t['kind'] in {'development', 'repair'} and t['state'] in {'ready', 'running'}]
        receipts = store.meta('observer_recoveries', {})
        incidents = []
        for finding in findings:
            key = finding['id']
            handler = next((t for t in tasks if t['id'] == receipts.get(key)), None)
            # Never turn a blocked monitor-generated work item into another paid
            # monitor repair. Local handoffs need adoption by the outer owner.
            handoff = finding['cause_id'].startswith(('ENGINEERING_HANDOFF_PENDING:', 'ENGINEERING_HANDOFF_FAILED:'))
            native_contract = finding['cause_id'].startswith('NATIVE_PLUGIN_SCHEMA:')
            own_repairs = [t for t in engineers if t.get('candidate_id') == finding['scope']]
            if handler is None and (own_repairs or engineers) and not handoff:
                handler = (own_repairs or engineers)[0]
            # A stale controller cannot dispatch its own recovery. Expose an
            # actionable warning instead of claiming a queued repair is running.
            stale = finding['cause_id'].startswith('CONTROLLER_HEARTBEAT_STALE:')
            native_routed = native_contract and policy.get('native_contract_controller_routing', False)
            if handler is None and not stale and not handoff and not native_routed and policy.get('enqueue_recovery', False):
                prompt = ('Repair this concrete infrastructure incident using the existing controller/task table. '
                          'Read only the evidence needed. Preserve ongoing scored attempts, historical outcomes, '
                          'model/scenes/evaluator, the original deadline, and unrelated dirty files. '
                          'No new supervisors, budgets, GPU experiments or messages. Publish a tested fix for future work '
                          'and record actual deployment; if blocked state the exact needed external action. '
                          'Do not restart your own controller while this worker is active. '
                          'Do not edit observer.py or observer receipts to mark the problem resolved. '
                          f'Run root: {root}\n' + json.dumps(finding, ensure_ascii=False))
                tid = store.enqueue('development', {'kind': 'codex', 'gpus': 0,
                    'cwd': policy['engineering_cwd'], 'prompt': prompt, 'category': 'engineering',
                    'model': 'gpt-6-astra', 'provider': 'krill', 'reasoning_effort': 'high'},
                    scope='infrastructure', priority=30, max_attempts=1, dedupe_key='observer:' + key)
                handler = store.task(tid)
                engineers.append(handler)
            if handler:
                receipts[key] = handler['id']
            unresolved = stale or handoff or (handler is not None and handler['state'] not in {'ready', 'running'}
                                   and now - handler['updated_at'] > 600)
            if handler and handler['state'] == 'ready' and now - handler['created_at'] > 900 and not any(
                    t['state'] == 'running' and t['spec'].get('kind') == 'codex' for t in tasks):
                unresolved = True
            incidents.append({**finding, 'active': True, 'status': 'NEEDS_EXTERNAL' if unresolved else 'RECOVERING',
                'requires_external_action': unresolved, 'owner': 'Codex CLI', 'severity': 'warning',
                'requested_owner': '运行维护者' if unresolved else '',
                'requested_action': '检查所列故障及修复任务；当前自动恢复未取得可验证结果' if unresolved else '',
                'impact': '影响后续有效评测；其他可运行任务继续',
                'attempt': handler['id'] if handler else '',
                'attempted_actions': ['已交给任务表 ' + handler['id']] if handler else [],
                'first_seen_at': next((i['first_seen_at'] for i in previous.get('incidents', []) if i['id'] == key), utc(now)),
                'last_seen_at': utc(now)})
        with store.transaction():
            if receipts != store.meta('observer_recoveries', {}):
                store.set_meta('observer_recoveries', receipts)
        interval = 300 if findings else 900
        history = previous.get('history', [])[-80:]
        current_ids = {i['id'] for i in incidents}
        if not terminal:
            for old in previous.get('incidents', []):
                if old['id'] not in current_ids:
                    retired = old['cause_id'].startswith('NATIVE_PLUGIN_SCHEMA:')
                    history.append({**old, 'active': False, 'status': 'CLOSED' if retired else 'RESOLVED', 'requires_external_action': False,
                                    'last_seen_at': utc(now), 'recovery_verified_at': utc(now),
                                    'resolution': '该候选已退出可调度范围或任务已被取代；不等于插件已修复' if retired else
                                                  '故障条件在最新事实检查中已不成立；历史测量保留'})
        else:
            # End of experiment is not evidence that its defects were fixed.
            incidents = previous.get('incidents', [])
        value = {'schema': 'navigation.operations.v1', 'updated_at': utc(now),
            'terminal': terminal, 'stale_after_seconds': interval + 180,
            'observer': {'enabled': not terminal, 'kind': 'deterministic', 'interval_seconds': interval,
                         'last_check_at': utc(now), 'next_check_at': None if terminal else utc(now + interval),
                         'model_calls_for_polling': 0},
            'summary': {'state': 'NEEDS_EXTERNAL' if any(i['requires_external_action'] for i in incidents) else
                       'RECOVERING' if incidents else 'COMPLETED' if terminal else 'WORKING',
                       'headline': '确定性低频监控；仅新异常进入现有工程任务表',
                       'next_check_at': None if terminal else utc(now + interval)},
            'incidents': incidents, 'history': history[-100:],
            'next_check_epoch': now + interval, 'run_id': config['id']}
        old_state = [(i['id'], i['status'], i.get('attempt')) for i in previous.get('incidents', [])]
        new_state = [(i['id'], i['status'], i.get('attempt')) for i in incidents]
        if old_state != new_state:
            with store.transaction():
                store.event('observer_incidents_changed', incident_ids=[i['id'] for i in incidents], terminal=terminal)
        _atomic_json(root / 'reports/observer-status.json', value)
        _atomic_json(root / 'reports/infrastructure-status.json', value)
        return {'status': 'finished' if terminal else 'observed', 'incidents': len(incidents),
                'next_check_at': value['observer']['next_check_at']}
    finally:
        store.close()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--root', required=True)
    parser.add_argument('--force', action='store_true')
    args = parser.parse_args()
    observe(args.root, force=args.force)
