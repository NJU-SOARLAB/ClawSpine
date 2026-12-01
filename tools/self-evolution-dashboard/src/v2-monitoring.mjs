/** Primary engineering work and user conversation remain distinct recorded roles. */
export function legacyMonitoring(snapshot,index,stage){
 const tasks=new Map((snapshot.tasks||[]).map(t=>[t.id,t]));
 const engineering=['proposal','repair','development','analysis','coordination'];
 const sessions=(index.sessions||[]).map(s=>({...s,task_kind:tasks.get(s.task_id)?.kind||s.task_kind||s.kind}));
 const workers=sessions.filter(s=>engineering.includes(s.task_kind));
 const primary=workers.find(s=>s.status==='running')||workers[0]||sessions.find(s=>s.task_kind==='smoke'&&s.status==='running')||null;
 const conversation=sessions.find(s=>s.task_kind==='conversation')||null;
 const active=(snapshot.tasks||[]).filter(t=>engineering.includes(t.kind)&&t.state==='running');
 const status=active.length?'outer-codex-working':snapshot.conversation?.service_connected?'controller-connected':'controller-status-unknown';
 const expected=primary?(['proposal','repair','development'].includes(primary.task_kind)?'evolution':primary.task_kind==='smoke'?'preflight':null):null;
 const observer=snapshot.dashboard?.observer;
 const observerFresh=observer?.enabled===true&&Number.isFinite(Date.parse(observer.next_check_at))&&Date.now()<Date.parse(observer.next_check_at)+180000;
 return {status,source:'controller tasks / attempts / Codex execution bindings',primary_review:primary,
  conversation_review:conversation,active_work_items:active.map(t=>({id:t.id,kind:t.kind,candidate_id:t.candidate_id,scope:t.scope})),
  next_review_at:observerFresh?observer.next_check_at:null,automatic_monitoring:observerFresh,
  monitoring_kind:observer?'deterministic':null,monitoring_stale:observer?.enabled===true&&!observerFresh,
  stage_matches_run:primary?.status==='running'&&expected?expected===stage:null};
}
