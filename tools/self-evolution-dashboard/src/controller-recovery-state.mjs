const rows=value=>Array.isArray(value)?value:[];
const instant=value=>value==null?null:typeof value==='number'?(value<1e12?value*1000:value):Date.parse(value);
export const recoveryLabels={disabled:'未启用',idle:'待命',diagnosing:'诊断中',verifying:'验证恢复',recovered:'已恢复',needs_attention:'需要处理',superseded:'已由后续事件接替'};

/** Public recovery facts only. A configured recovery agent is never an active model call. */
export function buildControllerRecovery(snapshot={}, {nowMs=Date.now(),freshnessMs=180_000,recentMs=900_000}={}) {
  const raw=snapshot.controller_recovery||{},enabled=raw.enabled===true;
  const incident=raw.active||rows(raw.history).at(-1)||null;
  const status=!enabled?'disabled':raw.active?.state||raw.state||'idle';
  const observedAt=snapshot.projection_observed_at||snapshot.dashboard?.projection_observed_at||snapshot.observed_at;
  const within=(value,window)=>{const at=instant(value);return Number.isFinite(at)&&nowMs-at>=-30_000&&nowMs-at<=window;};
  const fresh=within(observedAt,freshnessMs);
  const diagnosticTask=rows(snapshot.tasks).find(task=>task.id===incident?.diagnostic_task_id);
  const diagnostics=rows(snapshot.dashboard?.sessions).find(session=>session.task_id===incident?.diagnostic_task_id);
  const configured=raw.diagnostic||raw.execution||raw.diagnostic_execution||{};
  const execution={model:configured.model||null,provider:configured.provider||null,reasoning_effort:configured.requested_effort||configured.reasoning_effort||null,effective_reasoning_effort:incident?.diagnostic_binding?.effective_reasoning_effort||configured.effective_reasoning_effort||null};
  const providerLabel=({'bailian-token-plan':'百炼 Token Plan',bailian_token_plan:'百炼 Token Plan'})[execution.provider]||execution.provider;
  const executionLabel=[execution.model,execution.reasoning_effort,providerLabel].filter(Boolean).join(' · ');
  const verifying=enabled&&Boolean(raw.active)&&status==='verifying'&&fresh&&Boolean(incident.applied_at||incident.message_task_id||incident.new_session_id);
  const diagnosing=enabled&&Boolean(raw.active)&&status==='diagnosing'&&fresh&&diagnosticTask?.state==='running';
  const finishedAt=incident?.closed_at||incident?.recovered_at||incident?.updated_at||incident?.applied_at;
  const recent=status==='recovered'&&within(finishedAt,recentMs);
  const visual=!enabled?'unknown':diagnosing?'active':status==='needs_attention'?'unavailable':recent?'recent':
    ['diagnosing','verifying'].includes(status)?fresh?'waiting':'unknown':status==='idle'||status==='recovered'?'ready':'waiting';
  const label=['diagnosing','verifying'].includes(status)&&(!raw.active||!fresh)?'状态待核验':status==='diagnosing'&&!diagnosing?'等待诊断执行':recoveryLabels[status]||'状态待核验';
  const statusCheck=raw.status_check||{};
  const intervalMinutes=Math.round((statusCheck.interval_seconds||1800)/60);
  const checkLabel=enabled?`事件响应 · 每 ${intervalMinutes} 分钟检查阻塞状态`:null;
  const summary=!enabled?'恢复通道尚未启用。':status==='idle'?'检查负责人、评审和研究任务；没有待处理阻塞就不调用诊断模型。':
    status==='diagnosing'?(diagnosing?'独立恢复会话正在核对故障与可恢复条件。':'诊断已登记，等待新鲜执行回执。'):
    status==='verifying'?'恢复措施已执行，等待负责人真实推进的验证回执。':status==='recovered'?'负责人恢复已由执行回执确认。':
    status==='needs_attention'?'本次恢复需要人工处理；原故障与诊断记录保留。':'本次事故已由后续记录接替。';
  return {enabled,status,label,visual,summary,fresh,diagnosing,verifying,recent,incident,history:rows(raw.history),observedAt,execution,executionLabel,providerLabel,statusCheck,checkLabel,
    diagnosticSessionId:incident?.diagnostic_session_id||diagnostics?.session_id||null,
    diagnosticEvidenceId:diagnostics?.id||null,
    errorCode:incident?.failed_error?.code||null,errorMessage:incident?.failed_error?.message||null,
    eventTime:incident?.created_at||incident?.detected_at||incident?.at||null,
    decisionReason:incident?.reason||incident?.decision?.reason||null,
    attempt:incident?.recovery_attempt??incident?.attempt??(incident?.diagnostic_task_id?1:0),
  };
}
