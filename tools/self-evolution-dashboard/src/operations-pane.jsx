import {operationLabels} from './operations-labels.mjs';
import React,{useState} from 'react';
import {operationsView,incidentCopy} from './operations.mjs';
import {displayTime} from './time.mjs';
export default function OperationsPane({operations,now}){
 const o=operationsView(operations,now),[copied,setCopied]=useState(''),labels=operationLabels(o.summary);
 async function copy(i){try{await navigator.clipboard.writeText(incidentCopy(i));setCopied(i.id);}catch{setCopied('复制不可用，请展开来源后手动复制');}}
 return <section className="panel operations" aria-label="当前运行与外部协助">
 <h3>{o.actionable.length?'需要外部协助 · ACTION REQUIRED':o.stale?'运行状态待核验':'当前运行'}</h3>
 {o.stale&&<p className="operations-data-health">运行状态来源不可用或已过期 · 待核验；保留最近记录，不代表故障已恢复。{o.error}</p>}
 <p>{labels.headline}</p>
 <p className="subtle">作业活跃 {o.summary?.active_job_count??'未知'} · 主执行器 {labels.cli} · 状态观测 {displayTime(o.updated_at)}</p>
 <p>下一步：{labels.next} · 下次核验 {displayTime(o.summary?.next_check_at)}</p><details className="operations-source"><summary>运行安排与来源原文</summary><p>{o.summary?.headline}</p><pre>{o.summary?.next_action||"来源未提供下一步"}</pre><small>状态：{o.summary?.state||"未知"} · 主执行器：{o.summary?.primary_cli_state||"未知"} · 来源：{o.source}</small></details>
 {o.actionable.map(i=><article key={i.cause_id||i.id} className={'operations-action '+(i.severity==='critical'?'critical':'')} data-incident-id={i.id} role="alert"><h4>{i.title}{(o.stale||i.retained_unverified)&&' · 待核验'}</h4><p>影响：{i.impact||i.scope} · 自 {displayTime(i.first_seen_at)}</p><p>Codex 已尝试：{i.attempted_actions.join('；')||'来源未记录'}</p><p><strong>请 {i.requested_owner}：{i.requested_action}</strong></p><p>最新事实 {displayTime(i.last_seen_at)} · 下一步 {i.next_action||'等待上述处理'} · 下次核验 {displayTime(i.next_check_at)}</p><button onClick={()=>copy(i)}>{copied===i.id?'已复制':'复制协助说明'}</button><details><summary>依据与来源（{i.evidence.length}）</summary><pre>{incidentCopy(i)}</pre></details></article>)}
 {o.automatic.map(i=><div className="operations-auto" key={i.cause_id||i.id}><strong>{i.title} · {i.status==='RECOVERING'?'Codex 正在恢复':i.status==='INVESTIGATING'?'Codex 正在调查':'状态待核验'}</strong><p>负责：{i.owner||i.requested_owner||'Codex'} · 下一步：{i.next_action||'等待状态来源补充'} · 最近进展 {displayTime(i.last_progress_at||i.last_seen_at)}</p><details><summary>来源与处理记录</summary><pre>{incidentCopy(i)}</pre></details></div>)}
 {!o.stale&&!o.actionable.length&&<p className="operations-quiet">当前来源未报告需要外部处理的异常。</p>}
 {copied.startsWith('复制不可用')&&<p>{copied}</p>}
 {!!o.history?.length&&<details className="operations-history"><summary>已恢复 / 已关闭记录（{o.history.length}）</summary>{o.history.map(i=><div key={i.id}><strong>{i.title} · {i.status}</strong><p>{i.resolution||i.impact} · {displayTime(i.last_seen_at)}</p><small>{i.evidence.map(e=>e.path).join(' · ')}</small></div>)}</details>}
 <small>状态来源：{o.source||'reports/operations-status.json'}；任务终态或故障恢复不等于评分成功或候选晋级。</small>
 </section>;
}
