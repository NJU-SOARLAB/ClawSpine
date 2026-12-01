import {readResourceReceipts} from './resource-receipts.mjs';
import {baselineCandidateForSuite} from './baseline-family.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {parseInstant} from './time.mjs';
import {resolveScoredAttempts,trialUnitKey} from './trial-validity.mjs';

const TERMINAL=new Set(['SUCCEEDED','FAILED','STOPPED','CANCELLED','CANCELED','TERMINATED']);
const finite=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
const stamp=v=>typeof v==='string'&&Number.isFinite(parseInstant(v))?v:null;
const read=(root,file,fallback)=>{try{return JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));}catch{return fallback;}};
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const hours=(start,end,gpus)=>stamp(start)&&stamp(end)&&finite(gpus)!==null&&parseInstant(end)>=parseInstant(start)?(parseInstant(end)-parseInstant(start))*gpus/3600000:null;
const latest=values=>values.filter(stamp).sort((a,b)=>parseInstant(a)-parseInstant(b)).at(-1)??null;

function declaredEvidence(root,job){
  const objects=[];
  let schedulerTaskId=Number.isInteger(job.task_id)?job.task_id:null;
  for(const key of ['result_receipt','result','result_evidence','terminal_evidence','scheduler_status_receipt']){
    const ref=job[key];
    if(typeof ref!=='string'||!ref.endsWith('.json')||! /^(?:reports|control)\//.test(ref))continue;
    const file=path.resolve(root,ref);
    if(!file.startsWith(path.resolve(root)+path.sep))continue;
    try{if(fs.statSync(file).size>4*1024*1024)continue;const value=JSON.parse(fs.readFileSync(file,'utf8'));if(value&&typeof value==='object'&&!Array.isArray(value)){
      objects.push(value);
      if(key==='scheduler_status_receipt'&&schedulerTaskId===null&&value.id===job.job_id&&Array.isArray(value.tasks)){
        const tasks=value.tasks.filter(t=>t.job_id===job.job_id&&t.status===job.status&&Number.isInteger(t.id));
        if(tasks.length===1)schedulerTaskId=tasks[0].id;
      }
    }}catch{}
  }
  const gpuModels=[...new Set(objects.flatMap(o=>{
    const gpu=Array.isArray(o.gpu)?o.gpu:Array.isArray(o.hardware?.visible_gpus)?o.hardware.visible_gpus:[];
    return [...gpu.map(g=>g.name||g.model),...(typeof o.gpu==='string'?[o.gpu.split(',')[0].trim()]:[])];
  }).filter(x=>typeof x==='string'))];
  const timing={...(objects.find(o=>finite(o.scheduled_running_gpu_hours)!==null||finite(o.scheduled_running_seconds)!==null)||{})};
  const logRef=job.terminal_event_receipt;
  if(Number.isInteger(schedulerTaskId)&&typeof logRef==='string'&&/^(?:reports|control)\//.test(logRef)){
    const file=path.resolve(root,logRef);
    try{
      if(file.startsWith(path.resolve(root)+path.sep)&&fs.statSync(file).size<=4*1024*1024){
        const text=fs.readFileSync(file,'utf8');
        const pattern=new RegExp(`(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?) [^\\n]*Updated task ${schedulerTaskId} status to (RUNNING|SUCCEEDED|FAILED|STOPPED|CANCELLED|CANCELED|TERMINATED)\\b`,'g');
        const events=[...text.matchAll(pattern)].map(m=>({at:m[1].replace(' ','T')+'+00:00',status:m[2]}));
        const starts=events.filter(e=>e.status==='RUNNING'),ends=events.filter(e=>e.status===job.status&&TERMINAL.has(e.status));
        if(starts.length===1&&ends.length===1&&parseInstant(ends[0].at)>=parseInstant(starts[0].at)){
          timing.scheduler_started_at=starts[0].at;timing.scheduler_ended_at=ends[0].at;
          timing.source='owned_task_scheduler_terminal_log_UTC';
        }
      }
    }catch{}
  }
  return {gpuModels,timing,schedulerTaskId,resourcesReleased:objects.some(o=>o.resources_released_all===true||o.cleanup_verified===true)?true:null};
}

// Recovery index contains only exact owned scheduler metadata; raw logs stay private.
function recoveredEvidence(root,run,job,index){
  if(index?.run_id!==run.run_id||!Array.isArray(index?.rows))return {};
  const found=index.rows.filter(r=>r.job_id===job.job_id&&r.run_id===run.run_id&&r.attempt===job.attempt);
  if(found.length!==1)return {};
  const row=found[0];
  if(!Number.isInteger(row.task_id)||!Array.isArray(row.evidence)||!row.evidence.length)return {};
  if(Number.isInteger(job.task_id)&&job.task_id!==row.task_id)return {};
  const evidenceTexts=[];
  try{
    for(const ref of row.evidence){
      if(typeof ref.path!=='string'||! /^(?:control|reports|private\/habitat\/resource-recovery-a1)\//.test(ref.path))return {};
      const file=path.resolve(root,ref.path);if(!file.startsWith(path.resolve(root)+path.sep)||fs.statSync(file).size>4*1024*1024)return {};
      const bytes=fs.readFileSync(file);
      if(createHash('sha256').update(bytes).digest('hex')!==ref.sha256)return {};
      evidenceTexts.push(bytes.toString('utf8'));
    }
  }catch{return {};}
  const boundToJob=job.task_id===row.task_id||evidenceTexts.some(text=>text.includes(`Task #${row.task_id} claimed for Job #${job.job_id}`)||
    (new RegExp(`Job ID\\s*:\\s*${job.job_id}\\b`).test(text)&&[...text.matchAll(/--- Task (\d+) ---/g)].map(x=>Number(x[1])).join(',')===String(row.task_id)));
  if(!boundToJob)return {};
  const pattern=new RegExp(`(\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?) [^\\n]*Updated task ${row.task_id} status to (RUNNING|SUCCEEDED|FAILED|STOPPED|CANCELLED|CANCELED|TERMINATED)\\b`,'g');
  const events=evidenceTexts.flatMap(text=>[...text.matchAll(pattern)].map(m=>({at:m[1].replace(' ','T')+'+00:00',status:m[2]})));
  const starts=events.filter(e=>e.status==='RUNNING'),ends=events.filter(e=>TERMINAL.has(e.status));
  const start=stamp(row.scheduler_started_at),end=stamp(row.scheduler_ended_at);
  if(start&&(starts.length!==1||starts[0].at!==start))return {};
  if(end&&(ends.length!==1||ends[0].at!==end||ends[0].status!==row.terminal_status))return {};
  if(!end&&ends.length&&start)return {};
  if(end&&(!start||parseInstant(end)<parseInstant(start)||row.terminal_status!==job.status))return {};
  return {taskId:row.task_id,start,end,observedAt:stamp(row.observed_at),timingBasis:row.timing_basis,
    gpuModels:Array.isArray(row.gpu_models)?row.gpu_models.filter(x=>typeof x==='string'):[],
    source:'reports/resource-recovery-a1/index.json'};
}

// Read only compact collected receipts. Nothing from prompts, wire messages,
// evaluator inputs, provider configurations or credentials is exported.
export function buildResourceFacts(root,run,events=[]){
  const registry=read(root,'control/jobs.json',null);
  const recoveredIndex=read(root,'reports/resource-recovery-a1/index.json',null);
  const {facts,invalid:invalidCompactReceipts,observedSources}=readResourceReceipts(root,run);
  const attempts=new Map();
  for(const event of [...events].sort((a,b)=>(parseInstant(a.occurred_at)-parseInstant(b.occurred_at))||String(a.event_id).localeCompare(String(b.event_id)))){
    if(!['trial_admitted','trial_finished'].includes(event.type)||!event.attempt_id||!event.episode_id||!(run.models||[]).includes(event.model))continue;
    const key=trialUnitKey(event)+'|'+event.attempt_id,attempt=attempts.get(key)||{model:event.model,candidate_id:event.candidate_id,suite:event.suite,split:event.split,episode_id:event.episode_id,attempt_id:event.attempt_id,admitted:false,finished:false,scored:false};
    if(event.type==='trial_admitted')attempt.admitted=true;
    else Object.assign(attempt,{finished:true,scored:event.payload?.scored===true,status:event.payload?.status||'unknown',success:typeof event.payload?.success==='boolean'?event.payload.success:null});
    attempts.set(key,attempt);
  }
  const validScored=resolveScoredAttempts(attempts.values()).scored;
  const byAttempt=new Map();
  for(const f of facts){
    if(!['dev','selection'].includes(f.cohort)&&run.holdout_revealed!==true)continue;
    const attempt=f.scheduler_attempt;
    if(!byAttempt.has(attempt))byAttempt.set(attempt,[]);
    byAttempt.get(attempt).push(f);
  }
  const rows=[];
  for(const j of registry?.jobs||[]){
    if(j.run_id!==run.run_id||j.job_id===undefined)continue;
    const terminal=TERMINAL.has(j.status),receipts=byAttempt.get(j.attempt)||[];
    const declared=declaredEvidence(root,j),recovered=recoveredEvidence(root,run,j,recoveredIndex);
    const admitted=receipts.filter(f=>f.body_admission_event===true||f.receipt?.admitted===true);
    const finished=receipts.filter(f=>stamp(f.receipt?.finished_at));
    const hardware=[...new Set(receipts.flatMap(f=>(Array.isArray(f.worker?.gpu)?f.worker.gpu:[]).map(g=>g?.name)).filter(x=>typeof x==='string'))];
    const registryHardware=[...new Set([...(Array.isArray(j.actual_gpu_models)?j.actual_gpu_models:[j.gpu_model]),...declared.gpuModels,...(recovered.gpuModels||[])].filter(x=>typeof x==='string'))];
    const observed=latest([j.last_observed_at,j.observed_at,j.terminal_observed_at,j.ended_at,j.finished_at,j.submitted_at,recovered.observedAt]);
    const start=declared.timing.scheduler_started_at||recovered.start||j.scheduler_started_at||j.started_at;
    const end=terminal?declared.timing.scheduler_ended_at||recovered.end||j.ended_at||j.finished_at:observed;
    let gpuHours=null,basis=null;
    if(finite(j.scheduled_running_gpu_hours)!==null){gpuHours=j.scheduled_running_gpu_hours;basis='registry_scheduled_running_gpu_hours';}
    else if(finite(j.gpu_allocation_seconds_observed)!==null&&finite(j.gpus)!==null){gpuHours=j.gpu_allocation_seconds_observed*j.gpus/3600;basis='observed_gpu_allocation_seconds';}
    else if(finite(j.scheduled_running_seconds)!==null&&finite(j.gpus)!==null){gpuHours=j.scheduled_running_seconds*j.gpus/3600;basis='scheduler_running_seconds';}
    else if(hours(start,end,j.gpus)!==null){gpuHours=hours(start,end,j.gpus);basis=declared.timing.source||recovered.timingBasis|| (terminal?'scheduler_running_interval':'scheduler_running_through_last_observation');}
    else if(finite(j.gpu_hours)!==null){gpuHours=j.gpu_hours;basis=j.gpu_hours_basis||'registry_reported_basis_unspecified';}
    else if(finite(declared.timing.scheduled_running_gpu_hours)!==null){gpuHours=declared.timing.scheduled_running_gpu_hours;basis='declared_terminal_receipt_scheduler_gpu_hours';}
    else if(finite(declared.timing.scheduled_running_seconds)!==null&&finite(j.gpus)!==null){gpuHours=declared.timing.scheduled_running_seconds*j.gpus/3600;basis='declared_terminal_receipt_scheduler_seconds';}
    const released=receipts.filter(f=>f.receipt?.released===true).length;
    const formalValid=validScored.filter(a=>receipts.some(f=>f.resource_source_scored&&f.receipt?.scored===true&&f.receipt.trial_id===a.attempt_id&&f.receipt.candidate_id===a.candidate_id&&f.receipt.model===a.model));
    rows.push({worker_id:`scheduler-${j.job_id}`,job_id:j.job_id,scheduler_task_id:declared.schedulerTaskId??recovered.taskId??null,instance_id:j.attempt,
      model:(Array.isArray(j.models)?j.models:[...new Set(receipts.map(f=>f.receipt.model))]).join(' / ')||null,models:Array.isArray(j.models)?j.models:[...new Set(receipts.map(f=>f.receipt.model))],
      status:j.status||'UNKNOWN',scheduler_status:j.status||'UNKNOWN',terminal,active:!terminal,
      cluster:j.cluster??null,gpus:finite(j.gpus),gpu_model:(hardware.length?hardware:registryHardware).join(' / ')||null,
      hardware_basis:hardware.length?'worker_input_receipt':declared.gpuModels.length?'registered_result_receipt':recovered.gpuModels?.length?'owned_scheduler_worker_input_log':registryHardware.length?'registry_reported':'unobserved',
      gpu_hours:gpuHours,gpu_hours_basis:basis,resource_recovery_source:recovered.source??null,gpu_hours_as_of:end??null,
      submitted_lifecycle_gpu_hours_upper_bound:hours(j.submitted_at,end,j.gpus),
      submitted_at:stamp(j.submitted_at),started_at:stamp(start),ended_at:terminal?stamp(end):null,
      last_seen:observed,eta:stamp(j.deadline),split:receipts[0]?.cohort??null,
      scheduler_allocation_released:terminal,trial_release_known:receipts.length>0&&receipts.every(f=>typeof f.receipt.released==='boolean'),trial_receipts:receipts.length,
      reported_task_release:declared.resourcesReleased??(j.cleanup_verified===true?true:null),
      trials_admitted:admitted.length,trials_finished:finished.length,trials_released:released,
      task_outcome:receipts.length?'individual_trial_receipts':j.scored===false?'unscored_authoring_or_diagnostic':'unobserved',
      formal_valid:formalValid.length,
      formal_successes:formalValid.length?formalValid.filter(a=>a.success===true).length:null,
      receipt_source:receipts.length?[...new Set(receipts.map(f=>f.receipt_source))].join(' / '):null,
      receipt_namespaces:[...new Set(receipts.map(f=>f.receipt_namespace))],
      candidate_ids:[...new Set(receipts.map(f=>f.receipt.candidate_id))],
      unscored_trial_receipts:receipts.filter(f=>f.receipt.scored===false).length,
      admission_verdict:typeof j.admission_verdict==='string'?j.admission_verdict:null,
    });
  }
  rows.sort((a,b)=>Number(a.job_id)-Number(b.job_id));
  const known=rows.filter(j=>j.gpu_hours!==null),lifecycle=rows.filter(j=>j.submitted_lifecycle_gpu_hours_upper_bound!==null);
  const summary={registered_jobs:rows.length,active_jobs:rows.filter(j=>!j.terminal).length,
    running_jobs:rows.filter(j=>j.status==='RUNNING').length,queued_jobs:rows.filter(j=>['PENDING','SUBMITTED','QUEUED'].includes(j.status)).length,
    terminal_jobs:rows.filter(j=>j.terminal).length,scheduler_succeeded_jobs:rows.filter(j=>j.status==='SUCCEEDED').length,
    running_requested_gpus:rows.filter(j=>j.status==='RUNNING').reduce((sum,j)=>sum+(j.gpus??0),0),
    active_requested_gpus:rows.filter(j=>!j.terminal).reduce((sum,j)=>sum+(j.gpus??0),0),
    observed_gpu_hours:known.length?known.reduce((sum,j)=>sum+j.gpu_hours,0):null,gpu_hours_known_jobs:known.length,gpu_hours_unknown_jobs:rows.length-known.length,
    submitted_lifecycle_gpu_hours_upper_bound:lifecycle.length?lifecycle.reduce((sum,j)=>sum+j.submitted_lifecycle_gpu_hours_upper_bound,0):null,
    gpu_hours_basis:'Observed scheduler/registry durations only; missing runtime is unknown. Submitted lifecycle is a separate upper bound, not measured GPU usage.',
    hardware_known_jobs:rows.filter(j=>j.gpu_model!==null).length,hardware_unknown_jobs:rows.filter(j=>j.gpu_model===null).length,
    observed_at:latest(rows.map(j=>j.last_seen)),registry_status:registry?'connected':'unavailable',
    scheduler_success_is_task_success:false};
  // Existing primary producer owns local-baseline.jsonl. Check its admission and
  // terminal join instead of emitting duplicate events under another source.
  const eligible=facts.filter(f=>f.resource_source_scored&&['dev','selection'].includes(f.cohort)&&f.receipt?.scored===true&&f.receipt.candidate_id===baselineCandidateForSuite(run,f.receipt.suite)&&f.condition?.condition_id==='navigation-local-frozen-v1'&&f.condition.official_equivalence===false);
  const admittedExpected=eligible.filter(f=>f.body_admission_event===true||f.receipt.admitted===true);
  const terminalExpected=eligible.filter(f=>stamp(f.receipt.finished_at));
  const byId=new Map(events.map(e=>[e.event_id,e]));
  const matches=(fact,type)=>{const r=fact.receipt,e=byId.get(`local-v1-${r.trial_id}-${type==='trial_admitted'?'admitted':'finished'}`),c=e?.payload?.benchmark_condition||e?.benchmark_condition;return e?.type===type&&e.run_id===run.run_id&&e.attempt_id===r.trial_id&&e.episode_id===r.unit_id&&e.candidate_id===r.candidate_id&&e.model===r.model&&e.split===fact.cohort&&c?.condition_id==='navigation-local-frozen-v1'&&c.official_equivalence===false;};
  const missingAdmitted=admittedExpected.filter(f=>!matches(f,'trial_admitted')).length;
  const missingTerminal=terminalExpected.filter(f=>!matches(f,'trial_finished')).length;
  const receiptBridge={status:observedSources.length?(missingAdmitted||missingTerminal||invalidCompactReceipts?'gap':'connected'):'unavailable',producer:'namespace-owned collectors',producers:observedSources.map(s=>s.producer),compact_sources:observedSources.map(s=>s.namespace),
    source:'private compact receipts; public allowlist projection',snapshot_as_of:latest(eligible.flatMap(f=>[f.receipt.started_at,f.receipt.finished_at,...(f.wire||[]).map(w=>w.completed_at||w.at)])),
    candidate_id:run.baseline_candidate_id??null,baseline_candidates_by_suite:run.baseline_candidates_by_suite??null,condition_id:'navigation-local-frozen-v1',official_equivalence:false,
    planned_b0:114*(run.models||[]).length,observed_receipts:eligible.length,admitted_receipts:admittedExpected.length,terminal_receipts:terminalExpected.length,
    missing_admission_events:missingAdmitted,missing_terminal_events:missingTerminal,invalid_compact_receipts:invalidCompactReceipts,unscored_authoring_included:false};
  const body={schema_version:1,accounting_version:'registered-jobs-v2-suite-baselines',summary,workers:rows,receipt_bridge:receiptBridge};
  return {...body,facts_id:'resources-'+hash(body).slice(0,20)};
}
