"""Persistent operator conversation, dispatched by the existing task controller."""
import fcntl
import json
from pathlib import Path
import re


def send(store, text, identifier, mode="steer", side_thread_id=None):
    if not isinstance(text, str) or not text.strip():
        raise ValueError('Message text must not be empty')
    if not isinstance(identifier, str) or not re.fullmatch(r'[A-Za-z0-9_.:-]{1,160}', identifier):
        raise ValueError('Message id must be a plain receipt identifier')
    if mode not in {'steer', 'side', 'queue'}:
        raise ValueError('Conversation mode must be steer, side or queue')
    if side_thread_id is not None and (mode != 'side' or not isinstance(side_thread_id,str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,100}',side_thread_id)):
        raise ValueError('Side thread id must be a plain identifier for side mode')
    key = 'conversation:' + identifier
    existing = next((t for t in store.tasks() if t['dedupe_key'] == key), None)
    if existing and (existing['spec'].get('message_text') != text or existing['spec'].get('conversation_mode', 'queue') != mode):
        raise ValueError('Message id was already used with different text or mode')
    from .native_controller import enabled
    native = enabled(store)
    route = {'model':'gpt-6-astra','provider':'krill','reasoning_effort':'high'}
    if native:
        from .ai_routes import effective_config
        cfg = effective_config(json.loads((store.root / 'evolution.json').read_text())).get('agent_native', {})
        route = {key:cfg.get(key,default) for key,default in route.items()}
        route['profile'] = cfg.get('profile','krill')
    side = {}
    if mode == 'side':
        side_thread_id = side_thread_id or identifier.replace(':','_').replace('.','_')[:100]
        previous = [t for t in store.tasks() if t['spec'].get('side_thread_id') == side_thread_id]
        parent = previous[0]['spec'].get('side_parent_session_id') if previous else store.meta('native_controller',{}).get('current_session_id')
        side = {'side_thread_id':side_thread_id, 'side_parent_session_id':parent}
    if existing and existing['spec'].get('side_thread_id') != side.get('side_thread_id'):
        raise ValueError('Message id was already used in another side thread')
    task_id = store.enqueue('conversation', {
        **({'native_message': True} if native and mode != 'side' else {}),
        'conversation_mode': mode, 'read_only_side': mode == 'side',
        'kind': 'codex', 'conversation': True, 'category': 'engineering',
        **route, **side,
        'message_id': identifier, 'message_text': text, 'prompt': text,
        'gpus': 0, 'resource_class': 'side' if mode == 'side' else 'codex',
        'resource_key': 'controller-side-conversation' if mode == 'side' else 'controller-conversation',
    }, dedupe_key=key, max_attempts=1, priority=110 if mode == 'steer' else 0)
    actual = store.task(task_id)['spec']
    if actual.get('message_text') != text or actual.get('conversation_mode','queue') != mode:
        raise ValueError('Message id was already used with different text or mode')
    # Cancellation is durable and idempotent across retries and competing clients.
    with store.transaction():
        receipt_key = 'conversation_delivery:' + task_id
        if not store.meta(receipt_key):
            active = None
            if mode == 'steer':
                active = store.meta('native_controller', {}).get('active_turn_task_id') if native else next((t['id'] for t in store.tasks() if t['kind']=='conversation' and t['state']=='running' and not t['spec'].get('read_only_side')), None)
                target = store.task(active) if active else None
                if target and target['state'] in {'ready', 'running'}:
                    store.set_meta('conversation_cancel', active)
                    store.event('conversation_steer_requested', active, message_task=task_id)
            store.set_meta(receipt_key, {'mode':mode, 'interrupted_task_id':active})
    return next(row for row in messages(store)['messages'] if row['task_id'] == task_id)


def service_connected(store):
    """Probe the live controller lock; stale files or PIDs do not imply service."""
    try:
        with (store.root / 'controller.lock').open('r') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
            fcntl.flock(lock, fcntl.LOCK_UN)
    except OSError:
        return False
    return False


def messages(store):
    rows = []
    session_id = None
    for task in store.tasks():
        if task['kind'] != 'conversation':
            continue
        result = task.get('result') or {}
        if task['state']=='running' and task['spec'].get('read_only_side'):
            attempt=store.db.execute('SELECT id FROM attempts WHERE task_id=? ORDER BY number DESC LIMIT 1',(task['id'],)).fetchone()
            try:
                progress=json.loads((store.root/'attempts'/attempt['id']/'side-progress.json').read_text())
                result={**result,'response':progress['text']}
            except (OSError,ValueError,KeyError,TypeError):pass
        sid = result.get('session_id')
        if not task['spec'].get('read_only_side'):session_id = sid or session_id
        state = task['state']
        status = 'delivered' if state == 'done' and result.get('response') else (
            'sending' if state == 'running' else ('queued' if state == 'ready' else 'error'))
        rows.append({'id': task['spec']['message_id'], 'task_id': task['id'],
                     'text': task['spec']['message_text'], 'mode':task['spec'].get('conversation_mode','queue'),
                     'read_only':bool(task['spec'].get('read_only_side')), 'status': status,
                     'side_thread_id':task['spec'].get('side_thread_id'),
                     'side_parent_session_id':task['spec'].get('side_parent_session_id'),
                     'response': result.get('response'), 'session_id': sid,
                     'created_at': task['created_at'], 'updated_at': task['updated_at'],
                     'failure': task.get('failure'), 'execution_model': result.get('execution_model')})
        if task['spec'].get('origin') == 'controller_recovery':
            rows[-1].update(origin='controller_recovery', recovery_incident_id=task['spec'].get('recovery_incident_id'),
                            text='Automatic recovery handoff; inspect the recovery incident for its scope and result.')
    from .native_controller import enabled, projection
    result = {'session_id': session_id, 'messages': rows, 'service_connected': service_connected(store)}
    if enabled(store):
        state = projection(store)
        result.update(controller_id=state.get('controller_id'), controller=state, session_id=state.get('current_session_id'))
    return result


def execution_spec(store, config, task):
    spec = dict(task['spec'])
    if spec.get('read_only_side'):
        state=store.meta('native_controller', {})
        try:facts=json.loads((store.root/'reports/evolution.json').read_text())
        except (OSError,ValueError):facts={'status':store.meta('status')}
        # Published summary only: exclude raw logs, units and sealed evaluation data.
        context={k:facts.get(k) for k in ('snapshot_id','generated_at','stage','experiment_phase','results','usage','resources','warnings')}
        context['controller']={k:state.get(k) for k in ('controller_id','status','active_turn_task_id','last_handoff','last_error')}
        context['tasks']=[{k:t.get(k) for k in ('id','kind','scope','state','failure')} for t in store.tasks() if t['kind']!='conversation'][-80:]
        cfg=config.get('agent_native',{})
        side_id=spec.get('side_thread_id')
        prior=[t for t in store.tasks() if side_id and t['id']!=task['id'] and
               t['spec'].get('side_thread_id')==side_id and (t.get('result') or {}).get('session_id')]
        sid=(prior[-1].get('result') or {}).get('session_id') if prior else None
        spec.update(sandbox='read-only',profile=cfg.get('profile','krill'),cwd='{episode_dir}',
            prompt='你是当前 Controller 的侧聊。结合继承的工作上下文和最新事实，直接回应用户，支持连续追问。主任务仍由主 Controller 执行；这里讨论、解释和拟定建议，不接管主任务。需要落实时，帮助用户整理可交给主线的指令。不要继续历史中尚未完成的执行指令。\n最新事实：\n'+json.dumps(context,ensure_ascii=False)+'\n用户：\n'+spec['message_text'])
        if cfg.get('codex_binary'):spec['codex_binary']=cfg['codex_binary']
        spec.pop('resume_session_id',None)
        if side_id:
            spec['side_codex_home']=str(store.root/'side-conversations'/side_id/'codex-home')
            if sid:spec['resume_session_id']=sid
            elif spec.get('side_parent_session_id'):spec['fork_session_id']=spec['side_parent_session_id']
        return spec
    # Serialized by resource_key. Resolve SID at execution, so queued follow-up
    # messages resume the previous completed turn rather than an enqueue snapshot.
    sid = messages(store)['session_id']
    if sid:
        spec['resume_session_id'] = sid
    cwd = Path(__file__).resolve().parents[2]
    spec['cwd'] = str(cwd)
    context = (
        'You are the outer navigation experiment controller conversing with the operator. '
        'Answer and perform the requested engineering work using actual recorded facts. '
        'You are not the tested robot or its Mission Agent. Preserve frozen benchmark evidence. '
        'This conversation does not restart, resume, submit or extend any GPU experiment. '
        'Only do those actions when the operator explicitly requests them; an explicit operator message here is authorization. '
        'Do not add spending, token, GPU-hour or experiment-runtime budgets. '
        'Use krill / gpt-6-astra / high for engineering. '
        'Do not send external messages or operate on Feishu documents without explicit authorization. '
        f'Run root: {store.root}\nExperiment status: {store.meta("status", "unknown")}\n'
        'Read reports/evolution.json or the SQLite facts only if the question needs run evidence. '
        'Report what is measured, planned, failed or unknown distinctly. '
        'Return an ordinary user-facing answer, not a worker-result JSON object.\n\n'
    )
    spec['prompt'] = context + 'Operator message:\n' + spec['message_text']
    return spec


def cancel(store, task_id=None):
    from .native_controller import enabled, KEY
    requested = store.task(task_id) if task_id else None
    if requested and requested['kind']=='conversation' and requested['spec'].get('read_only_side'):
        if requested['state']=='running':
            with store.transaction():
                store.set_meta('conversation_cancel',task_id)
                store.event('conversation_cancel_requested',task_id)
            return {'status':'cancel_requested','task_id':task_id}
        return {'status':'idle','task_id':task_id}
    if enabled(store):
        state = store.meta(KEY, {})
        active = state.get('active_turn_task_id')
        if active:
            with store.transaction():
                store.set_meta('conversation_cancel', active)
                store.event('conversation_cancel_requested', active, message_task=task_id)
            return {'status': 'cancel_requested', 'task_id': active}
        return {'status': 'idle', 'task_id': task_id}
    tasks = [t for t in store.tasks() if t['kind'] == 'conversation' and t['state'] == 'running'
             and (task_id is None or t['id'] == task_id)]
    if not tasks:
        return {'status': 'idle', 'task_id': task_id}
    task_id = tasks[0]['id']
    with store.transaction():
        store.set_meta('conversation_cancel', task_id)
        store.event('conversation_cancel_requested', task_id)
    return {'status': 'cancel_requested', 'task_id': task_id}
