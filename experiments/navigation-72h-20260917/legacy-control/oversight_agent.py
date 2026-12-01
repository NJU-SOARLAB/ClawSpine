#!/usr/bin/env python3
"""Independent 30-minute Astra oversight with native persistent chat/steering.

The app-server runs over private stdio. Dashboard talks only to this bounded Unix
socket API. Code changes are delegated through the existing serialized executor.
"""
import argparse
import asyncio
import fcntl
import hashlib
import json
import os
from pathlib import Path
import signal
import time
import uuid

from codex_records import Recorder, Sanitizer
from model_routing import select
from supervisor import CODEX_HOME, profile_metadata, emit_usage, tomllib
import oversight_dispatch as queue

ROOT = Path(__file__).resolve().parents[1]
TERMINAL = {'SUCCEEDED', 'FAILED', 'STOPPED', 'CANCELLED', 'COMPLETED'}


def stamp(value):
    from datetime import datetime
    try: return datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, TypeError, AttributeError): return 0


def snapshot(root):
    """Independent joins: no single dashboard status or liveness bit is authoritative."""
    read = lambda p, d={}: queue.read(root / p, d)
    run = read('run.json'); primary = read('control/active-review.json')
    research = read('control/research-cycle-state.json'); cycle = research.get('current') or {}
    jobs = read('control/jobs.json').get('jobs', [])
    recent = sorted(jobs, key=lambda j: j.get('submitted_at', ''))[-8:]
    operations = read('reports/operations-status.json')
    costs = read('reports/report_snapshot.json')
    outcomes = []
    knowledge = read('control/research-knowledge.json').get('cycles', {})
    for item in sorted(knowledge.values(), key=lambda x: x.get('closed_at') or '')[-4:]:
        outcomes.append({k: item.get(k) for k in ('cycle_id', 'closed_at', 'mechanism', 'outcome', 'summary', 'measured_change', 'sources')})
    latest_review = {'available': False}
    decision_path = cycle.get('decision_path')
    if not decision_path and primary.get('research_phase') == 'review' and primary.get('status') == 'completed':
        decision_path = 'control/reviews/' + str(primary.get('review_id')) + '/result.json'
    if decision_path:
        try:
            from research_cycle import source_path
            path = source_path(root, decision_path)
            document = read(decision_path)
            decision = document.get('research_decision', document)
            latest_review = {'available': True, 'path': decision_path,
                'sha256': hashlib.sha256(path.read_bytes()).hexdigest(),
                **{k: str(decision.get(k, ''))[:1800] for k in ('cycle_id','systemic_diagnosis','pipeline_leverage','selected_mechanism','implementation_scope','validation_plan','falsification','stop_rule')},
                'alternatives': [{k: str(a.get(k, ''))[:450] for k in ('mechanism','disposition','support','counterevidence')} for a in decision.get('alternatives', [])[:5]],
                'full_content': 'Use ops_read on the public path for complete details; this summary is bounded.'}
        except (ValueError, TypeError, KeyError, OSError) as error:
            latest_review = {'available': False, 'path': decision_path, 'reason': type(error).__name__}
    return {'observed_at': queue.now(), 'run': {k: run.get(k) for k in ('run_id', 'deadline', 'stage_id', 'limits')},
        'primary': {k: primary.get(k) for k in ('review_id', 'status', 'started_at', 'ended_at', 'next_review_at', 'next_checkpoint_at', 'research_phase')},
        'primary_result': {k: primary.get('result', {}).get(k) for k in ('summary', 'next_actions', 'work_remaining', 'needs_user', 'blocker', 'evidence_paths')},
        'research': {k: cycle.get(k) for k in ('id', 'status', 'created_at', 'failure', 'failed_at', 'last_review_id', 'selected_mechanism', 'implementation_receipt')},
        'unresolved_findings': [{k: f.get(k) for k in ('id', 'status', 'problem', 'resolution', 'next_validation', 'evidence_paths')}
                               for f in research.get('findings', []) if f.get('status') not in {'resolved', 'rejected'}][-8:],
        'recent_actual_outcomes': outcomes,
        'latest_research_review': latest_review,
        'jobs': [{k: j.get(k) for k in ('job_id', 'status', 'gpus', 'submitted_at', 'ended_at', 'purpose')} for j in recent],
        'active_job_count': sum(str(j.get('status')).upper() not in TERMINAL for j in jobs),
        'operations': {k: operations.get('summary', {}).get(k) for k in ('state', 'next_action', 'current_human_alerts', 'automatic_recovery_count')},
        'incidents': [{k: i.get(k) for k in ('id', 'status', 'owner', 'next_action', 'last_seen_at')} for i in operations.get('incidents', [])][-6:],
        'resource_accounting': costs.get('resources', {}),
        'usage': {k: costs.get('usage', {}).get(k) for k in ('known_total_tokens', 'coverage', 'provider_requests', 'codex_sessions')},
        'expenses': {k: costs.get('expenses', {}).get(k) for k in ('as_of', 'selected_subtotal_cny', 'status', 'unpriced_components')},
        'action_queue': [{k: a.get(k) for k in ('id','title','status','created_at','review_id','completion_check','failure')} for a in queue.actions(root)[-8:]]}


def schema(properties, required=None):
    return {'type': 'object', 'properties': properties, 'required': list(properties) if required is None else required, 'additionalProperties': False}


def tools():
    string = {'type': 'string'}
    defs = [
        ('ops_snapshot', '交叉核对当前主任务、研究周期、真实实验结果、资源费用和派单状态。', schema({})),
        ('ops_read', '读取运行目录内的公开文本证据。禁止凭据、private、封存集和任意主机文件。', schema({'path': string, 'offset': {'type': 'integer'}, 'limit': {'type': 'integer'}})),
        ('ops_remember', '保存长期工作备忘：用户目标/约束、走势、未解事项、负知识、派单和下一检查点。保留历史版本。', schema({'text': string})),
        ('ops_dispatch', '向现有主执行器派发去重、有预算和完成判据的任务；不会并发恢复主SID。修复/开发由Astra high、科学复盘由xhigh执行。', schema({
            'title': string, 'task_kind': {'type': 'string', 'enum': ['repair', 'development', 'science']},
            'task': string, 'completion_check': string, 'dedupe_key': string,
            'expected_primary_review_id': string, 'evidence_paths': {'type': 'array', 'items': string},
            'wall_seconds': {'type': 'integer', 'minimum': 60, 'maximum': 1200},
            'max_gpu_hours': {'type': 'number', 'minimum': 0, 'maximum': 2}})),
    ]
    return [{'type': 'function', 'name': name, 'description': description, 'inputSchema': spec} for name, description, spec in defs]


class Overseer:
    def __init__(self, root=ROOT):
        self.root = Path(root); self.folder = self.root / 'control/oversight'
        self.folder.mkdir(parents=True, exist_ok=True); self.folder.chmod(0o700)
        self.config = queue.read(self.folder / 'config.json')
        self.state = queue.read(self.folder / 'state.json', {'thread_id': None, 'turn_id': None, 'paused': False,
                                'rounds': 0, 'next_check_epoch': 0, 'messages': [], 'usage': None})
        self.sanitizer = Sanitizer(self.root)
        self.pending = {}; self.request_id = 0; self.proc = None; self.turn_lock = asyncio.Lock()
        self.complete_turns = set(); self.recorder = None; self.publish_at = 0
        self.persisted_at = 0
        self.assistant_raw = {}
        self.state['status'] = 'connecting'; self.state['error'] = None
        self.server = None

    def clean(self, text, limit=30000): return self.sanitizer.content(str(text), limit)[0]

    def persist(self):
        self.state['heartbeat_at'] = queue.now()
        queue.save(self.folder / 'state.json', self.state)
        self.persisted_at = time.monotonic()

    def add_message(self, role, text, **fields):
        message = {'id': fields.pop('id', uuid.uuid4().hex), 'role': role, 'text': self.clean(text), 'at': queue.now(), **fields}
        self.state['messages'].append(message)
        # Full visible history is retained; the response endpoint pages it.
        self.persist(); return message

    def view(self, before=None):
        messages = self.state['messages']; start = 0
        if before:
            start = next((i for i, m in enumerate(messages) if m['id'] == before), len(messages))
            messages = messages[:start]
        visible = messages[-160:]
        return {'model': self.config['model'], 'effort': self.config['effort'], 'interval_seconds': self.config['interval_seconds'],
                'context_compaction_threshold': self.config['compact_tokens'], 'thread_id': self.state.get('thread_id'),
                'turn_id': self.state.get('turn_id'), 'status': self.state['status'], 'paused': self.state.get('paused'),
                'next_check_at': queue.utc(self.state['next_check_epoch']) if hasattr(queue, 'utc') else __import__('datetime').datetime.fromtimestamp(self.state.get('next_check_epoch', 0), __import__('datetime').timezone.utc).isoformat(),
                'heartbeat_at': self.state.get('heartbeat_at'), 'error': self.state.get('error'),
                'rounds': self.state['rounds'], 'usage': self.state.get('usage'), 'context_window': self.state.get('context_window'),
                'messages': visible, 'has_older': len(messages) > len(visible),
                'memory': self.clean((self.folder / 'MEMORY.md').read_text() if (self.folder / 'MEMORY.md').exists() else ''),
                'actions': [{**{k: a.get(k) for k in ('id','task_kind','status','created_at','started_at','ended_at','review_id','wall_seconds','max_gpu_hours')},
                             'review_id': a.get('review_id') or (queue.read(self.root/'control/active-review.json',{}).get('review_id') if queue.read(self.root/'control/active-review.json',{}).get('oversight_action_id')==a['id'] else None),
                             'title': self.clean(a['title'], 500),
                             'completion_check': self.clean(a['completion_check'], 2500),
                             'summary': self.clean(a.get('result', {}).get('summary', '') if isinstance(a.get('result'), dict) else a.get('result', ''), 2500),
                             'failure': self.clean(a.get('failure') or '', 1000)} for a in queue.actions(self.root)[-30:]],
                'automatic_deadline_reached': time.time() >= stamp(queue.read(self.root / 'run.json')['deadline']),
                'deadline': queue.read(self.root / 'run.json')['deadline']}

    async def rpc(self, method, params):
        self.request_id += 1; ident = self.request_id
        future = asyncio.get_running_loop().create_future(); self.pending[ident] = future
        self.proc.stdin.write((json.dumps({'id': ident, 'method': method, 'params': params}) + '\n').encode())
        await self.proc.stdin.drain()
        try: return await asyncio.wait_for(future, 45)
        finally: self.pending.pop(ident, None)

    async def respond(self, ident, result):
        self.proc.stdin.write((json.dumps({'id': ident, 'result': result}) + '\n').encode()); await self.proc.stdin.drain()

    async def read_loop(self):
        while line := await self.proc.stdout.readline():
            try: message = json.loads(line)
            except ValueError: continue
            if 'id' in message and 'method' not in message:
                future = self.pending.get(message['id'])
                if future and not future.done():
                    if 'error' in message: future.set_exception(RuntimeError(self.clean(message['error'], 1500)))
                    else: future.set_result(message.get('result', {}))
            elif 'id' in message:
                asyncio.create_task(self.server_request(message))
            else:
                await self.notification(message.get('method'), message.get('params', {}))
        self.state.update(status='offline', error='监督会话连接中断；保留历史和未发送消息，不自动重放不确定请求。')
        self.persist()
        for future in self.pending.values():
            if not future.done(): future.set_exception(RuntimeError('App server disconnected'))

    async def connect(self):
        cfg = select(queue.read(self.root / 'control/supervisor.json'), 'oversight')
        identity = profile_metadata(cfg)
        env = dict(os.environ); env['CODEX_HOME'] = str(CODEX_HOME)
        # This installed CLI explicitly rejects --profile for app-server. Load the
        # verified profile's exact provider configuration into the native thread;
        # auth remains its existing command/reference, never copied as a key.
        with Path(identity['provider_config_source']).open('rb') as profile:
            profile_config = tomllib.load(profile)
        provider = profile_config['model_providers'][identity['model_provider']]
        args = ['/home/user/.local/bin/codex',
                '-c', 'model="' + self.config['model'] + '"', '-c', 'model_reasoning_effort='+json.dumps(self.config['effort']),
                '-c', 'model_auto_compact_token_limit=' + str(self.config['compact_tokens']),
                '-c', 'tool_output_token_limit=6000', 'app-server', '--listen', 'stdio://']
        self.stderr = (self.folder / 'app-server.stderr').open('ab')
        self.proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, stderr=self.stderr, cwd=self.root, env=env, limit=8*1024*1024)
        self.reader = asyncio.create_task(self.read_loop())
        await self.rpc('initialize', {'clientInfo': {'name': 'clawspine_oversight', 'version': '1.0.0'}, 'capabilities': {'experimentalApi': True}})
        self.proc.stdin.write(b'{"method":"initialized","params":{}}\n'); await self.proc.stdin.drain()
        prompt_text = (self.folder / 'PROMPT.md').read_text()
        params = {'model': self.config['model'], 'modelProvider': identity['model_provider'],
                  'cwd': str(self.root), 'approvalPolicy': 'never', 'sandbox': 'read-only',
                  'baseInstructions': prompt_text,
                  'config': {'model_reasoning_effort': self.config['effort'], 'model_auto_compact_token_limit': self.config['compact_tokens'], 'tool_output_token_limit': 6000,
                             'model_provider': identity['model_provider'], 'model_providers.'+identity['model_provider']: provider}}
        if self.state.get('thread_id'):
            try:
                result = await self.rpc('thread/resume', {**params, 'threadId': self.state['thread_id'], 'excludeTurns': True})
            except RuntimeError as error:
                if ('no rollout found' not in str(error) or self.state['messages'] or self.state['rounds'] or self.state.get('usage')):
                    raise
                self.state.setdefault('unstarted_thread_ids', []).append(self.state['thread_id'])
                self.state['thread_id'] = None
        if not self.state.get('thread_id'):
            result = await self.rpc('thread/start', {**params, 'dynamicTools': tools(), 'ephemeral': False,
                         'multiAgentMode': 'explicitRequestOnly', 'allowProviderModelFallback': False})
            self.state['thread_id'] = result['thread']['id']
        if (result.get('model') != self.config['model'] or result.get('modelProvider') != identity['model_provider']
                or result.get('reasoningEffort') != self.config['effort']):
            raise RuntimeError('Oversight model/provider/effort binding not confirmed')
        self.state['binding'] = {k: result.get(k) for k in ('model', 'modelProvider', 'reasoningEffort')}
        queue.save(self.folder / 'prompt-activation.json', {
            'at': queue.now(), 'status': 'loaded', 'thread_id': self.state['thread_id'],
            'prompt_sha256': hashlib.sha256(prompt_text.encode()).hexdigest(),
            'loaded_source_sha256': hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
            'binding': self.state['binding'], 'compact_tokens': self.config['compact_tokens'],
            'pid': os.getpid(), 'method': 'verified native thread/start or same-thread resume'})
        if self.state.get('turn_id'):
            self.add_message('system', '服务重启，上一轮终态待核验；未自动重放已交付消息。', status='interrupted')
        self.state.update(turn_id=None, status='idle', error=None)
        for message in self.state['messages']:
            if message.get('delivery') == 'sending': message['delivery'] = 'uncertain'
        self.persist()

    async def server_request(self, message):
        method, params = message['method'], message.get('params', {})
        if method != 'item/tool/call':
            # No privilege escalation or auto-review subagent in this observer.
            await self.respond(message['id'], {'decision': 'decline'}); return
        try:
            if params['threadId'] != self.state['thread_id']: raise ValueError('Wrong oversight thread')
            name, args = params['tool'], params['arguments']
            if name == 'ops_snapshot':
                result = snapshot(self.root)
                result['oversight_schedule'] = {'interval_seconds': self.config['interval_seconds'],
                    'next_check_at': __import__('datetime').datetime.fromtimestamp(self.state['next_check_epoch'],__import__('datetime').timezone.utc).isoformat(),
                    'paused': self.state.get('paused'), 'basis': 'Scheduled cadence; do not estimate from response completion time'}
            elif name == 'ops_read':
                path = (self.root / args['path']).resolve(); path.relative_to(self.root)
                if Path(args['path']).is_absolute() or any(x in Path(args['path']).parts for x in ('private', '.codex')) or any(x in args['path'].lower() for x in ('holdout', 'credential', '.env', 'auth.json')):
                    raise ValueError('Only public run-owned evidence is readable through this tool')
                if path.stat().st_size > 2_000_000: raise ValueError('Use a compact evidence file')
                offset, count = max(0, args['offset']), min(160, max(1, args['limit']))
                result = {'path': args['path'], 'text': self.clean('\n'.join(path.read_text().splitlines()[offset:offset+count]), 18000)}
            elif name == 'ops_remember':
                text = self.clean(args['text'], 18000)
                if len(args['text']) > 16000: raise ValueError('Keep the durable memo within 16000 characters')
                (self.folder / 'memory-history').mkdir(exist_ok=True)
                (self.folder / 'memory-history' / (str(time.time_ns()) + '.md')).write_text(text)
                (self.folder / 'MEMORY.md').write_text(text)
                result = {'saved': True, 'characters': len(text)}
            elif name == 'ops_dispatch': result = queue.enqueue(self.root, args)
            else: raise ValueError('Unknown oversight tool')
            await self.respond(message['id'], {'success': True, 'contentItems': [{'type': 'inputText', 'text': json.dumps(result, ensure_ascii=False)}]})
        except Exception as error:
            await self.respond(message['id'], {'success': False, 'contentItems': [{'type': 'inputText', 'text': self.clean(error, 1200)}]})

    async def notification(self, method, params):
        if params.get('threadId') and params['threadId'] != self.state.get('thread_id'): return
        if method == 'turn/started':
            self.state.update(turn_id=params['turn']['id'], status='running', turn_started_epoch=time.time())
        elif method == 'item/agentMessage/delta':
            ident = params['itemId']; item = next((m for m in self.state['messages'] if m['id'] == ident), None)
            if item is None:
                item = self.add_message('assistant', '', id=ident, turn_id=params.get('turnId'), status='streaming')
            self.assistant_raw[ident] = self.assistant_raw.get(ident, '') + params.get('delta', '')
            item['text'] = self.clean(self.assistant_raw[ident])
            if self.state.pop('transient_error', False): self.state['error'] = None
        elif method in {'item/started', 'item/completed'}:
            item = params.get('item', {}); typ = item.get('type'); ident = item.get('id')
            if typ == 'agentMessage' and method == 'item/completed':
                row = next((m for m in self.state['messages'] if m['id'] == ident), None)
                if row: row.update(text=self.clean(item.get('text', row['text'])), status='completed')
                else: self.add_message('assistant', item.get('text', ''), id=ident, turn_id=params.get('turnId'), status='completed')
                if self.recorder:
                    self.recorder.event({'type': 'item.completed', 'item': {'id': ident, 'type': 'agent_message', 'text': item.get('text', '')}})
                self.assistant_raw.pop(ident, None)
            elif typ in {'dynamicToolCall', 'commandExecution', 'fileChange'}:
                label = item.get('tool') or ('只读检查' if typ == 'commandExecution' else typ)
                row = next((m for m in self.state['messages'] if m['id'] == ident), None)
                fields = {'tool': label, 'status': ('failed' if item.get('success') is False else 'completed') if method == 'item/completed' else 'running'}
                if row: row.update(fields)
                else: self.add_message('tool', label, id=ident, **fields)
        elif method == 'thread/tokenUsage/updated':
            total = params.get('tokenUsage', {}).get('total', {})
            self.state['usage'] = {b: total.get(a) for a, b in [('inputTokens','input_tokens'),('cachedInputTokens','cached_input_tokens'),('outputTokens','output_tokens'),('reasoningOutputTokens','reasoning_output_tokens'),('totalTokens','total_tokens')]}
            self.state['context_window'] = params.get('tokenUsage', {}).get('modelContextWindow')
        elif method == 'turn/completed':
            turn = params['turn']; self.complete_turns.add(turn['id'])
            self.state.update(turn_id=None, status='idle', last_completed_at=queue.now(), last_turn_status=turn['status'])
            if turn.get('error'): self.state['error'] = self.clean(turn['error'].get('message',turn['error']) if isinstance(turn['error'],dict) else turn['error'], 1200)
            elif turn['status']=='completed': self.state.update(error=None,transient_error=False)
            if self.recorder:
                if self.state.get('usage'):
                    self.recorder.event({'type': 'turn.completed', 'usage': self.state['usage']})
                    emit_usage(self.recorder.meta['review_id'], self.state['usage'], self.config['model'], self.state['thread_id'], 'krill')
                self.recorder.finish({'status': 'completed' if turn['status'] == 'completed' else 'failed', 'ended_at': queue.now()})
                self.recorder = None
        elif method == 'error':
            error = params.get('error', {}); detail = error.get('message', str(error)) if isinstance(error,dict) else str(error)
            self.state['transient_error'] = params.get('willRetry') is True
            self.state['error'] = ('模型连接短暂中断，正在原会话中重连。' if params.get('willRetry') else self.clean(detail,1000))
            with (self.folder/'transport-events.jsonl').open('a') as log: log.write(json.dumps({'at':queue.now(),'detail':self.clean(params,2000)},ensure_ascii=False)+'\n')
        if time.monotonic()-self.publish_at > .4 or method == 'turn/completed':
            self.persist(); self.publish_at = time.monotonic()

    async def deliver(self, message):
        async with self.turn_lock:
            if message.get('delivery') != 'queued': return
            message['delivery'] = 'sending'; self.persist()
            try:
                turn_id = self.state.get('turn_id')
                inputs = [{'type': 'text', 'text': message['text']}]
                if turn_id:
                    try:
                        result = await self.rpc('turn/steer', {'threadId': self.state['thread_id'], 'expectedTurnId': turn_id,
                                'clientUserMessageId': message['id'], 'input': inputs})
                        message.update(delivery='steered', turn_id=result['turnId']); self.persist(); return
                    except RuntimeError:
                        # Only a confirmed completed-turn race permits starting a new turn.
                        if turn_id not in self.complete_turns: raise
                review_id = 'oversight-' + uuid.uuid4().hex
                self.recorder = Recorder(self.root, review_id, {'session_id': self.state['thread_id'], 'model': self.config['model'],
                    'reasoning_effort': self.config['effort'], 'profile': 'krill', 'model_provider': 'krill', 'task_kind': 'oversight',
                    'execution_mode': 'persistent-oversight-app-server', 'stage': 'oversight', 'status': 'running', 'started_at': queue.now()})
                self.recorder.user_prompt(message['text'])
                result = await self.rpc('turn/start', {'threadId': self.state['thread_id'], 'input': inputs,
                    'model': self.config['model'], 'effort': self.config['effort'], 'summary': 'none',
                    'clientUserMessageId': message['id'], 'turnTrigger': message.get('source', 'dashboard')})
                turn_id = result['turn']['id']
                if turn_id not in self.complete_turns: self.state.update(turn_id=turn_id, status='running', turn_started_epoch=time.time())
                message.update(delivery='delivered', turn_id=turn_id)
            except Exception as error:
                message.update(delivery='uncertain', delivery_error=self.clean(error, 1000))
                self.state['error'] = self.clean(error, 1200)
            self.persist()

    async def accept(self, text, ident=None, source='dashboard'):
        if not isinstance(text, str) or not 1 <= len(text.strip()) <= (30000 if source == 'scheduled' else 10000): raise ValueError('消息须为1至10000字')
        ident = ident or uuid.uuid4().hex
        if not isinstance(ident, str) or len(ident) > 100: raise ValueError('Invalid message identity')
        old = next((m for m in self.state['messages'] if m['id'] == ident), None)
        if old:
            if old['text'] != self.clean(text): raise ValueError('Message identity conflict')
            return old
        message = self.add_message('user', text, id=ident, delivery='queued', source=source)
        asyncio.create_task(self.deliver(message)); return message

    async def client(self, reader, writer):
        try:
            value = json.loads(await asyncio.wait_for(reader.readline(), 10))
            method, params = value.get('method'), value.get('params', {})
            if method == 'snapshot': result = self.view(params.get('before'))
            elif method == 'message': result = await self.accept(params.get('text'), params.get('id'))
            elif method == 'control':
                action = params.get('action')
                if action == 'pause': self.state['paused'] = True
                elif action == 'resume': self.state.update(paused=False, next_check_epoch=time.time())
                elif action == 'check_now': self.state['next_check_epoch'] = 0
                else: raise ValueError('Unknown control')
                self.persist(); result = {'accepted': True}
            else: raise ValueError('Unknown API method')
            response = {'ok': True, 'result': result}
        except Exception as error: response = {'ok': False, 'error': self.clean(error, 1000)}
        writer.write((json.dumps(response, ensure_ascii=False) + '\n').encode()); await writer.drain()
        writer.close(); await writer.wait_closed()

    async def run(self):
        await self.connect()
        socket = Path(self.config['socket_path']); socket.parent.mkdir(parents=True, exist_ok=True)
        socket.unlink(missing_ok=True)
        self.server = await asyncio.start_unix_server(self.client, path=str(socket), limit=65536); socket.chmod(0o600)
        for message in self.state['messages']:
            if message.get('delivery') == 'queued': asyncio.create_task(self.deliver(message))
        while self.proc.returncode is None:
            current = time.time()
            if self.state.get('turn_id') and current-self.state.get('turn_started_epoch', current) > self.config['turn_seconds']:
                await self.rpc('turn/interrupt', {'threadId': self.state['thread_id'], 'turnId': self.state['turn_id']})
            if not self.state.get('paused') and not self.state.get('turn_id'):
                seen = self.state.setdefault('seen_action_results', [])
                ready = [a for a in queue.actions(self.root) if a['status'] in {'completed','failed','stale'} and a['id'] not in seen]
                if ready:
                    task = ready[0]; seen.append(task['id']); self.persist()
                    await self.accept('你派发的任务已有新终态，请核对完成判据与主流程是否真正恢复，并更新备忘：\n'+json.dumps({k: task.get(k) for k in ('id','title','status','review_id','completion_check','result','failure')},ensure_ascii=False)[:18000], source='scheduled')
            if (not self.state.get('paused') and not self.state.get('turn_id') and current >= self.state['next_check_epoch']
                    and current < stamp(queue.read(self.root / 'run.json')['deadline'])):
                self.state['rounds'] += 1; self.state['next_check_epoch'] = current + self.config['interval_seconds']; self.persist()
                memo = (self.folder / 'MEMORY.md').read_text() if (self.folder / 'MEMORY.md').exists() else ''
                await self.accept('第'+str(self.state['rounds'])+'轮独立运行巡检。请回顾整体走势，交叉核对状态和实际产物；若存在可解决阻塞，派发有界任务并追踪。不要把“发出任务”写成“问题已解决”。\n长期备忘：\n'+memo[:16000]+'\n先调用ops_snapshot获取当前事实。', source='scheduled')
            if time.monotonic()-self.persisted_at > 30: self.persist()
            await asyncio.sleep(2)
        raise RuntimeError('App server exited')


def main():
    parser = argparse.ArgumentParser(); parser.add_argument('--root', type=Path, default=ROOT); args = parser.parse_args()
    folder = args.root / 'control/oversight'; folder.mkdir(parents=True, exist_ok=True)
    lockfile = (folder / 'service.lock').open('a'); fcntl.flock(lockfile, fcntl.LOCK_EX | fcntl.LOCK_NB)
    agent = Overseer(args.root)
    try: asyncio.run(agent.run())
    except Exception as error:
        agent.state.update(status='offline', error=agent.clean(error, 1400)); agent.persist()
        raise
    finally:
        if agent.proc and agent.proc.returncode is None: agent.proc.terminate()
        if agent.server: agent.server.close()
        Path(agent.config['socket_path']).unlink(missing_ok=True)


if __name__ == '__main__': main()
