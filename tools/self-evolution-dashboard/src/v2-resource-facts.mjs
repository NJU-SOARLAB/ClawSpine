import fs from 'node:fs';
const clusterHardware=JSON.parse(fs.readFileSync(new URL('../pricing/resources-2026-09-28.json',import.meta.url),'utf8')).gpu.cluster_hardware||{};
/** Scheduler allocations only; local Codex attempts are not GPU jobs. */
const finite=n=>typeof n==='number'&&Number.isFinite(n)&&n>=0;
const terminal=new Set(['SUCCEEDED','FAILED','STOPPED','CANCELLED','CANCELED','TERMINATED']);
const sum=rows=>rows.length?rows.reduce((n,x)=>n+x,0):null;
export function schedulerFact({attempt,task,result,process,journal={},hardware=null,hardwareEvidence=null}){
 const remote=result.scheduler||{};
 const matched=!journal.job_id||!remote.job_id||String(journal.job_id)===String(remote.job_id);
 if(!matched)journal={};
 const job=remote.job_id??journal.job_id??process.job_id;
 const reconciliation=task.remote_reconciliation;
 const late=reconciliation?.attempt_id===attempt.id&&String(reconciliation.job_id)===String(job)&&(!remote.run_id||remote.run_id===reconciliation.run_id)&&reconciliation.terminal===true&&terminal.has(reconciliation.state)?reconciliation:null;
 const state=late?.state||(matched?(journal.state||remote.state||null):remote.state||null);
 const released=terminal.has(state)?true:typeof result.release?.scheduler_released==='boolean'?result.release.scheduler_released:null;
 const rows=result.evaluations||[],valid=rows.filter(e=>e.valid===true),episodes=result.episodes||[];
 const release=e=>e?.native?.process_group_released===true&&e?.native?.child?.body_released===true&&e?.evaluator?.process_group_released===true&&e?.evaluator?.child?.body_released===true;
 const gpus=finite(journal.num_gpus)?journal.num_gpus:finite(attempt.gpus)?attempt.gpus:null;
 const at=late&&finite(late.observed_at)?new Date(late.observed_at*1000).toISOString():finite(journal.updated_at)?new Date(journal.updated_at*1000).toISOString():attempt.ended_at?new Date(attempt.ended_at*1000).toISOString():null;
 return {id:attempt.id,task_id:attempt.task_id,kind:task.kind,scope:task.scope,model:task.model,
  state:attempt.ended_at?(result.outcome||task.state):task.state,job_id:job??null,cluster:journal.cluster||remote.cluster||process.cluster||null,pid:process.pid,
  scheduler_state:state,scheduler_observed_at:at,scheduler_allocation_released:released,release_reconciliation:late,
  started_at:attempt.started_at?new Date(attempt.started_at*1000).toISOString():null,ended_at:attempt.ended_at?new Date(attempt.ended_at*1000).toISOString():null,
  gpus,hardware,requested_gpu_model:clusterHardware[journal.cluster||remote.cluster||process.cluster]?.model||null,hardware_basis:hardware?'bootstrap_nvidia_smi':clusterHardware[journal.cluster||remote.cluster||process.cluster]?'submitted_cluster':'unknown',hardware_evidence:hardwareEvidence,
  gpu_hours:finite(attempt.measured_gpu_hours)?attempt.measured_gpu_hours:null,reserved_gpu_hours:attempt.reserved_gpu_hours,
  gpu_hours_lifecycle_upper:finite(result.gpu_hours_lifecycle_upper)?result.gpu_hours_lifecycle_upper:null,
  trial_release_known:episodes.length>0,trial_receipts:episodes.length,trials_released:episodes.filter(e=>release(e.release)).length,
  reported_task_release:episodes.length?episodes.every(e=>release(e.release)):null,
  trials_admitted:rows.filter(e=>e.valid===true).length,trials_finished:rows.length,formal_valid:valid.length,formal_successes:valid.filter(e=>e.success===true).length};
}
export function legacyResourceFacts(snapshot){
 const allocations=new Map();
 for(const w of snapshot.dashboard?.workers||[]){
  if(w.job_id===null||w.job_id===undefined)continue;
  const key=String(w.job_id),prior=allocations.get(key);
  if(!prior||String(w.scheduler_observed_at||w.ended_at||'')>String(prior.scheduler_observed_at||prior.ended_at||''))allocations.set(key,w);
 }
 const workers=[...allocations.values()].map(w=>({...w,worker_id:'scheduler-'+w.job_id,instance_id:w.id,
  status:w.scheduler_state||'UNKNOWN',terminal:terminal.has(w.scheduler_state),gpu_model:w.hardware||w.requested_gpu_model||clusterHardware[w.cluster]?.model||null,requested_gpu_model:w.requested_gpu_model||clusterHardware[w.cluster]?.model||null,
  last_seen:w.scheduler_observed_at||w.ended_at||null,gpu_hours_as_of:w.scheduler_observed_at||w.ended_at||null,timing_basis:'controller_attempt_lifecycle; not scheduler allocation interval',gpu_hours_basis:finite(w.gpu_hours)?'measured_gpu_hours_receipt':'运行时长未记录',
  task_outcome:w.state,submitted_lifecycle_gpu_hours_upper_bound:w.gpu_hours_lifecycle_upper}));
 const known=workers.filter(w=>finite(w.gpu_hours)),upper=workers.filter(w=>finite(w.gpu_hours_lifecycle_upper));
 return {workers,resources:{...snapshot.resources,registered_jobs:workers.length,
  active_jobs:workers.filter(w=>!w.terminal).length,running_jobs:workers.filter(w=>w.status==='RUNNING').length,
  queued_jobs:workers.filter(w=>['PENDING','SUBMITTED','QUEUED','CREATED','INITIALIZING'].includes(w.status)).length,
  terminal_jobs:workers.filter(w=>w.terminal).length,unknown_status_jobs:workers.filter(w=>w.status==='UNKNOWN').length,
  running_requested_gpus:workers.some(w=>w.status==='RUNNING'&&!finite(w.gpus))?null:workers.filter(w=>w.status==='RUNNING').reduce((n,w)=>n+w.gpus,0),
  observed_gpu_hours:sum(known.map(w=>w.gpu_hours)),gpu_hours_known_jobs:known.length,gpu_hours_unknown_jobs:workers.length-known.length,
  submitted_lifecycle_gpu_hours_upper_bound:sum(upper.map(w=>w.gpu_hours_lifecycle_upper)),
  hardware_known_jobs:workers.filter(w=>w.gpu_model).length,hardware_unknown_jobs:workers.filter(w=>!w.gpu_model).length,
  registry_status:snapshot.dashboard?.status==='ready'?'connected':'unavailable',scheduler_success_is_task_success:false,
  local_attempts_excluded:(snapshot.dashboard?.workers||[]).filter(w=>w.job_id===null||w.job_id===undefined).length,
  gpu_hours_basis:'只汇总实测运行时长；提交至结束的生命周期上界单列，含排队和收集，不能视为实际GPU用时。'}};
}
