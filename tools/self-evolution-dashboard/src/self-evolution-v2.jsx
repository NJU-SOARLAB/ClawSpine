import React, {useEffect, useState} from 'react';
import {candidateForest, finite, number, percent, pollDelay, rows, smokeChecks, smokePresentation, smokeCheckDetail, smokeCheckLabels, smokeLabels, summary, text} from './self-evolution-v2-view.mjs';
import {dashboardTabs, dashboardTab, tabTitles, archiveUrl} from './self-evolution-v2-navigation.mjs';
import {CostPanel, DevelopmentPanel, MediaPanel, SessionsPanel, ReportsPanel, IntegrityPanel, UsageCharts, ResourcePanel, MetricDetails, resourceCost} from './self-evolution-v2-panels.jsx';
import './self-evolution-v2.css';

const time = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', {hour12: false}) : '未知';
const labels = {done: '已结束', waiting_external: '需外部介入', queued: '待运行', pending: '待运行', ready: '待运行', running: '运行中', succeeded: '已完成', completed: '已完成', failed: '失败', blocked: '需介入', skipped: '已跳过', cancelled: '已取消', unavailable: '暂不可用', retrying: '等待重试'};
function State({value}) { return <span className={'pill ' + (['blocked', 'waiting_external', 'failed', 'unavailable'].includes(value) ? 'amber' : '')}>{labels[value] || value || '未知'}</span>; }
function Empty({children}) { return <p className="subtle">{children}</p>; }
function Json({value}) { return <pre className="v2-json">{text(value)}</pre>; }
function EvidencePath({label, value}) {
  const [copied, setCopied] = useState(false), [error, setError] = useState(false);
  if (typeof value !== 'string' || !value) return null;
  const copy = async () => {
    try { await navigator.clipboard.writeText(value); setCopied(true); setError(false); }
    catch { setError(true); }
  };
  return <div className="v2-evidence-path"><span>{label}</span><code>{value}</code><button type="button" onClick={copy} aria-label={'复制' + label}>{copied ? '已复制' : '复制'}</button>{error && <small role="status">可选中文件路径手动复制。</small>}</div>;
}
function SmokeTable({checks}) {
  return <div className="table-wrap"><table className="v2-smoke-table"><thead><tr><th>Benchmark / 范围</th><th>被测模型 / 候选</th><th>冒烟状态</th><th>对应基线</th><th>检查结论与证据</th><th>更新</th></tr></thead><tbody>{checks.map((item, index) => <tr key={[item.task_id, text(item.scope), item.model, index].join(':')} data-smoke-state={item.state}>
      <td><strong>{text(item.benchmark || item.scope)}</strong>{item.benchmark && <small>{text(item.scope)}</small>}<small>{item.task_id || '计划中 · 尚未入表'}</small></td>
      <td>{item.model || '未配置'}<small>{item.candidate_id || '候选待定'}</small></td>
      <td><span className={'pill v2-smoke-state v2-smoke-' + item.state}>{smokeLabels[item.state]}</span></td>
      <td>{item.blocks_baseline === true ? '等待此项通过' : item.blocks_baseline === false ? (item.state === 'passed' ? '已放行' : '此项不阻止基线') : '放行状态未知'}</td>
      <td className="v2-smoke-detail"><p>{item.summary || '尚无检查回执。'}</p><details><summary>查看接入检查与证据</summary><div className="v2-smoke-checks">{Object.entries(item.contract==='runtime-runnability-v1'?{binding:'条件与版本绑定',native_execution:'原生执行回执',observation:'观测数据',evaluator:'评分回执',release:'资源释放'}:smokeCheckLabels).map(([key, label]) => {
        const detail = smokeCheckDetail(item.checks?.[key]);
        return <div key={key}><span>{label}</span><strong>{detail.label}</strong>{detail.summary && <small>{text(detail.summary)}</small>}</div>;
      })}</div>{item.checker==='native_receipts'?<p>原生回执检查 · 无模型审阅会话</p>:<dl className="v2-smoke-reviewer"><dt>外层检查者</dt><dd>{item.reviewer?.model || '待检查'}{item.reviewer?.provider && ' / ' + item.reviewer.provider}</dd><dt>检查会话</dt><dd><code>{item.reviewer?.session_id || '尚无会话'}</code></dd></dl>}
        <EvidencePath label="前画面" value={item.evidence?.before?.path}/><EvidencePath label="后画面" value={item.evidence?.after?.path}/><EvidencePath label="证据包" value={item.evidence?.bundle_file}/><EvidencePath label="检查记录" value={item.evidence?.review_file}/>
        {!item.evidence && <p className="subtle">尚无证据文件。</p>}
      </details></td><td>{time(item.updated_at)}</td>
    </tr>)}</tbody></table></div>;
}
function SmokePanel({snapshot}) {
  const {current:checks,candidateChecks,history,declared}=smokePresentation(snapshot), passed=checks.filter(item=>item.state==='passed').length;
  return <section className={'panel v2-smoke-panel'+(snapshot.stage?.id==='smoke'?' v2-smoke-active':'')} id="smoke">
    <div className="section-head"><h3>基线前冒烟测试</h3><span className="pill">{passed} / {checks.length} 项通过</span></div>
    <p className="subtle">{declared ? '当前声明基线 · 使用后端绑定的接入回执。' : '历史接入记录。'}可运行检查核对绑定、原生执行、观测、评分与释放。导航成功与记忆检索质量属于评测诊断；历史模型审阅结论仍按原记录保留。冒烟结果不计入导航成功率。</p>
    {checks.length ? <SmokeTable checks={checks}/> : <Empty>当前投影尚无冒烟计划或记录；不代表已通过。</Empty>}
    {candidateChecks.length > 0 && <details className="v2-smoke-history"><summary>其他当前候选的冒烟 · {candidateChecks.filter(item=>item.state==='passed').length} / {candidateChecks.length} 项通过 · {candidateChecks.filter(item=>item.state!=='passed').map(item=>smokeLabels[item.state]).join('、')}</summary><p className="subtle">候选检查与已声明基线的放行状态分别展示。</p><SmokeTable checks={candidateChecks}/></details>}
    {history.length > 0 && <details className="v2-smoke-history"><summary>历史冒烟记录 · {history.length} 条</summary><p className="subtle">保留早期失败、证据不足和已替换候选的原始检查结论。</p><SmokeTable checks={history}/></details>}
  </section>;
}
function TreeNode({node, selected, onSelect}) {
  return <li><button aria-pressed={selected === node.item.id} onClick={() => onSelect(node.item.id)}><strong>{node.item.id}</strong><small>{text(node.item.scope)} · {node.item.status || '未评估'}</small>{(node.orphan || node.cycle) && <small>{node.orphan ? '父节点未在投影中' : '存在循环关系'}</small>}</button>
    {node.children.length > 0 && <ul>{node.children.map(child => <TreeNode key={child.item.id} node={child} selected={selected} onSelect={onSelect}/>)}</ul>}</li>;
}

export function EvolutionV2View({snapshot, error = null, refreshedAt = null, initialTab}) {
  const [tab, setTab] = useState(() => dashboardTab(initialTab || (typeof window !== 'undefined' ? window.location.hash : '')));
  useEffect(() => {
    const changed = () => setTab(dashboardTab(window.location.hash));
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  const navigate = id => { setTab(id); if (typeof window !== 'undefined') { window.location.hash = id; window.scrollTo(0, 0); } };
  const cost = resourceCost(snapshot);
  const [candidateId, setCandidateId] = useState(null), [taskState, setTaskState] = useState('all');
  const counts = summary(snapshot), tasks = rows(snapshot.tasks), candidates = rows(snapshot.candidates);
  const selected = candidates.find(item => item.id === candidateId) || candidates[0];
  const visibleTasks = tasks.filter(task => taskState === 'all' || task.state === taskState);
  const results = rows(snapshot.results), warnings = rows(snapshot.warnings), usage = rows(snapshot.usage);
  const resources = snapshot.resources || {}, events = rows(snapshot.events).slice().reverse().slice(0, 30);
  return <div className="shell v2-shell">
    <aside><a className="brand" href="#overview" onClick={() => navigate('overview')}><span className="logo">S<span>↗</span></span><div>SPINE<span>EVOLUTION LAB</span></div></a><div className="nav-caption">SELF EVOLUTION</div><nav aria-label="实验导航">{dashboardTabs.map(([id, icon, label]) => <button key={id} aria-label={label} aria-current={tab === id ? 'page' : undefined} className={tab === id ? 'active' : ''} onClick={() => navigate(id)}><span>{icon}</span>{label}</button>)}</nav><div className="aside-bottom"><div className="private-dot"/> 免登录 · 实验数据只读<div className="muted">DSH × ClawSpine<br/>Codex + GPT-6 指导演进</div><a className="v2-history-link" href={archiveUrl(snapshot.dashboard, typeof window !== 'undefined' ? window.location.origin : null)}>历史实验归档 ↗</a></div></aside>
    <main className="v2-main" data-tab={tab}>
    <header><div className="crumb">实验工作台 <span>/</span> Self Evolution</div><div className="header-right"><span className="live-dot"/>{error ? '读取异常' : `自动更新 · ${pollDelay(snapshot) / 1000}s`}<button className="resource-cost-header" aria-label="查看资源等效费用" onClick={() => navigate('expenses')}>资源参考 {finite(cost.amount) ? '≈¥' + number(cost.amount) : '未知'} <small>{cost.partial ? '部分已知' : '已记录'}</small></button><span className="pill">DATA READ ONLY</span></div></header>
    <section className="title"><div><div className="eyebrow">SELF-EVOLUTION OBSERVATORY</div><h1>{tabTitles[tab]}</h1><p>{snapshot.run?.id || '未命名实验'} · {snapshot.run?.status || '状态未知'} · 截止 {time(snapshot.run?.deadline)}</p></div>{snapshot.stage && <span className="pill">{snapshot.stage.label || ({smoke: '基线前冒烟测试', baseline: '基线测评', evolution: '进化测评', idle: '等待任务'}[snapshot.stage.id] || '阶段未知')}</span>}</section>
    <div className="run-strip"><span>当前阶段 <strong>{snapshot.stage?.label || snapshot.stage?.id || '待核验'}</strong></span><span>任务终态 <strong>{counts.finished} / {counts.total}</strong></span><span>当前运行 <strong>{counts.running}</strong></span><span>待外部介入 <strong>{counts.blocked}</strong></span><button className="text-button" onClick={() => navigate('reports')}>同源报告与导出 ↗</button></div>
    {error && <div className="notice danger" role="alert">{error}。正在显示最近一次读取的投影。</div>}
    {!(tab !== 'overview') && <section className="kpis v2-kpis"><article><div>任务结束 / 总任务</div><h2>{counts.finished} <small>/ {counts.total}</small></h2><p>含测评结束、失败、跳过及取消；结束不代表成功。</p><progress className="progress" value={counts.finished} max={Math.max(1, counts.total)}/></article><article><div>运行中</div><h2>{counts.running}</h2><p>状态来自唯一任务表。</p></article><article><div>需介入的任务</div><h2>{counts.blocked}</h2><p>局部阻塞独立展示，不推断整个实验已停止。</p></article><article><div>资源参考已知部分</div><h2>{finite(cost.amount) ? '≈¥' + number(cost.amount) : '未知'}</h2><p>仅含有依据的已选计价项；未定价用量和资源不计为零。</p></article></section>}

    {tab === 'overview' && <div><SmokePanel snapshot={snapshot}/><section className="panel"><div className="section-head"><h3>实验工作台</h3><span className="pill">统一事实投影</span></div><div className="v2-quicklinks">{[['development','开发任务与验证'],['metrics','模型成绩对照'],['evolution','候选家族树'],['demos','真实执行画面'],['codex','Codex 会话与执行'],['expenses','费用与资源曲线']].map(([id,label]) => <button key={id} onClick={() => navigate(id)}>{label}<span>↗</span></button>)}</div></section></div>}
    {tab === 'development' && <DevelopmentPanel snapshot={snapshot}/>}
    {tab === 'expenses' && <CostPanel snapshot={snapshot} onUsage={() => navigate('usage')}/>}
    {tab === 'usage' && <UsageCharts snapshot={snapshot}/>}
    {tab === 'workers' && <ResourcePanel snapshot={snapshot}/>}
    {tab === 'demos' && <MediaPanel snapshot={snapshot}/>}
    {(tab === 'codex' || tab === 'oversight') && <SessionsPanel snapshot={snapshot}/>}
    {tab === 'integrity' && <IntegrityPanel snapshot={snapshot}/>}
    {tab === 'reports' && <ReportsPanel snapshot={snapshot}/>}

    {!(!(['overview', 'workers'].includes(tab))) && <section className="panel" id="tasks"><div className="section-head"><h3>任务与实际阻塞</h3><label className="v2-filter">状态 <select value={taskState} onChange={event => setTaskState(event.target.value)}><option value="all">全部</option>{[...new Set(tasks.map(task => task.state))].map(state => <option key={state} value={state}>{labels[state] || state}</option>)}</select></label></div>
      {warnings.map((warning, i) => <div className="notice" key={warning.task_id + ':' + i}><strong>{warning.task_id || '实验'} · {warning.code}</strong><p>{text(warning.message)}</p>{warning.action && <p>下一步：{text(warning.action)}</p>}</div>)}
      {!warnings.length && <Empty>当前投影没有需要外部介入的告警。任务失败与重试记录仍保留在下表。</Empty>}
      {visibleTasks.length ? <div className="table-wrap"><table><thead><tr><th>任务 / 类型</th><th>范围 / 候选</th><th>模型 / Provider</th><th>状态</th><th>尝试</th><th>最近错误与结果</th><th>更新</th></tr></thead><tbody>{visibleTasks.map(task => <tr key={task.id}><td><strong>{task.id}</strong><small>{task.kind}</small></td><td>{text(task.scope)}<small>{task.candidate_id || '—'}</small></td><td>{task.model || '—'}<small>{task.provider || '—'}</small></td><td><State value={task.state}/></td><td>{number(task.attempts)} / {number(task.max_attempts)}</td><td className="v2-details-cell">{task.blocked_reason && <p>{text(task.blocked_reason)}</p>}{(task.failure || task.result) ? <details><summary>{task.failure ? '查看错误' : '查看结果'}</summary><Json value={task.failure || task.result}/></details> : '—'}</td><td>{time(task.updated_at)}</td></tr>)}</tbody></table></div> : <Empty>没有匹配的任务。</Empty>}
    </section>}

    {!(tab !== 'evolution') && <section className="panel" id="lineage"><div className="section-head"><h3>候选家族树</h3><span className="pill">{candidates.length} 个候选</span></div><p className="subtle">父子关系表示继承；创建候选不代表提升。搜索优先级与采样值不是导航成绩。</p>{candidates.length ? <div className="v2-lineage"><div className="v2-forest"><ul>{candidateForest(candidates).map(node => <TreeNode key={node.item.id} node={node} selected={selected?.id} onSelect={setCandidateId}/>)}</ul></div><div className="v2-candidate-detail"><h4>{selected.id}</h4><dl><dt>父候选</dt><dd>{selected.parent_id || '根候选'}</dd><dt>范围</dt><dd>{text(selected.scope)}</dd><dt>状态</dt><dd>{selected.status || '未知'}</dd><dt>产物</dt><dd>{text(selected.artifact)}</dd></dl><h4>可验证假设 / 实施内容</h4><Json value={selected.proposal}/>{selected.evidence && <><h4>证据</h4><Json value={selected.evidence}/></>}</div></div> : <Empty>尚未创建候选。</Empty>}{snapshot.search && <details><summary>搜索分配记录</summary><p className="subtle">这些值决定探索资源分配，不作为成功率或涨分报告。</p><Json value={snapshot.search}/></details>}</section>}

    {!(tab !== 'metrics') && <section className="panel" id="comparisons"><div className="section-head"><h3>固定任务上的成对比较</h3></div><p className="subtle">同一范围、模型与固定 selection 集逐对比较；全部配对有效后才显示差值。成绩对照不自动晋级候选。</p>{rows(snapshot.comparisons).length ? <div className="table-wrap"><table><thead><tr><th>范围 / 模型</th><th>基线 → 候选</th><th>有效 / 计划配对</th><th>基线成功率</th><th>候选成功率</th><th>差值（百分点）</th><th>状态</th></tr></thead><tbody>{rows(snapshot.comparisons).map((row,index) => <tr key={[row.scope,row.model,row.baseline_id,row.candidate_id,index].join(':')}><td>{text(row.scope)}<small>{row.model || '—'}</small></td><td>{row.baseline_id} → {row.candidate_id}</td><td>{number(row.valid_pairs)} / {number(row.planned_pairs)}</td><td>{row.complete ? percent(row.baseline_sr) : '未测'}</td><td>{row.complete ? percent(row.candidate_sr) : '未测'}</td><td>{row.complete && finite(row.delta_sr) ? `${row.delta_sr > 0 ? '+' : ''}${(row.delta_sr * 100).toFixed(1)}` : '未测'}</td><td>{row.complete ? '配对完整' : '配对未完成'}<small>{row.promotion ? '投影已记录晋级' : '未自动晋级'}</small></td></tr>)}</tbody></table></div> : <Empty>尚无成对比较。</Empty>}</section>}
    {!(tab !== 'metrics') && <section className="panel" id="results"><div className="section-head"><h3>各范围与模型的实测结果</h3></div><p className="subtle">成功率 = 成功 / 有效评测；有效失败、基础设施失败尝试、未运行分别展示。跨范围不合并成功率；未测不显示为 0%。</p>{results.length ? <div className="table-wrap"><table><thead><tr><th>候选</th><th>范围 / Split</th><th>模型</th><th>计划任务</th><th>有效</th><th>成功</th><th>有效失败</th><th>成功率</th><th>基础设施失败尝试</th><th>未运行</th><th>待完成</th></tr></thead><tbody>{results.map((row, index) => <tr key={[row.candidate_id, row.scope, row.model, row.split, index].join(':')}><td>{row.candidate_id}</td><td>{text(row.scope)}<small>{row.split || '—'}{row.sealed ? ' · 封存' : ''}</small></td><td>{row.model || '—'}</td><td>{number(row.planned)}</td><td>{number(row.valid)}</td><td>{number(row.successes)}</td><td>{number(row.failures ?? (finite(row.valid) && finite(row.successes) ? row.valid - row.successes : null))}</td><td>{row.sealed ? '封存' : percent(row.sr)}</td><td>{number(row.infra_failures)}</td><td>{number(row.unrun)}</td><td>{number(row.pending)}</td></tr>)}</tbody></table></div> : <Empty>尚无有效结果或计划队列投影。</Empty>}</section>}

    {tab === 'metrics' && <MetricDetails snapshot={snapshot}/>}
    {!(tab !== 'usage') && <section className="panel" id="usage"><div className="section-head"><h3>模型用量与资源</h3></div><p className="subtle">实际 Provider × 模型分别统计；缓存输入是输入子集，不重复相加。未返回用量、未定价费用保留未知。</p>{usage.length ? <div className="table-wrap"><table><thead><tr><th>Provider</th><th>模型</th><th>输入 tokens</th><th>缓存输入</th><th>输出 tokens</th><th>未知用量请求</th><th>已知费用 ¥ / 未定价请求</th></tr></thead><tbody>{usage.map((row, index) => <tr key={row.provider + ':' + row.model + ':' + index}><td>{row.provider || '未知'}</td><td>{row.model || '未知'}</td><td>{number(row.input_tokens)}</td><td>{number(row.cached_input_tokens)}</td><td>{number(row.output_tokens)}</td><td>{number(row.unknown_requests)}</td><td>{number(row.known_cost_cny ?? row.cost_cny)}<small>未定价 {number(row.unpriced_requests)}</small></td></tr>)}</tbody></table></div> : <Empty>尚无模型用量记录；不等于消耗为零。</Empty>}<div className="run-strip"><span>GPU 已观测卡时 <strong>{number(resources.measured_gpu_hours)} h</strong></span><span>GPU 当前预留 <strong>{number(resources.reserved_gpu_hours)} h</strong></span><span>已结束未结算上界 <strong>{number(resources.unsettled_gpu_hours_upper)} h</strong></span><span>卡时未知尝试 <strong>{number(resources.unknown_gpu_attempts)}</strong></span><span>GPU 费用 <strong>{finite(resources.cost_cny) ? '¥' + number(resources.cost_cny) : '未知'}</strong></span></div><details><summary>本轮资源限制</summary><Json value={snapshot.run?.limits}/></details></section>}

    {!(!(['overview', 'oversight'].includes(tab))) && <section className="panel" id="events"><div className="section-head"><h3>最新事件与错误</h3><span className="pill">最近 {events.length} 条</span></div>{events.length ? events.map(event => <details className="v2-event" key={event.id}><summary><time>{time(event.at)}</time> <strong>{event.type}</strong> · {event.task_id || '实验'}</summary><Json value={event.detail}/></details>) : <Empty>暂无事件。</Empty>}</section>}
    <footer><span>{snapshot.snapshot_id || '无快照 ID'} · {snapshot.schema}</span><span>事实生成 {time(snapshot.generated_at)} · 页面读取 {time(refreshedAt)}</span></footer>
  </main></div>;
}

export default function EvolutionV2({initial}) {
  const [snapshot, setSnapshot] = useState(initial), [error, setError] = useState(null), [refreshedAt, setRefreshedAt] = useState(new Date().toISOString());
  useEffect(() => {
    let active = true, timer = null, busy = false, delay = pollDelay(initial);
    const abort = new AbortController();
    const schedule = () => { clearTimeout(timer); if (active) timer = setTimeout(poll, delay); };
    const poll = async () => {
      if (busy || document.hidden) return schedule();
      busy = true;
      try {
        const response = await fetch('/api/snapshot', {signal: abort.signal});
        if (!response.ok) throw new Error('投影读取失败 ' + response.status);
        const next = await response.json();
        if (next.schema !== 'self-evolution.v2') throw new Error('投影版本不匹配');
        if (active) { setSnapshot(next); setError(null); setRefreshedAt(new Date().toISOString()); delay = pollDelay(next); }
      } catch (error) { if (active) setError(error.message); }
      finally { busy = false; schedule(); }
    };
    const visible = () => { if (!document.hidden) { clearTimeout(timer); poll(); } };
    schedule(); document.addEventListener('visibilitychange', visible);
    return () => { active = false; clearTimeout(timer); abort.abort(); document.removeEventListener('visibilitychange', visible); };
  }, []);
  return <EvolutionV2View snapshot={snapshot} error={error} refreshedAt={refreshedAt}/>;
}
