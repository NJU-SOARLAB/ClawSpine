import {tokenMillions} from './token-format.mjs';
import React from 'react';
const num=v=>v===null||v===undefined?'—':Number(v).toLocaleString('zh-CN',{maximumFractionDigits:3});
const metric=v=>v===null||v===undefined?'—':v!==0&&Math.abs(v)<0.001?Number(v).toExponential(2):num(v);
const status=v=>({completed:'已结束',model_incomplete:'模型未完成任务',timeout:'超时',timed_out:'超时',failed:'失败',stopped:'已停止',environment_terminal:'环境终态',running:'执行中',recovering_receipts:'等待结果回读',results_recovered:'结果已回读',awaiting_receipt:'等待回执'})[v]||v;
function outcome(row,kind){
  const m=row.metrics;
  if(kind==='goat')return num(m.successful_subgoals)+' / '+num(m.full_subgoal_denominator)+' 子目标成功';
  if(kind==='eqa')return m.answered===false?'未回答':m.answer_accuracy===null?'结果待核验':'回答准确率 '+num(m.answer_accuracy);
  return m.success===true?'到达目标':m.success===false?'未到达目标':'结果待核验';
}
export function ParallelTracks({development,closeout}){
  if(!development)return null;
  return <div className="parallel-tracks">{development.tracks.map(t=><article key={t.id}><span className={'track-dot '+t.id}/><div><strong>{t.label}</strong>{closeout&&['g1','formal'].includes(t.id)?<><p>{closeout.closed?'原阻塞项已完成处置 · 不是执行成功':'原阻塞项处置待核验'}</p><p>本轮跳过 {closeout.skipped_this_round??'待核验'} · 活跃待处理 {closeout.active_backlog??'待核验'} · 原计划 {closeout.original_planned} 保留。</p><small>来源：{closeout.source.path} · {closeout.at}</small><details><summary>阶段声明原文（可能早于当前台账）</summary><p>{t.status} · {t.detail}</p><small>{t.source}</small></details></>:<><p className="track-source-status">{t.status}</p><p>{t.detail}</p><small>来源：{t.source||'开发快照'}</small></>}</div></article>)}</div>;
}
export function DevelopmentPreview({development,onOpen}){
  if(!development)return null;
  return <section className="panel development-preview">
    <div className="section-head"><h3>开发任务已有实际结果</h3><button className="text-button" onClick={onOpen}>查看开发任务对照 ↗</button></div>
    <div className="development-count"><strong>{development.counts.terminal_task_trials}</strong><span>次任务运行已有终态回执 · {development.counts.groups_with_results} 组结果<br/><small>包含重复开发情景和候选对照，{development.baseline_note||'不计入正式 B0 的 228 个单元。'}</small></span><span className="pill amber">{development.scoring_basis==='controller_dev'?'DEV 实测 · 不用于 selection 涨分':'DEVELOPMENT · 未正式计分'}</span></div>
    <div className="development-overview-groups">{development.groups.filter(g=>g.rows.length).map(g=><div key={g.id}><strong>{g.title}</strong><span>{g.rows.length} 次 · {g.suite}</span><small>{g.rows.map(r=>r.model+' '+r.arm+'：'+outcome(r,g.kind)).join('；')}</small></div>)}</div>
  </section>;
}
export default function DevelopmentPane({development}){
  if(!development)return <section className="panel"><h3>开发任务对照</h3><p>等待可核验的开发任务快照。</p></section>;
  return <>
    <ParallelTracks development={development}/>
    <section className="panel">
      <div className="section-head"><h3>开发任务对照</h3><span className="pill amber">{development.scoring_basis==='controller_dev'?'DEV 独立计分 · selection 另列':'未纳入正式成绩'}</span></div>
      <p className="subtle">{development.counts.terminal_task_trials} 次有终态回执的实际任务运行。按任务组比较，不混合成一个总体成功率；硬件/接口检查不计入此数量。</p>
      <div className="development-progress">{development.in_progress.map(p=><article key={p.id}><strong>{p.title}</strong><span className="pill">{status(p.status)}</span><p>计划 {p.planned??'—'} 次 · {p.jobs.map(j=>'job '+j.job_id+': '+j.scheduler_status).join('；')||'尚无任务回执'}</p><small>调度成功不等于导航成功；以实际任务终态回执回读为准。</small></article>)}</div>
    </section>
    {development.failures?.length>0&&<section className="panel"><h3>基础设施失败与依赖阻塞</h3>{development.failures.map(t=><details key={t.id}><summary>{t.kind} · {t.scope} · {t.state}</summary><p>{t.candidate_id} · {t.id}</p><p>{t.failure?.code} · {t.failure?.message||t.blocked_reason||'原因未记录'}</p></details>)}<p>这些任务不计为导航失败或成功；原始错误保留。</p></section>}
    {development.groups.filter(g=>g.rows.length||g.status!=='awaiting_receipt').map(g=><section className="panel table-wrap" key={g.id}>
      <div className="section-head"><h3>{g.title} <span className="subtle">{g.suite}</span></h3><span className="pill">{g.decision==='rejected'?'Codex 已拒绝候选':'开发候选未晋级'}</span></div>
      <p className="subtle">{g.condition}</p>
      {g.rows.length?<table><thead><tr>{['模型 / 提示词','运行终态','任务结果','SPL / nDTW','NE / m','路径 / m','步数',development.usage_basis==='attempt_total'?'该 attempt 已知 tokens':'已观测 native tokens','请求 / usage 缺失'].map(x=><th key={x}>{x}</th>)}</tr></thead><tbody>{g.rows.map((r,i)=><tr key={r.row_id+'-'+i}>
        <td><strong>{r.model}</strong><small>{r.arm} · {r.suite}</small></td>
        <td>{status(r.status)}<small>{r.released===true?'资源已释放':r.released===false?'释放待确认':'释放未记录'}</small></td>
        <td><strong>{outcome(r,g.kind)}</strong>{g.kind==='goat'&&<small>{r.metrics.full_sequence_success===true?'完整序列成功':r.metrics.full_sequence_success===false?'完整序列未成功':'完整序列结果待核验'}</small>}</td>
        <td>{num(r.metrics.spl)}<small>nDTW {metric(r.metrics.ndtw)}</small></td><td>{num(r.metrics.ne)}</td><td>{num(r.metrics.path_length)}</td><td>{num(r.primitive_steps)}</td><td>{tokenMillions(r.usage.known_tokens)}</td><td>{num(r.usage.requests)} / {num(r.usage.unknown_requests)}</td>
      </tr>)}</tbody></table>:<p className="subtle">来源暂不可用，指标保持缺失。</p>}
      <details className="development-evidence"><summary>条件与证据来源</summary><p>{g.source.path}<br/>SHA-256 <code>{g.source.sha256||'待回执'}</code></p>{g.rows.map((r,i)=><p key={r.row_id+'-'+i}>{r.model} / {r.arm} · prompt <code>{r.prompt.sha256||'源报告未记录'}</code><br/>输入未变 {r.verification.inputs_unchanged?'已核验':'待核验'} · 模型绑定 {r.verification.model_binding_verified?'已核验':'待核验'} · 提示词传输 {r.verification.prompt_wire_verified?'已核验':'待核验'}</p>)}</details>
      <p className="footnote">{g.limitations?.[0]||'仅开发试跑；不证明总体提升，不构成正式 H/E 晋级。'} {development.usage_basis==='attempt_total'?'Tokens 来自整个 attempt 的已知用量，可能含 memory；同批多题共享同一数值，不可逐行相加。请求数量未记录时保持未知。':'Native tokens 展示已有观测，不含本表外的 memory / embedding，也不会重复加入总 token 台账。'}</p>
    </section>)}
    <section className="panel"><h3>比较口径</h3>{development.limitations.map((x,i)=><p className="subtle" key={i}>{x}</p>)}<div className="snapshot-id">{development.snapshot_id}</div><div className="links"><a href="/api/development" download>下载同源开发快照 ↗</a></div></section>
  </>;
}
