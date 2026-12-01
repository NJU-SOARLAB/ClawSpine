/** View contracts for the original Dashboard; no scheduling or experiment writes. */
const total = s => Number.isFinite(s.input_tokens) && Number.isFinite(s.output_tokens) ? s.input_tokens + s.output_tokens : null;
const state = value => ({done:'completed',infra_error:'failed',task_failure:'completed',unavailable:'failed'}[value] || value);

export function legacyCodexIndex(snapshot) {
  const sessions = (snapshot.dashboard?.sessions || []).map(s => ({
    review_id:s.id, session_id:s.id, task_id:s.task_id, kind:s.kind, model:s.model,
    reasoning_effort:s.reasoning_effort || s.effort || null, model_provider:s.provider,
    profile:s.provider==='krill'?'krill':null, status:state(s.status), stage:s.scope || s.kind,
    started_at:s.started_at, ended_at:s.ended_at, execution_mode:s.execution_mode || (s.kind==='conversation'?'persistent-controller-conversation':'fresh-work-item'),
    usage:{input_tokens:s.input_tokens,output_tokens:s.output_tokens,cached_input_tokens:s.cached_input_tokens,total_tokens:total(s)},
    usage_basis:'recorded_work_item',transcript_available:s.transcript_available??null,transcript_source:s.transcript_source??null,transcript_complete:s.transcript_complete??null,transcript_masked:false,
  })).sort((a,b) => (a.status==='running'?-1:0)-(b.status==='running'?-1:0) || String(b.started_at).localeCompare(String(a.started_at)));
  return {schema_version:1,snapshot_id:snapshot.snapshot_id,status:'available',sessions,
    limitations:['会话对应当前 controller 任务；未结算的用量保持未知。页面读取不触发模型。']};
}

export function legacyCodexDetail(detail) {
  if(!detail)return null;
  const metadata=legacyCodexIndex({dashboard:{sessions:[detail.metadata]}}).sessions[0];
  return {...detail,...metadata,messages:(detail.items || []).map((m,i)=>({
    id:m.id||String(i),at:m.at,role:m.role,type:m.role==='tool'?'tool':m.type,record_type:m.type,
    text:m.text,truncated:m.truncated || false,source:m.source,attachments:m.attachments||[],
    tool_name:m.tool_name,call_id:m.call_id,arguments:m.arguments,output:m.output,status:m.status,tool_phase:m.tool_phase,
  })),limitations:[detail.note].filter(Boolean),transcript_available:Boolean(detail.items?.length)};
}

export function legacyMedia(snapshot) {
  const tasks=new Map((snapshot.tasks || []).map(t=>[t.id,t]));
  const specs=new Map((snapshot.dashboard?.task_specs || snapshot.task_specs || []).map(t=>[t.id,t]));
  const demos=(snapshot.dashboard?.media || []).filter(m=>m.split!=='holdout'||snapshot.run?.holdout_revealed===true).map(m=>{
    const task=tasks.get(m.task_id) || {},split=m.split || specs.get(m.task_id)?.split || task.split || null;
    const frameLabel={before:'执行前画面',initial:'初始画面',after:'执行后画面',final:'最终画面'}[m.label];
    return {...m,media_id:m.id,title:m.title || frameLabel || m.label || [task.scope,m.episode_id].filter(Boolean).join(' · '),
      model:m.model || task.model || '未记录',candidate_id:m.candidate_id || task.candidate_id,suite:m.suite || (m.scope || task.scope)?.split('/')[0],
      split,trial_id:m.episode_id || m.attempt_id,
      outcome:m.outcome || 'observation_only',task_success:split==='smoke'?null:m.task_success ?? null,
      scored:split==='smoke'?false:m.scored ?? false,recording_kind:m.recording_kind || (m.type==='video'?'recorded_video':'observation_frame'),
      source_evidence:m.source_evidence || {receipt_path:m.attempt_id},
      limitations:m.limitations || (m.type==='video'?[]:['真实单帧观测；不代表连续录像或自主任务成功。'])};
  });
  const videos=demos.filter(d=>d.type==='video'),timelapses=videos.filter(d=>d.recording_kind==='observation_frame_timelapse');
  const instructions=demos.filter(d=>d.task_instruction).length,unknownResults=demos.filter(d=>d.task_success===null&&!d.smoke_verdict).length;
  const continuous=videos.filter(d=>['continuous','continuous_recording','continuous_video','original_continuous_video'].includes(d.recording_kind));
  return {demos,media_status:{indexed_count:demos.length,original_video_count:videos.length-timelapses.length,
    continuous_recording_count:continuous.length,observation_replay_count:timelapses.length,image_count:demos.length-videos.length+demos.reduce((n,d)=>n+(d.source_images?.length||0),0),
    task_instruction_count:instructions,result_bound_count:demos.length-unknownResults,
    gaps:[...(instructions<demos.length?[{scope:'task_binding',detail:`${demos.length-instructions} 条影像缺少可核验的原始任务绑定，已明确标记。`}]:[]),
      ...(timelapses.length?[{scope:'recording',detail:'观察帧回放按已采集画面合成，帧间运动未录制；播放时长不等于任务执行时长。'}]:[])]}};
}

export function legacyOversight(snapshot, detail) {
  const index=legacyCodexIndex(snapshot), current=index.sessions.find(s=>s.stage==='continuation-orchestration') || index.sessions.find(s=>s.status==='running') || index.sessions[0];
  const messages=(detail?.items || []).map((m,i)=>({id:current?.session_id+':'+i,at:m.at,role:m.role,
    text:m.text,tool:m.role==='tool'?'native-tool':null,status:'recorded'}));
  return {mode:'controller_observer',read_only:true,status:current?.status || 'idle',model:current?.model,
    effort:current?.reasoning_effort,thread_id:current?.session_id,heartbeat_at:snapshot.generated_at,
    context_compaction_threshold:60000,automatic_monitoring:false,paused:true,rounds:0,
    usage:current?.usage,messages,has_older:false,
    archive_note:'当前 controller 工作项的实时只读对话与行动。此页面不启动额外监督器或模型巡检。',
    memory:'截止 '+snapshot.run?.deadline+'。实验推进由同一 controller 的任务表与后台 Codex worker 负责；主线程低频观察。',
    actions:(snapshot.tasks || []).filter(t=>['running','ready','waiting_external'].includes(t.state)).map(t=>({
      id:t.id,title:t.id+' · '+t.scope,status:state(t.state),task_kind:t.kind,created_at:t.updated_at,
      summary:t.failure?.message || t.blocked_reason || '由 controller 领取与执行',completion_check:'原生执行回执、独立评分及资源释放',
      review_id:t.id,wall_seconds:null,max_gpu_hours:null})),
  };
}
