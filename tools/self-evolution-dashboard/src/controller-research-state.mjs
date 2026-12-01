const list=value=>Array.isArray(value)?value:[];
const instant=value=>value==null?NaN:typeof value==='number'?(value<1e12?value*1000:value):Date.parse(value);
export const researchStatusLabels={disabled:'未启用',idle:'待命',queued:'等待执行',running:'评审中',completed:'方案已返回',needs_attention:'需要处理',cancelled:'已取消'};

/** Research is an independent task/session; owner activity and a memory endpoint cannot prove it ran. */
export function buildControllerResearch(snapshot={}, {nowMs=Date.now(),freshnessMs=180_000,recentMs=900_000}={}) {
  const raw=snapshot.controller_research||{},enabled=raw.enabled===true;
  const task=list(snapshot.tasks).find(item=>item.id===raw.active_task_id&&item.kind==='research');
  const review=raw.latest_review||null,execution=raw.execution||{};
  const observedAt=snapshot.projection_observed_at||snapshot.dashboard?.projection_observed_at||snapshot.observed_at;
  const within=(value,window)=>{const at=instant(value);return Number.isFinite(at)&&nowMs-at>=-30_000&&nowMs-at<=window;};
  const stateAliases={not_configured:'disabled',ready:'queued',done:'completed',waiting_external:'needs_attention',unavailable:'needs_attention'};
  const fresh=within(observedAt,freshnessMs),status=!enabled?'disabled':stateAliases[raw.state]||raw.state||'idle';
  const active=enabled&&status==='running'&&fresh&&task?.state==='running';
  const reviewAt=review?.completed_at||review?.updated_at||review?.created_at;
  const recent=status==='completed'&&Boolean(review)&&within(reviewAt,recentMs);
  const visual=!enabled?'unknown':active?'active':status==='needs_attention'?'unavailable':recent?'recent':status==='queued'?'waiting':status==='running'?fresh?'waiting':'unknown':'ready';
  const label=status==='running'&&!active?fresh?'等待执行回执':'状态待核验':researchStatusLabels[status]||'状态待核验';
  const executionLabel=[execution.model,execution.reasoning_effort,execution.provider].filter(Boolean).join(' · ');
  const memory=raw.memory||{},banks=list(memory.bank_ids);
  const memoryAt=memory.last_at||memory.last_call_at;
  const memoryRecent=enabled&&['recall','reflect','retain'].includes(memory.last_action)&&within(memoryAt,recentMs);
  return {enabled,status,label,visual,active,recent,fresh,task,review,reviewAt,execution,executionLabel,
    sessionId:raw.current_session_id||review?.session_id||null,taskId:raw.active_task_id||review?.task_id||null,
    memoryRecent,banks,memoryConfigured:Boolean(memory.config_file||banks.length),
    summary:!enabled?'方案评审通道尚未启用。':active?'独立会话正在综合历史结果、评审方案并提出下一步建议。':status==='completed'?'方案已交回负责人；执行与进度由主 Controller 推进。':status==='needs_attention'?'方案评审需要处理；保留原任务与会话记录。':status==='cancelled'?'本次方案评审已取消，历史回执保留。':status==='queued'?'评审任务已登记，等待独立会话开始。':'按任务开展方案评审；每次使用独立会话。',
  };
}
