import {admissionFact} from './coverage-facts.mjs';
export const finite = value => typeof value === 'number' && Number.isFinite(value);
export const number = value => finite(value) ? value.toLocaleString('zh-CN', {maximumFractionDigits: 2}) : '未知';
export const percent = value => finite(value) ? `${(value * 100).toFixed(1)}%` : '待测';
export const text = value => value == null ? '—' : typeof value === 'string' ? value : JSON.stringify(value);
export const rows = value => Array.isArray(value) ? value : [];
export const terminal = new Set(['done', 'succeeded', 'failed', 'skipped', 'cancelled', 'completed', 'unavailable']);

export const smokeLabels = {pending: '待运行', running: '执行中', runtime_check:'可运行回执检查',cancelled:'已取消',codex_check: 'Codex 正在检查', passed: '通过', failed: '失败', uncertain: '证据不足', unavailable: '暂不可用'};
export const smokeCheckLabels = {observation: '画面 / 观测', model: '主模型接入', tools: '工具调用', action: '动作执行', memory: '空间记忆', evaluator: '评测器接入', stop_release: '停止 / 资源释放'};

/** The controller projects the planned scopes; a model score is never an admission verdict. */
export function smokeChecks(snapshot) {
  return rows(snapshot.smoke_checks).filter(item => item && typeof item === 'object').map(item => {
    let state = Object.hasOwn(smokeLabels, item.state) ? item.state : 'uncertain';
    if (state === 'passed' && item.verdict !== 'pass') state = 'uncertain';
    return {...item, state};
  });
}

export function smokeCheckDetail(value) {
  const status = value && typeof value === 'object' ? value.status : value;
  const label = status === true || status === 'pass' || status === 'passed' ? '通过'
    : status === false || status === 'fail' || status === 'failed' ? '失败'
      : status === 'not_applicable' || status === 'n/a' ? '不适用' : '未确认';
  return {label, summary: value && typeof value === 'object' ? value.summary || value.reason || null : null};
}

export function summary(snapshot) {
  const tasks = rows(snapshot.tasks), usage = rows(snapshot.usage);
  const knownCosts = usage.map(row => row.known_cost_cny ?? row.cost_cny).filter(finite);
  return {
    total: tasks.length, finished: tasks.filter(task => terminal.has(task.state)).length,
    blocked: tasks.filter(task => ['blocked', 'waiting_external'].includes(task.state)).length,
    running: tasks.filter(task => task.state === 'running').length,
    knownCost: knownCosts.length ? knownCosts.reduce((sum, value) => sum + value, 0) : null,
    unknownCostRows: usage.filter(row => !finite(row.cost_cny)).length,
  };
}

export function pollDelay(snapshot) {
  return ['completed', 'stopped', 'cancelled', 'failed', 'closed', 'finished'].includes(snapshot?.run?.status) ? 60000 : 15000;
}

/** Produce a forest without dropping orphan or cyclic evidence. */
export function candidateForest(candidates) {
  const items = rows(candidates), byId = new Map(items.map(item => [item.id, item]));
  const children = new Map(), roots = [];
  for (const item of items) {
    if (!item.parent_id || !byId.has(item.parent_id) || item.parent_id === item.id) roots.push(item);
    else { if (!children.has(item.parent_id)) children.set(item.parent_id, []); children.get(item.parent_id).push(item); }
  }
  const visited = new Set();
  const visit = (item, ancestors = new Set()) => {
    visited.add(item.id);
    const next = new Set([...ancestors, item.id]);
    return {item, orphan: Boolean(item.parent_id && !byId.has(item.parent_id)),
      cycle: item.parent_id === item.id || (children.get(item.id) || []).some(child => next.has(child.id)),
      children: (children.get(item.id) || []).filter(child => !next.has(child.id)).map(child => visit(child, next))};
  };
  const forest = roots.map(item => visit(item));
  for (const item of items) if (!visited.has(item.id)) forest.push(visit(item));
  return forest;
}

/** Latest receipts for the declared baselines, with all superseded evidence retained. */
export function smokePresentation(snapshot) {
  const all = smokeChecks(snapshot), baselineIds = new Set(rows(snapshot.comparisons).map(row => row.baseline_id).filter(Boolean));
  if(snapshot.algorithm_coverage?.mode==='shared'){
    const coverage=snapshot.algorithm_coverage,baseline=coverage.baseline||coverage.current;
    const current=rows(baseline?.scopes).map(row=>admissionFact(snapshot,coverage.baseline_candidate_id,row.scope,row.model));
    const candidates=rows(snapshot.tree_search?.nodes).filter(node=>node.candidate_id!==coverage.baseline_candidate_id);
    const candidateChecks=candidates.flatMap(node=>rows(node.coverage?.scopes).map(row=>admissionFact(snapshot,node.candidate_id,row.scope,row.model)));
    if(!candidateChecks.length&&coverage.current_candidate_id!==coverage.baseline_candidate_id)candidateChecks.push(...rows(coverage.current?.scopes).map(row=>admissionFact(snapshot,coverage.current_candidate_id,row.scope,row.model)));
    const shown=new Set([...current,...candidateChecks].map(row=>row.task_id));
    return {current,candidateChecks,history:all.filter(row=>!shown.has(row.task_id)),declared:true};
  }
  const latest = items => {
    const byScope = new Map();
    items.forEach((item,index) => {
      const key = item.scope || item.benchmark ? JSON.stringify([item.scope || item.benchmark,item.model]) : `unscoped:${item.task_id || index}`;
      const previous = byScope.get(key);
      const at = Date.parse(item.updated_at), before = Date.parse(previous?.updated_at);
      if (!previous || !Number.isFinite(before) || (Number.isFinite(at) && at >= before)) byScope.set(key,item);
    });
    return [...byScope.values()];
  };
  const declared = baselineIds.size > 0;
  const current = latest(declared ? all.filter(item => baselineIds.has(item.candidate_id)) : all);
  const activeIds = new Set(rows(snapshot.candidates).filter(c => c.status === 'active' && !baselineIds.has(c.id)).map(c=>c.id));
  const candidateChecks = declared ? latest(all.filter(item=>activeIds.has(item.candidate_id))) : [];
  const shown = new Set([...current,...candidateChecks]);
  return {current,candidateChecks,history:all.filter(item=>!shown.has(item)),declared};
}
