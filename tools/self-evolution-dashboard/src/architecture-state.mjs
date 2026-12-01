/** Read-only architecture activity derived from published receipts, never from the diagram. */
import {buildControllerRecovery} from './controller-recovery-state.mjs';
import {buildControllerResearch} from './controller-research-state.mjs';
const rows = value => Array.isArray(value) ? value : [];
const running = value => ['running', 'executing', 'in_progress'].includes(String(value || '').toLowerCase());
const waiting = value => ['ready', 'queued', 'waiting', 'waiting_external', 'pending'].includes(String(value || '').toLowerCase());
const finished = value => ['done', 'completed', 'succeeded'].includes(String(value || '').toLowerCase());
const engineeringKinds = new Set(['proposal', 'repair', 'development', 'deployment']);
const nativeKinds = new Set(['smoke', 'evaluate']);
export const architectureStatusLabels = {
  active: '运行中', recent: '近期活动', ready: '已连接', waiting: '等待', unknown: '待核验', unavailable: '暂不可用',
};

export function architectureInstant(value) {
  if (value == null || value === '') return null;
  const n = typeof value === 'number' ? (value < 1e12 ? value * 1000 : value) : Date.parse(value);
  return Number.isFinite(n) ? n : null;
}
const latest = values => values.map(architectureInstant).filter(value => value !== null).sort((a, b) => b - a)[0] ?? null;
const taskTarget = task => task.target || task.spec?.target || task.artifact_target || null;

export function buildArchitectureState(snapshot = {}, {nowMs = Date.now(), freshnessMs = 180_000, recentMs = 900_000} = {}) {
  const fresh = value => {
    const at = architectureInstant(value);
    return at !== null && nowMs - at >= -30_000 && nowMs - at <= freshnessMs;
  };
  const recent = value => {
    const at = architectureInstant(value);
    return at !== null && nowMs - at >= -30_000 && nowMs - at <= recentMs;
  };
  // generated_at is the latest experiment event, not a process heartbeat. Only a
  // projection publication observation can establish that a long-running task is current.
  const observedAt = snapshot.projection_observed_at || snapshot.dashboard?.projection_observed_at || snapshot.observed_at;
  const projectionFresh = fresh(observedAt);
  const tasks = rows(snapshot.tasks);
  const taskMap = new Map(tasks.map(task => [task.id, task]));
  const events = rows(snapshot.events);
  const controller = snapshot.native_controller || snapshot.conversation?.controller || {};
  const activeTurn = taskMap.get(controller.active_turn_task_id);
  const allWorkers = [...rows(snapshot.dashboard?.workers), ...rows(snapshot.workers)];
  const workers = [...new Map(allWorkers.map(worker => [worker.id || worker.worker_id || worker.task_id, worker])).values()];
  const workerKind = worker => worker.kind || taskMap.get(worker.task_id)?.kind;
  const isWorkerRunning = worker => {
    if (worker.ended_at || worker.terminal === true) return false;
    const schedulerState = worker.scheduler_state || (worker.job_id ? worker.status : null);
    if (schedulerState) return running(schedulerState) && fresh(worker.scheduler_observed_at || worker.last_seen);
    return projectionFresh && running(worker.state || worker.status);
  };
  const activeWorkers = workers.filter(worker => workerKind(worker) !== 'controller' && isWorkerRunning(worker));
  const nativeWorkers = workers.filter(worker => nativeKinds.has(workerKind(worker)));
  const activeNative = nativeWorkers.filter(isWorkerRunning);
  const pendingTasks = tasks.filter(task => waiting(task.state) && !['controller', 'conversation', 'integrity'].includes(task.kind));
  const liveTasks = tasks.filter(task => running(task.state) && !['controller', 'conversation', 'integrity'].includes(task.kind));
  const nativePending = tasks.filter(task => nativeKinds.has(task.kind) && waiting(task.state));
  const connected = typeof snapshot.controller_health?.connected === 'boolean' ? snapshot.controller_health.connected
    : snapshot.conversation?.service_connected === true || snapshot.operations?.summary?.controller_connected === true;
  const controllerRunning = connected && projectionFresh && running(controller.status) && running(activeTurn?.state);
  const lastTurnAt = latest(tasks.filter(task => task.kind === 'controller' && finished(task.state)).map(task => task.updated_at));
  const controllerState = controllerRunning ? 'active' : controller.status === 'blocked' ? 'unavailable'
    : waiting(controller.status) && projectionFresh ? 'waiting'
    : recent(lastTurnAt) ? 'recent' : connected && projectionFresh ? 'ready' : 'unknown';
  const messages = rows(snapshot.conversation?.messages);
  const pendingMessages = messages.filter(message => waiting(message.status));
  const lastMessageAt = latest(messages.map(message => message.updated_at || message.created_at));
  const conversationState = pendingMessages.length ? 'waiting' : recent(lastMessageAt) ? 'recent' : connected && projectionFresh ? 'ready' : 'unknown';

  const memory = snapshot.memory || {};
  const memoryAt = memory.generated_at;
  const semanticCall = ['retain', 'recall', 'reflect'].includes(memory.calls?.last_action);
  const memoryRecent = semanticCall && recent(memory.calls?.last_at);
  const memoryState = memory.service?.available === false ? 'unavailable' : memoryRecent ? 'recent'
    : memory.service?.available === true && fresh(memoryAt) ? 'ready' : 'unknown';
  const memoryCount = rows(memory.banks).reduce((count, bank) => count + (Number(bank.submitted_events) || 0), 0);
  const memoryAction = {retain: '保存经验', recall: '检索经验', reflect: '综合经验'}[memory.calls?.last_action];
  const engineering = tasks.filter(task => engineeringKinds.has(task.kind));
  const activeEngineering = engineering.filter(task => projectionFresh && running(task.state));
  const lastEngineering = latest(engineering.filter(task => finished(task.state)).map(task => task.updated_at));
  const codeState = activeEngineering.length ? 'active' : recent(lastEngineering) ? 'recent'
    : engineering.some(task => waiting(task.state)) ? 'waiting' : 'waiting';
  const latestNative = latest(nativeWorkers.map(worker => worker.ended_at));
  const lastExecution = latest(workers.filter(worker => workerKind(worker) !== 'controller').map(worker => worker.ended_at));
  const executorState = activeWorkers.length || projectionFresh && liveTasks.length ? 'active'
    : recent(lastExecution) ? 'recent' : pendingTasks.length && projectionFresh ? 'waiting' : connected && projectionFresh ? 'ready' : 'unknown';
  const workerState = activeWorkers.length ? 'active' : recent(lastExecution) ? 'recent'
    : pendingTasks.length && projectionFresh ? 'waiting' : 'unknown';
  const dshState = activeNative.length ? 'active' : recent(latestNative) ? 'recent'
    : nativePending.length && projectionFresh ? 'waiting' : 'unknown';
  const evaluations = rows(snapshot.dashboard?.evaluations).length ? rows(snapshot.dashboard.evaluations)
    : rows(snapshot.development?.groups).flatMap(group => rows(group.rows).map(row => row.source).filter(Boolean));
  const evaluationAt = latest(evaluations.map(row => row.created_at || row.at));
  const validCount = Number.isFinite(snapshot.progress?.valid) ? snapshot.progress.valid : evaluations.length ? evaluations.filter(row => row.valid === true).length
    : rows(snapshot.results).reduce((count, row) => count + (Number(row.valid) || 0), 0);
  const evaluatorState = recent(evaluationAt) ? 'recent' : activeNative.length || nativePending.length ? 'waiting' : 'unknown';
  const factAt = latest([snapshot.generated_at, ...events.map(event => event.at)]);
  const factsState = recent(factAt) ? 'recent' : projectionFresh ? 'ready' : 'unknown';
  const models = [...new Set(activeNative.map(worker => worker.model || taskMap.get(worker.task_id)?.model).filter(Boolean))];
  const recovery=buildControllerRecovery(snapshot,{nowMs,freshnessMs,recentMs});
  const research=buildControllerResearch(snapshot,{nowMs,freshnessMs,recentMs});
  const modelLabel = models.length ? models.join(' / ') : rows(snapshot.run?.models).join(' / ') || '模型待回执';

  const node = (id, title, subtitle, state, status, evidence, tab) => ({id, title, subtitle, state, status, evidence, tab});
  const nodes = [
    node('user', '用户 / Dashboard', '同一负责人持续对话', conversationState,
      pendingMessages.length ? `${pendingMessages.length} 条消息等待处理` : architectureStatusLabels[conversationState],
      pendingMessages.length ? '消息已进入同一任务表，等待 controller 处理。' : '对话入口连接当前 controller 身份及持续会话。', 'oversight'),
    node('controller', 'Codex Controller', controller.execution?.model || '原生持续会话', controllerState,
      controllerRunning ? '正在执行负责人 turn' : architectureStatusLabels[controllerState],
      controllerRunning ? `已观测运行任务 ${activeTurn.id}；推进实验进度、调度执行、编码与修复。方案评审由独立研究会话负责。` : controllerState === 'waiting'
        ? '已登记等待条件；后台作业可以继续执行。' : '状态来自负责人会话与任务记录；缺少新鲜运行证据时不点亮。', 'codex'),
    node('memory', 'Hindsight', '外层长期经验', memoryState,
      memoryRecent ? `近期${memoryAction}` : memoryState === 'ready' ? `服务可用 · ${memoryCount} 条经验已提交` : architectureStatusLabels[memoryState],
      memoryRecent ? `最近一次${memoryAction}有调用回执；不表示此刻仍在调用。` : '服务健康与经验提交有独立记录；服务在线不表示正在检索。', 'reports'),
    node('code', '代码与运行环境', 'DSH 与编排双对象进化', codeState,
      activeEngineering.length ? `${activeEngineering.length} 项工程执行中` : recent(lastEngineering) ? '近期完成工程任务' : '等待工程任务',
      '状态来自 proposal / repair / development / deployment 任务；负责人在运行并不自动等于正在改代码。', 'evolution'),
    node('executor', '薄执行底座', '派发 · 唤醒 · 发布 · 回收', executorState,
      executorState === 'active' ? `${activeWorkers.length || liveTasks.length} 项工作执行中` : architectureStatusLabels[executorState],
      '确定性执行代码处理已登记任务、生命周期和资源释放；实验决策由 Codex 负责。', 'workers'),
    node('worker', '通用 Worker', '工程 / 原生评测实例', workerState,
      activeWorkers.length ? `${activeWorkers.length} 个实例运行中` : pendingTasks.length && projectionFresh ? `${pendingTasks.length} 项等待执行` : architectureStatusLabels[workerState],
      '远端作业以最近的调度观测为准；历史 RUNNING 或本地任务状态不覆盖已经终态的作业。', 'workers'),
    node('facts', '任务与事实投影', '一张任务表 · 同源报告', factsState,
      `${tasks.length} 项任务 · ${validCount} 条有效测量`,
      '任务、结果、版本和用量回到同一事实来源；最近记录与持续写入分开显示。', 'reports'),
    node('evaluator', '外层评测', '独立评分 · 固定条件', evaluatorState,
      recent(evaluationAt) ? '近期收到评分回执' : activeNative.length ? '等待新执行结果' : architectureStatusLabels[evaluatorState],
      '评分回执记录已经完成的测量。原生作业运行不表示评分器此刻正在计算。', 'metrics'),
    node('dsh', 'DSH + ClawSpine', modelLabel, dshState,
      activeNative.length ? `${activeNative.length} 个原生作业运行中` : architectureStatusLabels[dshState],
      '被测模型自主感知、规划和执行，持有自己的空间记忆。作业运行状态不代表模型此刻正在生成 token。', 'demos'),
    node('recovery','恢复 Codex',recovery.executionLabel||'故障诊断 · 恢复验证',recovery.visual,recovery.label,[recovery.executionLabel,recovery.summary].filter(Boolean).join('。'),'codex'),
    node('research','方案评审 Codex',research.executionLabel||'独立会话 · 评审与新方案',research.visual,research.label,research.summary,'codex'),
  ];
  const edge = (id, state, evidence) => ({id, state, evidence});
  const edges = [
    edge('user-controller', conversationState === 'recent' ? 'recent' : pendingMessages.length ? 'waiting' : 'unknown', '用户消息与同一会话的回执'),
    edge('controller-memory', memoryRecent ? 'recent' : 'unknown', '只依据 retain / recall / reflect 调用回执'),
    edge('controller-code', activeEngineering.length ? 'active' : recent(lastEngineering) ? 'recent' : 'unknown', '已登记的工程工作'),
    edge('controller-executor', controllerRunning ? 'active' : 'unknown', '负责人当前执行 turn；不表示每条指令均被追踪'),
    edge('executor-worker', activeWorkers.length ? 'active' : workerState === 'recent' ? 'recent' : 'unknown', '已观测执行中的 worker'),
    edge('worker-dsh', activeNative.length ? 'active' : dshState === 'recent' ? 'recent' : 'unknown', '已观测原生评测作业，非逐 token / 逐动作监测'),
    edge('dsh-evaluator', evaluatorState === 'recent' ? 'recent' : 'unknown', '原生结果对应的评分回执'),
    edge('evaluator-facts', evaluatorState === 'recent' ? 'recent' : 'unknown', '已落盘的评分事实'),
    edge('code-facts', recent(lastEngineering) ? 'recent' : 'unknown', '工程任务完成记录'),
    edge('facts-controller', recent(lastTurnAt) ? 'recent' : 'unknown', '最近结束的负责人 turn；不假定全部事件已经处理'),
    edge('facts-recovery',recovery.diagnosing?'active':recovery.recent?'recent':'unknown','恢复会话依据已记录故障与任务事实进行诊断。'),
    edge('recovery-controller',recovery.verifying?'waiting':recovery.recent?'recent':'unknown','恢复措施已经执行，等待负责人推进证据；正常待命不调用模型。'),
    edge('facts-research',research.active?'active':research.recent?'recent':'unknown','独立研究任务结合全局历史事实进行方案评审。'),
    edge('memory-research',research.memoryRecent?'recent':'unknown','仅研究角色的真实记忆调用回执点亮；配置不证明检索。'),
    edge('research-controller',research.recent?'recent':'unknown','已返回的方案建议交给主 Controller 推进执行。'),
  ];
  const targets = ['dsh', 'orchestrator'].map(target => {
    const targetTasks = engineering.filter(task => taskTarget(task) === target);
    const active = projectionFresh && targetTasks.some(task => running(task.state));
    const last = latest(targetTasks.filter(task => finished(task.state)).map(task => task.updated_at));
    const versions = rows(snapshot.candidates).filter(candidate => (candidate.target || (candidate.scope ? 'dsh' : null)) === target).length;
    return {id: target, label: target === 'dsh' ? 'DSH 能力' : '编排系统', state: active ? 'active' : recent(last) ? 'recent' : 'waiting',
      detail: active ? '新版本开发中' : recent(last) ? '近期完成改动' : target === 'dsh' && versions ? `${versions} 个登记版本` : target === 'orchestrator' && controller.loaded_source ? '运行版本已加载' : '等待版本记录'};
  });
  return {nodes, edges, targets, activeNative: activeNative.length, activeWorkers: activeWorkers.length,
    projectionFresh, observedAt: observedAt || null, factAt, memoryCount,recovery,research};
}
