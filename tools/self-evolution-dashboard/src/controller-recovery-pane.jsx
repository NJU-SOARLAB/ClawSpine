import React from 'react';
import {buildControllerRecovery} from './controller-recovery-state.mjs';
import {displayTime} from './time.mjs';
import './controller-recovery-pane.css';

const when=value=>displayTime(typeof value==='number'?new Date(value<1e12?value*1000:value).toISOString():value);
export default function ControllerRecoveryPane({snapshot,onNavigate}) {
  const recovery=buildControllerRecovery(snapshot),incident=recovery.incident;
  return <section className="panel recovery-pane" aria-label="恢复 Codex 的事件与验证依据" data-recovery-status={recovery.status}>
    <div className="recovery-summary"><div className="recovery-summary-title"><i className={`architecture-dot architecture-dot--${recovery.visual}`}/><strong>恢复 Codex</strong><span>{recovery.label}</span></div><p>{recovery.executionLabel&&<><strong>{recovery.executionLabel}</strong><br/></>}{recovery.summary}</p><button className="text-button" type="button" onClick={()=>onNavigate?.('codex')}>执行记录 ↗</button></div>
    {recovery.checkLabel&&<p>{recovery.checkLabel}{recovery.statusCheck.last_check_at&&<> · 最近检查 {when(recovery.statusCheck.last_check_at)}</>}</p>}
    {incident&&<details className="recovery-evidence"><summary>事故与恢复依据 · {incident.id||'已登记事故'}{recovery.eventTime?` · ${when(recovery.eventTime)}`:''}</summary>
      <dl><dt>原故障</dt><dd>{recovery.errorCode||'错误代码未记录'}{recovery.errorMessage&&<span>{recovery.errorMessage}</span>}</dd>
        {recovery.executionLabel&&<><dt>恢复模型配置</dt><dd>{recovery.executionLabel}{recovery.execution.effective_reasoning_effort&&recovery.execution.effective_reasoning_effort!==recovery.execution.reasoning_effort&&<span>服务端推理档位：{recovery.execution.effective_reasoning_effort}</span>}</dd></>}
        <dt>恢复尝试</dt><dd>{recovery.attempt>0?`本次事故第 ${recovery.attempt} 次`:'尚未启动'} · {recovery.label}</dd>
        <dt>处理范围</dt><dd>{incident.target==='task'?'独立任务；保留当前负责人会话':'负责人接续'}{incident.trigger==='status_check'?' · 状态检查发现':''}</dd>
        <dt>故障任务 / 会话</dt><dd><code>{incident.failed_task_id||'未记录'}</code><code>{incident.failed_session_id||'未记录'}</code></dd>
        <dt>诊断任务 / 会话</dt><dd><code>{incident.diagnostic_task_id||'尚未创建'}</code><code>{recovery.diagnosticSessionId||'尚无会话回执'}</code></dd>
        <dt>恢复后的负责人会话</dt><dd><code>{incident.new_session_id||'尚无新会话回执'}</code></dd>
        <dt>决策依据</dt><dd>{recovery.decisionReason||'尚无诊断决策回执'}</dd>
        {incident.verification&&<><dt>验证回执</dt><dd>{typeof incident.verification==='string'?incident.verification:incident.verification.reason||incident.verification.summary||incident.verification.state||incident.verification.status||'验证事实已记录'}{incident.verification.task_id&&<code>{incident.verification.task_id}</code>}</dd></>}
      </dl>
      <div className="recovery-evidence-links">{recovery.diagnosticEvidenceId&&<a href={'/api/codex/'+encodeURIComponent(recovery.diagnosticEvidenceId)} target="_blank" rel="noreferrer">诊断会话证据 ↗</a>}<button type="button" onClick={()=>onNavigate?.('workers')}>任务与资源 ↗</button><button type="button" onClick={()=>onNavigate?.('codex')}>负责人执行记录 ↗</button></div>
      {recovery.history.length>0&&<details className="recovery-history"><summary>历史事故 · {recovery.history.length} 条</summary>{recovery.history.map((item,index)=><p key={item.id||index}><code>{item.id||'事故未编号'}</code> · {item.state||'已记录'}{item.reason?` · ${item.reason}`:''}</p>)}</details>}
    </details>}
  </section>;
}
