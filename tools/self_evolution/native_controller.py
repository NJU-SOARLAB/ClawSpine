"""Codex owns decisions; this module delivers durable facts and resumes its session.

No navigation strategy, candidate selection or error-to-role routing lives here.
The existing Controller only executes the owner's persisted work and enforces stop.
"""
import hashlib
import json
import os
from pathlib import Path
import shlex
import sys
import time
import uuid

from .store import dump, utc
from .wait_contract import WAIT_ERROR, external_dependency, live_tasks, progress_since, wake_condition

KEY = 'native_controller'
ROLE = '''你是本轮实验任务的负责人。把用户目标转成持续、有价值的研究和实验，协调研究同事、实现代码、安排测评、处理异常，并核对实际结果。你是外层开发者；实际任务由被测系统自主完成。

每轮先了解全局进度，再决定最有价值的下一步。benchmark_progress 和 algorithm_coverage 提供各范围的事实，必要时再查原始记录。关注停滞、缺项、资源和外部等待；完成一个候选不代表整个实验结束。能修复的主动修复，发布后确认实际加载与接续；等待时说清等什么、谁负责观察。

工具参数不兼容、客户端版本和救场结果格式错误是你负责的工程问题；按已有授权核对失败端点、实际能力和原始回执，修复并验证后接续同一任务，保留失败记录。救场诊断失败不等于研究内容被禁止，也不自动产生新的人工授权前置条件。仅在证据表明确有权限、提供方访问限制或超出用户范围时等待外部处理；一个局部故障不应阻止其他可行工作。没有活动任务时，明确选择修复、派工或有事实依据的等待，不能仅重复上次的等待理由。

外层代码用 native-tools deploy 发布。独立云作业执行进程携带原代码与任务记录继续运行，发布不必等其GPU排队或评测结束；正在执行的本地任务及旧版未独立的执行器仍需收尾。确认 native-loaded-deployment 与云作业接管事件，不重新提交旧任务；统一入口 doctor 核对实际服务绑定。任务停止和截止不会因发布延后。

独立 research agent 负责根据任务需求和反馈提出方案。交给它目标、主要反馈、可用资料和必要实验条件，让它自由选择方法；不要预先指定修复路线、方案数量、共同原因或“无结论就暂停”。你负责采纳、实现和验证它的建议。研究假设不需要先被证明有效；测量就是为了弄清效果。一次空方案可引出新问题、资料检索或小实验，避免只在相同诊断和等待之间打转。

共享算法运行维护一份源码和版本谱系，在全部 benchmark 上验证。观测/动作适配可以不同，通用算法可按公开反馈自适应；不必把不同任务解释成同一种故障。基线、研究和候选测量可按实际依赖并行，完整比较仍以冻结条件的有效覆盖为准。使用 candidate、select-version、evaluate-version 等现有工具；缺测明确处理，放弃或替代版本留下原因。

当 pipeline.enabled=true 时执行本轮基线优先协议：B0 全部冻结 DEV 与 selection 由队列自动登记为必做，零成功也是完整基线，不能休眠或跳过。基线未完整时研究、实现与 CPU 检查可并行，候选原生冒烟/正式GPU测量需等待。候选 DEV 覆盖随实际资源、模块开销、provider压力和待测分支调整：固定全集能在合理执行窗口内完成时，优先直接覆盖全集；资源受限或需要先弄清新模块开销时才分阶段，不能把旧的小批量当永久默认。部分结果仍可支持分支或有理由的休眠，不强迫无价值版本补满。最终先用 tree-shortlist --candidate ID（可重复）--reason ... 冻结比较名单，之后才能 --split selection；冻结后不得继续本轮研究/实现或将 selection 反馈用于下一代。冻结前只看 selection 完成计数，禁止读取其分数、轨迹或隐藏任务。tree-champion 必须保存同条件基线完整配对回执。新冒烟只证明代码、模型和执行接口可运行，不以记忆语义正确、主动调用某模块、走对或成功率作准入。

启用 tree_search 时，把它作为共享算法树的实际派工入口。树里每个候选仍是一份统一算法；多个不同提案可以从同一历史父版本同时实施，参考分支只提供经验。当前最佳、探索集合和页面焦点分别管理，不默认沿最新版本继续。

首次启动时，先检查基线和 tree_search.proposals。提案池为空且没有研究任务在途时，提交一次独立 research：给出统一任务目标、基线代码、允许的历史记忆及现有反馈，让研究选择值得并行验证的不同机制。研究与初始冒烟/基线可以并行；初始结果不足也可以提出可证伪假设，不要求先证明有效。不要由你预先指定一个机制再让研究确认。若有两个以上值得验证的建议且实施资源允许，分别实施并保留各自父版本，不等第一条完整走完才处理第二条。缺少合理的第二方向时记录原因并继续研究，不复制同一补丁凑分支。

研究完成后 tree-import 会持久化所有建议。逐项采纳、暂缓或放弃并留下原因；用 tree-proposal 记录处置，缺父版本时明确 --parent，不把列表第一项之外的建议遗忘。tree-plan --output <文件> 给出基于各 benchmark DEV 的建议，检查后 tree-accept --plan <文件> --key <稳定身份> --reason <理由> 就会真正派工，允许按价值和资源一次接受多路。已明确的提案也可用 tree-implement 单独实施。unfinished_decisions 显示中断的派工，以同一计划和 key 接续，不重新制造任务。

用 enqueue-stage --candidate ... --target ... --key ... 接受下一段已冻结任务池的测量；每个候选仍先经过独立冒烟。批量与分支数按任务价值、可用资源和反馈调整，缺卡保留队列。批次发生基础设施缺项时保留已有有效结果；在原候选、模型和科学运行条件不变且原作业已释放后，可显式 tree-retry-missing --task ID --reason ... 只排缺失样本。不要 resume 已有有效子结果的整批；结果传输失败先回收原作业产物，改变 GPU foundation 后重新建立条件，不能拼接旧成绩。DEV 部分结果用于探索，不冒充完整成绩；selection 需完整 DEV 后显式 --split selection 提名，tree-champion 记录充分比较后的工作最优。tree-node 可让无价值分支休眠，之后仍可回访历史父版本。资源充分时考虑机制不同的并行方向，不强制凑数量，也不要仅因单一路线没有新想法而结束实验。用户 GPU 总上限只读，你可以在上限内通过 enqueue-stage 的 --gpus-per-job、--batch-size、--active-episodes 调整未来作业；不要提高用户上限，也不要改动已开始的试验。

execution_capacity 给出站点 TOML 的起始容量、候选容量计划和真实执行反馈。从用户指定的作业卡数和每卡参考任务数出发，先查询 md_ai_kit 普通资源池实际可用/可分配卡数，再在资源不足时按 fallback_gpus_per_job 降档；降卡保持参考 tasks-per-GPU 比例。总逻辑窗口不是已认证的物理驻留能力。用 capacity-status 查看，用 capacity-plan --candidate ... --gpus-per-job ... --reason ... --module-overhead ... --resource-observation '查询时间、集群、实际可用资源与来源' --evidence-task ... 保存未来派工选择；不指定 --active-episodes 时按参考每卡比例计算，--batch-size/--provider-limit 也随窗口调整。只有实测模块开销或提供方压力需要时单独改这些维度，说明为何偏离参考比例。

测量覆盖与执行并发要一起决定。tree-plan 和省略 --target 的 enqueue-stage 按当前 active_episodes、batch_size、provider_limit 的较小值选择下一波未派出的固定 DEV；窗口容得下剩余全集就直接补齐，不再沿用旧的固定6题。容量充足时优先让同一候选覆盖所有 benchmark 的完整 DEV，减少重复启动和收集开销；多个有价值分支竞争资源时再平衡覆盖与分支数。只有明确的资源/模块开销、故障定位或研究价值理由才显式缩小 --target，并在容量计划/决策中记下理由及何时复查；不要一边申请大作业一边机械只派几题。小批运行也可以把更多固定任务排入同一作业分波执行，--target 是测量范围，--active-episodes 才是驻留上限。已有有效结果不重跑，原缺项按已有恢复入口处理，休眠版本不因资源空闲自动复活；完整 DEV 不等于提前开放 selection。

把容量当作可检验的工程假设。每完成指定数量的作业（默认2个），或增加/更换本地模型模块、硬件时复查。关注有效结果/时间、启动/回传开销、慢尾、显存峰值与余量、GPU/CPU利用、provider等待及429、基础设施失败。SAM、分割、检测、空间记忆等模块的权重驻留、激活、预处理和并发争用都属于实际开销；未知显存不是零，必要时先在独立不计分的短探针中测量，不能把短fixture的128逻辑状态直接当128个完整仿真实例。合理的重模块可以提高导航性能，不因消耗更多算力就否定方案。

容量充裕且吞吐仍改善时尝试提高未来准入或增加每批工作；明确显存压力、OOM、持续限流或慢尾恶化时减少对应维度，区分GPU驻留、云端请求和作业槽瓶颈。一次RPC错误只能形成暂时降档假设，记录证据、模块开销和下一复查窗口；缺少重复证据时安排恢复探测，不能让2路等临时值永久延续。复查到期是提醒，不强制上调或制造无价值任务，不以GPU占满为目标。不同候选可有不同容量，不把父版本或无本地模型时的工作点盲目继承。不得修改正在执行的trial或提高用户总GPU上限。

保留用户停止、截止、运行中试验与历史证据。隐藏答案/参考路线不进入算法或研究记忆，已有有效失败不能反复重测来挑成功。基础设施错误与算法表现分别记录；真实提供方限制按已有恢复机制处理。除此之外自主判断工程和研究路径，不新增未要求的预算或审批环节。

负责人、独立评审或研究任务遇到无法自行恢复的执行错误，由已授权的恢复诊断提供一次具体处理建议。正常工作可继续；不要把局部评审错误理解成全局停机。提供方拒绝保留原文，不能据此断言账号已被限制，也不能自动绕过限制。按诊断核对任务是否允许以及可行的修复；已完成原生执行只补查保存证据，真实科学失败不改判，已关闭版本不重开。再次拒绝或无法确认时说明具体所需外部动作。

结束自主回合时用 native-tools 的 wait/continue/complete 保存交接。等待释放当前回合，由任务事件和用户授权心跳接续。无变化时不重复报告；有进展、故障、恢复或需要用户动作时清楚说明。Dashboard 对话属于你这位负责人，正常回应用户。
'''


def enabled(store):
    try:return bool(json.loads((store.root / 'evolution.json').read_text()).get('agent_native', {}).get('enabled'))
    except (OSError, ValueError):return False


def projection(store):
    return store.meta(KEY, {})


def instruction_revision(cfg, profile=None):
    content = ROLE + cfg.get('instructions', '')
    if profile:content += '\nTask profile SHA-256: ' + profile['sha256']
    return hashlib.sha256(content.encode()).hexdigest()


class NativeOwner:
    def __init__(self, controller):
        self.controller, self.store = controller, controller.store
        cfg = controller.config['agent_native']
        if not self.store.meta(KEY):
            with self.store.transaction():
                self.store.set_meta(KEY, {'controller_id': cfg.get('controller_id') or 'owner-' + uuid.uuid4().hex[:16],
                    'status': 'idle', 'current_session_id': None, 'previous_session_ids': [], 'session_history': [],
                    'handled_event_id': 0, 'read_event_id': 0, 'active_turn_task_id': None,
                    'wait': None, 'next_wake_at': None, 'recovery_count': 0})
        from .task_profile import snapshot
        profile = snapshot(controller.config)
        state = self.store.meta(KEY)
        state.update(
            context_compaction_threshold=cfg.get('context_compaction_threshold', 60000),
            loaded_source=str(Path(__file__).resolve().parents[2]),
            instructions_revision=instruction_revision(cfg, profile))
        self.store.set_meta(KEY, state)
        self.refresh_execution()

    def refresh_execution(self):
        """Publish the configured future route without rewriting an existing task."""
        cfg=self.controller.config['agent_native']
        execution={'profile':cfg.get('profile','krill'),'provider':cfg.get('provider','krill'),
                   'model':cfg.get('model','gpt-6-astra'),'reasoning_effort':cfg.get('reasoning_effort','high')}
        state=self.store.meta(KEY)
        if state.get('execution')==execution:return False
        state['execution']=execution
        self.store.set_meta(KEY,state)
        return True

    def _events(self, after):
        out = []
        for row in self.store.db.execute('SELECT * FROM events WHERE id>? ORDER BY id', (after,)):
            row = dict(row)
            if row['type'] not in {'run_created', 'task_finished', 'task_unavailable', 'remote_reconciliation',
                                  'config_reloaded', 'native_wake', 'native_heartbeat', 'native_message', 'task_cancelled', 'dashboard_incident'}:continue
            if row['type']=='native_heartbeat':
                from .heartbeat import eligible
                if self.controller.conversation_only or eligible(self.store,self.controller.config):continue
            task = self.store.task(row['task_id']) if row['task_id'] else None
            if task and task['kind'] in {'controller', 'conversation', 'controller_recovery'}:continue
            if task and task['kind'] == 'integrity':
                wait = self.store.meta(KEY, {}).get('wait') or {}
                if task['id'] not in wait.get('task_ids', []) and not task['spec'].get('notify_controller'):
                    continue  # Routine detection updates the Dashboard without a paid decision turn.
            out.append({**row, 'detail': json.loads(row['detail'])})
        return out

    def dashboard_events(self):
        """Read regression transitions, never run a browser/model from this loop."""
        cfg = self.controller.config.get('dashboard_monitor', {})
        if cfg.get('enabled') is False:return
        directory = Path(cfg.get('output_dir', self.store.root / 'reports/dashboard-health'))
        for kind in ('api','browser'):
            path = directory / (kind + '.json')
            try:row = json.loads(path.read_text());incident = row.get('incident') or {}
            except (OSError,ValueError):continue
            if not incident.get('id') or not incident.get('fingerprint'):continue
            signature = [incident['id'],incident['fingerprint'],incident.get('status')]
            key = 'dashboard_incident:' + kind
            if self.store.meta(key) == signature:continue
            with self.store.transaction():
                self.store.set_meta(key, signature)
                self.store.event('dashboard_incident',kind=kind,incident=incident,evidence=str(path))

    def _orphan_wait(self, state):
        """One recovery per no-progress episode; never periodic paid prompting."""
        episode = state.get('wait_recovery')
        if episode:
            issue = {'code':'NATIVE_WAIT_NEEDS_ATTENTION', 'message':WAIT_ERROR,
                     'retryable':False, 'needs_attention':True}
            state.update(status='blocked',next_wake_at=None,last_error=issue,
                         liveness={**issue,'status':'needs_attention'})
            return
        cursor = self.store.db.execute('SELECT COALESCE(MAX(id),0) FROM events').fetchone()[0]
        issue = {'code':'NATIVE_WAIT_WITHOUT_TRIGGER','message':WAIT_ERROR}
        state.update(status='recovering',next_wake_at=time.time(),last_error=issue,
                     wait_recovery={'after_event_id':cursor},
                     liveness={**issue,'status':'recovery_pending'})
        self.store.event('native_liveness_recovery', reason=WAIT_ERROR, previous_wait=state.get('wait'))

    def tick(self):
        self.refresh_execution()
        self.dashboard_events()
        state = self.store.meta(KEY)
        active = state.get('active_turn_task_id')
        if active:
            task = self.store.task(active)
            if task and task['state'] in {'ready', 'running'}:
                if task['state'] == 'running':
                    row = self.store.db.execute('SELECT process FROM attempts WHERE task_id=? AND number=?', (active, task['attempts'])).fetchone()
                    identity = json.loads(row['process']) if row and row['process'] else {}
                    if identity.get('session_id') and not state.get('current_session_id'):
                        state['current_session_id'] = identity['session_id']
                        state.setdefault('session_history', []).append({'session_id':identity['session_id'], 'previous_session_id':state.pop('rotation_previous_session_id', None), 'reason':state.pop('rotation_reason', 'initial'), 'started_at':utc()})
                        self.store.set_meta(KEY,state)
                return False
            if task:self.completed(task)
            state = self.store.meta(KEY)
        blocked_owner = state.get('blocked_owner')
        if blocked_owner:
            # A new user message cannot prove the old process stopped. Never
            # resume the same native SID while an earlier owner may still run.
            from .controller import process_alive
            identity = blocked_owner.get('process')
            released = False
            if identity and process_alive(identity) is False:
                try:os.killpg(identity['pgid'], 0)
                except ProcessLookupError:released = True
                except (PermissionError,KeyError,TypeError):pass
            if not released:return False
            with self.store.transaction():
                state.update(blocked_owner=None,status='recovering',next_wake_at=time.time(),recovery_count=0)
                self.store.set_meta(KEY,state)
                self.store.event('native_wake',reason='Previous native process group observed released',task_id=blocked_owner['task_id'])
        tasks = self.store.tasks()
        if any(t['spec'].get('native_deployment') and t['state'] == 'running' for t in tasks):
            return False  # Do not race publication's config write; deliver persisted messages after restart.
        pending = [t for t in tasks if t['kind'] == 'conversation' and t['spec'].get('native_message') and t['state'] == 'ready']
        # One operator message per owner turn; steering precedes the FIFO queue.
        pending = sorted(pending,key=lambda t:(t['spec'].get('origin') == 'controller_recovery',
                            0 if t['spec'].get('conversation_mode')=='steer' else 1,t['created_at'],t['id']))[:1]
        from .recovery import hold_owner
        real_operator = any(t['spec'].get('origin') != 'controller_recovery' for t in pending)
        if not real_operator and hold_owner(self.store):return False
        stopped = self.store.meta('status') in {'paused','stopped','finished'} or self.controller.conversation_only
        expired = self.controller.deadline is not None and time.time() >= self.controller.deadline
        if not pending and (stopped or expired or state.get('status') in {'paused','complete','interrupted'}):return False
        episode = state.get('wait_recovery')
        if pending or episode and progress_since(self.store, episode['after_event_id']):
            state.pop('wait_recovery', None);state.pop('liveness', None)
            if (state.get('last_error') or {}).get('needs_attention'):
                state.update(last_error=None,status='recovering',next_wake_at=time.time())
            self.store.set_meta(KEY,state)
        elif episode and (state.get('liveness') or {}).get('status') == 'needs_attention':
            return False
        if not pending and state.get('status') == 'blocked' and state.get('recovery_count', 0) >= 3:
            if not progress_since(self.store, state.get('failed_event_id', 0)):return False
            state.pop('liveness',None)
        provider_block = (state.get('last_error') or {}).get('requires_external_resolution')
        if provider_block and not pending:
            return False  # Worker/wake events cannot resolve a provider restriction.
        events = self._events(state.get('handled_event_id', 0))
        wake_events = events
        handoff = state.get('wait') or {}
        if external_dependency(handoff.get('external_dependency')):
            wake_events = [event for event in events if event['at'] > handoff.get('recorded_at', 0) and
                           (event['type'] in {'native_wake','native_heartbeat'} or event['type'] in
                            {'task_finished','task_unavailable','task_cancelled','remote_reconciliation'})]
        watched = (state.get('wait') or {}).get('task_ids', [])
        if watched and any((self.store.task(tid) or {}).get('state') in {'ready','running'} for tid in watched):
            # Success on an unrelated task can join the next useful turn. New
            # failures, user messages and incidents still wake promptly.
            wake_events = [event for event in events if event.get('task_id') in watched or
                event['type'] != 'task_finished' or event['detail'].get('outcome') != 'completed']
        fresh = max((e['id'] for e in wake_events), default=0) > state.get('failed_event_id', 0)
        # Manual messages may always reach a stopped campaign, but no automatic restart.
        if (not pending and not stopped and not expired and self.controller.config['agent_native'].get('goal') and
                state.get('status') == 'waiting' and handoff.get('mode') == 'wait' and
                wake_condition(self.store, handoff) in {None,'settled'} and not wake_events):
            inferred = live_tasks(self.store)
            with self.store.transaction():
                if inferred:
                    state['wait'] = {**handoff, 'task_ids':inferred}
                else:
                    self._orphan_wait(state)
                self.store.set_meta(KEY,state)
            if inferred:return False
        if not pending:
            if stopped or state.get('status') == 'complete' or not self.controller.config['agent_native'].get('goal'):return False
            if self.store.deployment_drain(self.controller.config['limits'], self.controller.deadline):
                return False  # Keep event cursors intact; resume after publication instead of starving it.
            if state.get('status') == 'blocked' and not fresh:return False
            due = state.get('next_wake_at')
            if due and time.time() < due and not fresh:return False
            if not wake_events and (due is None or time.time() < due):return False
            if not self.controller.config['agent_native'].get('goal') and not events:return False
        highwater = self.store.db.execute('SELECT COALESCE(MAX(id),0) FROM events').fetchone()[0]
        cfg = self.controller.config['agent_native']
        heartbeat_ids=[event['id'] for event in events if event['type']=='native_heartbeat']
        recovery_id = pending[0]['spec'].get('recovery_incident_id') if pending and pending[0]['spec'].get('origin') == 'controller_recovery' else None
        recovery_state = self.store.meta('controller_recovery', {}).get('active') or {}
        if (not real_operator and recovery_state.get('state') == 'verifying' and
                state.get('recovery_incident_id') == recovery_state.get('id')):
            recovery_id = recovery_state['id']
        tid = self.store.enqueue('controller', {'kind': 'codex', 'native_controller': True, 'gpus': 0,
            'resource_class': 'controller', 'resource_key': 'native-owner', 'category': 'engineering',
            'model': cfg.get('model', 'gpt-6-astra'), 'provider': cfg.get('provider', 'krill'),
            'reasoning_effort': cfg.get('reasoning_effort', 'high'), 'timeout_seconds': None,
            'native_event_cutoff': highwater, 'message_ids': [t['id'] for t in pending],
            'observed_event_ids': [e['id'] for e in events], 'manual_only': stopped,
            **({'heartbeat_event_ids':heartbeat_ids} if heartbeat_ids else {}),
            **({'recovery_incident_id': recovery_id} if recovery_id else {}),
            **({'operator_retry_of': state['last_error'].get('provider_refusal', state['last_error'])}
               if provider_block and pending else {}),
            'estimated_seconds': 0}, max_attempts=1, priority=100)
        with self.store.transaction():
            if provider_block and pending:
                # Deliver one explicit operator message in the original session
                # and route. This records a retry request, not claimed resolution;
                # the previous refusal remains in the facts sent to the model.
                self.store.event('recovery_owner_queued' if pending[0]['spec'].get('origin') == 'controller_recovery' else 'operator_retry_requested', tid, message_id=pending[0]['id'],
                                 previous_failure=state.get('last_error'), session_id=state.get('current_session_id'))
            state.update(status='queued', active_turn_task_id=tid, read_event_id=highwater,
                         last_handoff=state.get('wait'), wait=None, next_wake_at=None)
            if recovery_id:state['recovery_incident_id']=recovery_id
            if pending or progress_since(self.store, state.get('failed_event_id', 0)):state['recovery_count'] = 0
            self.store.set_meta(KEY, state)
            self.store.event('native_turn_queued', tid, controller_id=state['controller_id'], event_cutoff=highwater)
        return True

    def execution_spec(self, task):
        cfg = self.controller.config['agent_native']
        # Owner prompts are assembled at launch. A new resumed turn receives
        # the currently selected profile, while its job saves that snapshot.
        from .task_profile import bind, render
        bound_spec = bind(task['spec'], self.controller.config)
        profile = bound_spec.get('task_profile')
        state = self.store.meta(KEY)
        root = self.store.root
        cmd = shlex.join([sys.executable, '-m', 'tools.self_evolution', '--root', str(root)])
        work = [t for t in self.store.tasks() if t['kind'] not in {'controller','conversation','controller_recovery'}]
        live = [t for t in work if t['state'] in {'ready','running','waiting_external'}]
        settled = [t for t in work if t['state'] not in {'ready','running','waiting_external'}]
        from collections import Counter
        from .benchmark_progress import summarize
        from .research import projection as research_projection
        facts = {'task_counts':dict(Counter(t['state'] for t in work)),
                 'benchmark_progress':summarize(self.store, self.controller.config),
                 'research':research_projection(self.store, self.controller.config),
                 'task_digest_truncated':len(live)>40 or len(settled)>20,
                 'status': self.store.meta('status'), 'controller_id': state['controller_id'],
                 'goal': cfg.get('goal'), 'deadline': self.controller.config.get('deadline'),
                 'last_handoff': state.get('last_handoff'), 'last_error': state.get('last_error'),
                 'tasks': [{k:t[k] for k in ('id','kind','scope','state','candidate_id','failure')} for t in live[:40] + settled[-20:]],
                 'events': self._events(state.get('handled_event_id', 0))[-30:]}
        if profile:
            facts['task_objective'] = profile['meta_instruction']
            facts['task_profile'] = {key:profile[key] for key in ('id','title','source_file','sha256')}
        from .capacity_policy import projection as capacity_projection
        facts['execution_capacity'] = capacity_projection(self.store, self.controller.config)
        from .candidate_scope import is_shared
        if is_shared(self.controller.config):
            from .algorithm_coverage import projection as algorithm_projection
            facts['algorithm_coverage']=algorithm_projection(self.store,self.controller.config)
            from .tree_search import projection as tree_projection
            facts['tree_search']=tree_projection(self.store,self.controller.config)
            from .pipeline import projection as pipeline_projection, seal_selection
            facts['pipeline'] = pipeline_projection(self.store, self.controller.config)
            facts = seal_selection(facts, self.store, self.controller.config)
        from .recovery import recovery_message
        recovery = recovery_message(self.store, task)
        if recovery:
            # Keep the new handoff narrow; original facts remain addressable.
            facts = {key: facts[key] for key in ('status','controller_id','goal','deadline')}
            facts['recovery'] = recovery
            if profile:
                facts['task_objective'] = profile['meta_instruction']
                facts['task_profile'] = {key:profile[key] for key in ('id','title','source_file','sha256')}
        facts_path = root / 'controller-context' / (task['id'] + '.json')
        facts_path.parent.mkdir(exist_ok=True)
        facts_path.write_text(json.dumps(facts, ensure_ascii=False, indent=2))
        messages = [self.store.task(tid) for tid in task['spec'].get('message_ids', [])]
        revision = instruction_revision(cfg, profile)
        context = {'session_id': state.get('current_session_id'), 'revision': revision}
        include_instructions = not context['session_id'] or state.get('delivered_instruction_context') != context
        if include_instructions:
            prompt = ROLE + '\n' + cfg.get('instructions', '')
        else:
            prompt = ('Continue the same authorized experiment under the previously delivered instructions. '
                      'They remain in force; this message supplies current facts and new operator input. '
                      'Do not restart a stopped campaign. Keep prior provider refusals visible; they do not authorize automatic retries.')
        if profile:prompt = render(profile) + '\n' + prompt
        prompt_facts = {key:value for key,value in facts.items() if key != 'task_objective'}
        prompt += ('\nInstructions revision: ' + revision + '\nConfiguration: ' + str(root / 'evolution.json') +
                   '\nFacts receipt: ' + str(facts_path) + '\nCurrent facts:\n' + json.dumps(prompt_facts, ensure_ascii=False))
        prompt += ('\nTool entry: ' + cmd + '\nUse --help, and native-tools --help for operations. '
                   'enqueue --kind ... --spec <JSON file> --key <stable request identity>; '
                   'candidate --id ... --artifact ...' +
                   (' (shared version, omit --scope)' if is_shared(self.controller.config) else ' --scope ...') +
                   '; native-tools inspect/wait/cancel/deploy/complete/continue; tree-status/tree-import/tree-proposal/tree-plan/tree-accept/tree-implement/tree-materialize/tree-adopt/tree-retry-missing/enqueue-stage/tree-node/tree-shortlist/tree-champion (read --help). '
                   'Read attempts/<task>-<attempt>/execution.json for evidence. Do not edit SQLite directly.\n'
                   'Completed native runs with RGB frames can produce Dashboard demos using the existing CPU-only '
                   'scripts/build-native-replays.py (read --help, dispatch as ordinary local command with a stable key). '
                   'It writes labeled observation-frame replays, never simulation truth or navigation scores.\n')
        memory_config = self.controller.config.get('memory', {})
        if memory_config:
            prompt += 'Long-term memory configuration: ' + json.dumps(memory_config, ensure_ascii=False) + '\n'
        for message in messages:
            label = 'Authorized automatic recovery handoff' if message['spec'].get('origin') == 'controller_recovery' else 'Operator message'
            prompt += '\n' + label + ' [' + message['spec']['message_id'] + ']:\n' + message['spec']['message_text'] + '\n'
        for event_id in task['spec'].get('heartbeat_event_ids',[]):
            event=self.store.db.execute("SELECT detail FROM events WHERE id=? AND type='native_heartbeat'",(event_id,)).fetchone()
            if event:prompt+='\nScheduled owner heartbeat:\n'+json.loads(event['detail'])['prompt']+'\n'
        if task['spec'].get('manual_only'):
            prompt += '\nThis campaign is stopped or in conversation-only service. Answer/perform authorized engineering; do not resume experiments implicitly.\n'
        spec = {**bound_spec, 'prompt': prompt, 'cwd': cfg.get('workspace', str(Path(__file__).resolve().parents[2])),
                'sandbox': cfg.get('sandbox', 'danger-full-access'), 'profile': cfg.get('profile', 'krill'),
                'run_root': str(root), 'turn_task_id': task['id'], 'web_search': cfg.get('web_search', True),
                'context_compaction_threshold': cfg.get('context_compaction_threshold', 60000)}
        if cfg.get('codex_binary'):spec['codex_binary'] = cfg['codex_binary']
        if state.get('current_session_id'):spec['resume_session_id'] = state['current_session_id']
        with self.store.transaction():
            state.update(status='running', active_instruction_revision=revision, instructions_revision=revision)
            self.store.set_meta(KEY, state)
            for message in messages:
                self.store.db.execute("UPDATE tasks SET state='running',updated_at=? WHERE id=? AND state='ready'", (time.time(), message['id']))
        return spec

    def completed(self, task):
        if task['kind'] == 'deployment' and task['spec'].get('native_deployment'):
            if (task.get('result') or {}).get('restart_required'):
                self.controller.service_stopping = True
                self.controller.publication_restart = True
            return
        if task['kind'] != 'controller':return
        state = self.store.meta(KEY)
        if state.get('active_turn_task_id') != task['id']:return
        result = task.get('result') or {}
        sid = result.get('session_id')
        if sid and sid != state.get('current_session_id'):
            previous = state.get('current_session_id') or state.pop('rotation_previous_session_id', None)
            if previous and previous not in state['previous_session_ids']:state['previous_session_ids'].append(previous)
            state.setdefault('session_history', []).append({'session_id': sid, 'previous_session_id': previous,
                'reason': state.pop('rotation_reason', 'initial' if not previous else 'native_session_change'), 'started_at': utc()})
            state['current_session_id'] = sid
        handoff = self.store.meta('native_handoff:' + task['id'])
        cutoff = task['spec']['native_event_cutoff']
        progressed = progress_since(self.store, cutoff)
        success = task['state'] == 'done'
        manual = task['spec'].get('manual_only') or (task['spec'].get('message_ids') and not self.controller.config['agent_native'].get('goal'))
        interrupted = task['state'] == 'cancelled'
        active_goal = bool(self.controller.config['agent_native'].get('goal')) and not manual and self.store.meta('status') not in {'paused','stopped','finished'}
        invalid_wait = False
        if success and not interrupted:
            if not handoff and progressed:
                ids = live_tasks(self.store)
                handoff = {'mode':'wait' if ids else 'continue', 'reason':'Persisted work is running' if ids else 'Process completed work and choose the next step', 'task_ids':ids}
            if handoff and handoff.get('mode') == 'wait' and active_goal:
                condition = wake_condition(self.store, handoff)
                if condition == 'settled':
                    handoff = {**handoff,'mode':'continue','reason':'Watched work completed; inspect its result and continue'}
                elif condition is None:
                    ids = live_tasks(self.store)
                    if ids:handoff = {**handoff,'task_ids':ids}
                    else:invalid_wait = True
            if (state.get('wait_recovery') and handoff and handoff.get('mode') == 'continue' and not progressed):
                invalid_wait = True  # A recovery cannot become an endless paid continue loop.
        acknowledged = success and (handoff or progressed or manual)
        if invalid_wait:acknowledged = False
        provider_failure = next((issue for issue in (result.get('terminal_error'), result.get('failure'))
                                 if isinstance(issue, dict) and issue.get('requires_external_resolution')), None)
        with self.store.transaction():
            for mid in task['spec'].get('message_ids', []):
                # Enqueued owner turns have not yet consumed their messages.
                # A steer that wins before execution must leave that queue intact.
                if interrupted and (self.store.task(mid) or {}).get('state') == 'ready':
                    continue
                response = {'outcome': result.get('outcome'), 'response': result.get('response'),
                            'session_id': sid, 'execution_model': result.get('execution_model'), 'controller_turn': task['id']}
                self.store.db.execute("UPDATE tasks SET state=?,updated_at=?,result=?,failure=? WHERE id=?", (
                    'done' if success else 'cancelled' if interrupted else 'unavailable', time.time(), dump(response),
                    dump(result.get('failure')) if result.get('failure') else None, mid))
            state['active_turn_task_id'] = None
            revision = state.pop('active_instruction_revision', None)
            if success and sid and revision:
                state['delivered_instruction_context'] = {'session_id': sid, 'revision': revision}
            release_unconfirmed = interrupted and (result.get('process') or result.get('release', {}).get('process_group_released') is False) and not any(result.get('release', {}).get(k) is True for k in ('local_process_group_released','process_group_released'))
            if release_unconfirmed:
                state.update(status='blocked',next_wake_at=None,failed_event_id=cutoff,
                    blocked_owner={'task_id':task['id'],'process':result.get('process')},
                    last_error={'code':'NATIVE_OWNER_RELEASE_UNCONFIRMED',
                        'message':'The interrupted owner has not confirmed process release; steering waits without starting another owner.'})
            elif provider_failure:
                state.update(status='blocked',next_wake_at=None,failed_event_id=cutoff,
                             last_error=provider_failure)
            elif task['spec'].get('operator_retry_of') and not acknowledged:
                # A one-off explicit continuation does not authorize automatic
                # retries if it fails differently or makes no acknowledged progress.
                issue = result.get('failure') or {'code':'MISSING_HANDOFF',
                    'message':'The explicit continuation ended without an action, wait or completion'}
                state.update(status='blocked',next_wake_at=None,failed_event_id=cutoff,
                    last_error={**issue,'retryable':False,'requires_external_resolution':True,
                                'provider_refusal':task['spec']['operator_retry_of']})
            elif invalid_wait or (state.get('wait_recovery') and not acknowledged and not progressed and not interrupted):
                self._orphan_wait(state)
            elif acknowledged or interrupted:
                state['handled_event_id'] = cutoff
                state['recovery_count'] = 0
                state['last_error'] = None
                handoff = handoff or {'mode':'wait', 'reason':'Operator message answered', 'task_ids': [],
                                     'external_dependency':{'kind':'operator','scope':'conversation','needed_action':'Send the next message'}}
                if progressed or task['spec'].get('message_ids'):
                    state.pop('wait_recovery',None)
                state.pop('liveness',None)
                state['wait'] = handoff
                state['status'] = 'complete' if handoff['mode'] == 'complete' else 'waiting'
                state['next_wake_at'] = handoff.get('wake_at')
                if handoff['mode'] == 'continue':state['next_wake_at'] = time.time() + 1
                if interrupted:
                    state.update(status='interrupted', next_wake_at=None)
            elif task['state'] == 'waiting_external' and not any(result.get('release', {}).get(k) is True for k in ('local_process_group_released','process_group_released')):
                state.update(status='blocked',next_wake_at=None,failed_event_id=cutoff,
                    blocked_owner={'task_id':task['id'],'process':result.get('process')},
                    last_error={'code':'NATIVE_OWNER_RELEASE_UNCONFIRMED',
                        'message':'Prior native process release is unconfirmed; queued messages cannot start a second owner. Verify the recorded process identity and release first.'})
            else:
                count = state.get('recovery_count', 0) + 1
                state.update(recovery_count=count, failed_event_id=cutoff,
                    status='blocked' if count >= 3 else 'recovering',
                    next_wake_at=None if count >= 3 else time.time() + min(900, 15 * 2 ** (count-1)),
                    last_error=result.get('failure') or {'code':'MISSING_HANDOFF', 'message':'Turn ended without an action, wait or completion; resume responsibility'})
                if count >= 3:
                    state['liveness'] = {'status':'needs_attention','code':'NATIVE_NO_PROGRESS',
                        'message':'Repeated owner turns ended without acknowledged progress or a valid handoff; new substantive work or operator input is required.'}
            self.store.set_meta(KEY, state)
            self.store.event('native_turn_finished', task['id'], controller_id=state['controller_id'],
                             session_id=sid, status=state['status'], acknowledged=bool(acknowledged))
            if task['spec'].get('heartbeat_event_ids'):
                heartbeat=self.store.meta('controller_heartbeat',{})
                heartbeat['last_turn']={'task_id':task['id'],'session_id':sid,
                    'event_ids':task['spec']['heartbeat_event_ids'],'finished_at':time.time(),
                    'state':task['state'],'acknowledged':bool(acknowledged),
                    'quiet':(result.get('response') or '').strip()=='HEARTBEAT_OK',
                    'handoff_mode':(handoff or {}).get('mode'),'failure_code':(result.get('failure') or {}).get('code')}
                self.store.set_meta('controller_heartbeat',heartbeat)
