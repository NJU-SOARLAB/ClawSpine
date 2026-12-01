import React from 'react';
import {plannedTimetable} from './execution-progress.mjs';
import {displayTime} from './time.mjs';
import ExecutionWorkflow, {executionStateLabels as states} from './execution-workflow.jsx';
const reviewStates={starting:'启动中',running:'执行中',completed:'已结束',failed:'失败',interrupted:'已中断',timed_out:'超时'};
export function PrimaryReview({monitoring}){
  const review=monitoring?.primary_review;
  return <div className="primary-cli" data-primary-review={review?.review_id||''}>
    <strong>{review?.status==='running'?'当前工程 CLI':review?'最近工程 CLI':'工程 CLI'}（Controller 记录） · {review?reviewStates[review.status]||review.status:'状态待核验'}</strong>
    {review?<><p>{review.model||'模型未记录'} / {review.reasoning_effort||'档位未记录'} · CLI 阶段 {review.stage||'未记录'} · {review.execution_mode||'会话方式未记录'}</p><code>{review.session_id||'Session ID 尚未取得'}</code><p>{review.review_id} · 下次检查 {displayTime(monitoring.next_review_at)}</p></>:<p>{monitoring?.source?.startsWith('controller')?'当前没有绑定到工程工作项的 Codex 会话；用户对话单独记录。':'control/active-review.json 不可用；历史 monitoring.session_id 不作为活动会话。'}</p>}
    {monitoring?.active_work_items?.length>0&&<div>{monitoring.active_work_items.map(t=><p key={t.id}>执行中工作项：{t.kind} · {t.candidate_id||t.scope||t.id}<br/><code>{t.id}</code></p>)}</div>}
    {monitoring?.stage_matches_run===false&&<p className="notice">当前实验阶段与 CLI 阶段不同；两者按各自任务事实分别展示。</p>}
    <small>来源：{monitoring?.source||'control/active-review.json'}{monitoring?.stale_run_monitoring_fields?.includes('session_id')?' · run.json 中旧会话 ID 已在展示投影中纠正':''}</small>
  </div>;
}
export default function ExecutionPane({execution,monitoring,controller,elapsed,compact=false}){
  if(!execution)return null;
  return <section className={`panel execution-progress${compact?' execution-progress--compact':''}`} data-actual-stage={execution.stage_id||'unknown'}>
    <div className="section-head"><h3>实际执行进度</h3><span className="pill blue">{execution.stage_label}</span></div>
    <p className="subtle">按真实任务与测量更新 · 完成量不等于成功量</p>
    {execution.workflow?.nodes?.length?<ExecutionWorkflow workflow={execution.workflow} compact={compact}/>:<div className="timeline actual-timeline">{execution.milestones.map((stage,i)=><div key={stage.id} data-stage={stage.id} data-state={stage.state} className={stage.state}><b>{String(i+1).padStart(2,'0')}</b><strong>{stage.label}</strong><span>{states[stage.state]}</span>{stage.planned>0&&<span className="stage-count">{stage.done??0} / {stage.planned}{stage.unmeasured>0&&<small> 有效 · {stage.terminal} 项已终结</small>}</span>}</div>)}</div>}
    <details className="stage-evidence"><summary>各阶段依据与执行记录</summary><div className="table-wrap"><table><thead><tr><th>阶段</th><th>状态</th><th>实际依据</th></tr></thead><tbody>{execution.milestones.map(stage=><tr key={stage.id}><td>{stage.label}</td><td>{states[stage.state]}</td><td>{stage.detail}{stage.task_ids?.length>0&&<details><summary>关联任务 · {stage.task_ids.length}</summary><small>{stage.evidence_source}</small>{stage.task_ids.map(id=><p key={id}><code>{id}</code></p>)}</details>}</td></tr>)}</tbody></table></div>{controller?<p className="subtle">负责人 {controller.execution?.model} · {controller.status} · 会话 {controller.current_session_id}</p>:<PrimaryReview monitoring={monitoring}/>}</details>
    {execution.planned_timetable!==false&&<details className="planned-timetable"><summary>原定 72 小时时间表 · 仅计划，不是实际进度</summary><p className="subtle">已进行 {Number.isFinite(elapsed)?elapsed.toFixed(1):'—'}h。高亮仅表示当前落在哪个原计划时段；不代表完成、成功或晋级。</p><div className="timeline">{plannedTimetable(elapsed).map(stage=><div key={stage.id} data-plan-stage={stage.id} data-planned-now={stage.planned_window_now} className={stage.planned_window_now?'planned-now':''}><b>{stage.hours}</b><strong>{stage.label}</strong><span>{stage.planned_window_now?'当前原计划时段':'原计划'}</span></div>)}</div></details>}
  </section>;
}
