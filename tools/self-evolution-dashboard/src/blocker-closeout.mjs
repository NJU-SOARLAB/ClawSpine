// Read-only presentation of primary-owned dispositions. Never edits trial/score records.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const digest=b=>createHash('sha256').update(b).digest('hex');
const LEDGER='control/blocker-closeout/ledger.json';
const IDENTITIES='control/g1/tasks-b0-identities-a1.json';
const CATALOG='control/g1/tasks-catalog-a3.json',EQA='control/habitat/local-eqa-b0-v1/triage-g00/result.json';
export const closeoutCsv=c=>{const fields=['original_id','model','suite','split','status','reason','owner','deadline'];const quote=v=>'\"'+String(v??'').replaceAll('\"','\"\"')+'\"';return [fields.map(quote).join(','),...(c?.rows||[]).map(r=>fields.map(k=>quote(r[k])).join(','))].join('\n');};
const TERMINAL=new Set(['RESOLVED_EXECUTED','FAILED_TERMINAL','SKIPPED_THIS_ROUND']);
const text=v=>typeof v==='string'?v.slice(0,2000):null;
function publicFile(root,file){
 if(typeof file!=='string'||!file.startsWith('control/')&&!file.startsWith('reports/')||file.split('/').some(x=>x==='..'||/private|holdout|sealed|journal|credential/i.test(x)))throw Error('non-public source');
 const full=path.join(root,file),real=fs.realpathSync(full);if(!real.startsWith(fs.realpathSync(root)+path.sep)||fs.statSync(real).size>4e6)throw Error('source bounds');
 const bytes=fs.readFileSync(real);return {path:file,sha256:digest(bytes),bytes};
}
function json(root,file){try{const s=publicFile(root,file);return {data:JSON.parse(s.bytes),source:{path:s.path,sha256:s.sha256}};}catch{return null;}}
export function readCloseoutFacts(root,run,events=[]){
 const catalog=json(root,CATALOG),eqa=json(root,EQA),inventory=[];
 if(catalog?.data.tasks?.length===24&&eqa?.data.affected_model_rows===2&&run.models?.length===2){
  for(const t of catalog.data.tasks)if(['dev','selection'].includes(t.split))for(const model of run.models)inventory.push({original_id:t.task_id,model,split:t.split,scene:t.scene_slot,source_condition:{catalog_status:catalog.data.status,revision:t.revision,formal_frozen:false},suite:'G1 Sonic',prior_status:'PENDING',source:catalog.source});
  for(const model of run.models)inventory.push({original_id:eqa.data.same_original_unit,model,split:'dev',suite:'MP3D-EQA',prior_status:'FAILED_BEFORE_ADMISSION',source:eqa.source});
 }
 const identities=json(root,IDENTITIES),slots=identities?.data.slots;
 const g1=inventory.filter(r=>r.suite==='G1 Sonic');
 const supportedIdentities=identities?.data.schema==='nav72h.g1-b0-identities.v1'&&identities.data.planned===48&&Array.isArray(slots)&&slots.length===48&&new Set(slots.map(s=>s.task_id+'|'+s.model)).size===48&&slots.every(s=>s.suite==='G1-Sonic'&&s.candidate==='B0'&&g1.some(r=>r.original_id===s.task_id&&r.model===s.model&&r.split===s.split&&(!s.scene||s.scene===r.scene)&&(!s.scene_slot||s.scene_slot===r.scene)));
 if(supportedIdentities)for(const r of g1)r.identity_sources=[r.source,identities.source];
 let ledger=null,error=null,source=null;
 try{const s=publicFile(root,LEDGER);source={path:LEDGER,sha256:s.sha256};ledger=JSON.parse(s.bytes);}catch(e){error=fs.existsSync(path.join(root,LEDGER))?'ledger_malformed':'ledger_absent';}
 const verifyCache=new Map();
 const verifyRaw=ref=>{try{if(ref?.path==='private/g1/tasks-a1/candidate-pack-a6.json'){const file=path.join(root,ref.path);if(!fs.realpathSync(file).startsWith(fs.realpathSync(root)+path.sep)||fs.statSync(file).size>4e6)return false;return digest(fs.readFileSync(file))===ref.sha256;}const s=publicFile(root,ref?.path);return /^[a-f0-9]{64}$/.test(ref.sha256)&&s.sha256===ref.sha256;}catch{return false;}};
 const verify=ref=>{const key=JSON.stringify(ref);if(!verifyCache.has(key))verifyCache.set(key,verifyRaw(ref));return verifyCache.get(key);};
 const operations=[];
 for(const file of ['reports/g1-memory-recovery.json','reports/g1-lifecycle-recovery.json','control/g1/primary-integration-20260918T141255Z/paired-dev-decision.json','reports/blocker-closeout.json']){
  const f=json(root,file);if(!f)continue;const d=f.data;
  operations.push({source:f.source,at:d.at||d.last_progress_at||null,status:d.focused_navigation_terminal?.length?'终态导航开发双模型结果':d.status||d.decision||d.focused_navigation_job?.status||null,terminal_motion:(d.focused_navigation_terminal||[]).map(m=>({job_id:m.job_id,model:m.model,scheduler_status:m.scheduler_status,native_status:m.native_status,elapsed_seconds:m.elapsed_seconds,physical_executions:m.physical_executions,measured_quiescent_executions:m.measured_quiescent_executions,core_released_executions:m.core_released_executions,formal_admitted:m.formal_admitted,semantic_task_success:m.semantic_task_success??null,ended_at:m.ended_at})),focused_job:!d.focused_navigation_terminal?.length&&d.focused_navigation_job?{job_id:d.focused_navigation_job.job_id,status:d.focused_navigation_job.status,deadline:d.focused_navigation_job.deadline,owner:d.focused_job_owner}:null,scope:'development_unscored',component_status:d.component_status||null,formal_admitted:d.formal_admitted??null,navigation_success_proven:d.navigation_success_proven??null,models:(d.models||[]).map(m=>({model:m.model,job_id:m.job_id??null,communication_passed:m.communication_passed??null,memory_identity_verified:m.memory_identity_verified??m.validated??null,physical_execution:m.physical_execution??null,formal_admitted:m.formal_admitted??null,task_success:m.task_success??null})),job_ids:d.job_ids||[],scheduler_activity:'not_inferred_from_cli_or_component_status'});
 }
 return {inventory,ledger,error,source,verify,events,operations,run_id:run.run_id,plan_sha256:run.plan_sha256};
}
export function projectCloseout(facts={},family={},progress={}){
 const {inventory=[],ledger,verify=()=>false,events=[]}=facts;
 const source=facts.source||{path:LEDGER,sha256:null},issues=[];
 const expected=new Map(inventory.map(r=>[r.original_id+'|'+r.model,r]));
 const inventoryValid=inventory.length===50&&expected.size===50&&inventory.filter(r=>r.suite==='G1 Sonic').length===48;
 const supplied=ledger?.items??ledger?.rows??ledger?.units;
 const rows=Array.isArray(supplied)?supplied.filter(r=>r&&typeof r==='object'&&!Array.isArray(r)):[];
 if(Array.isArray(supplied)&&rows.length!==supplied.length)issues.push('malformed_row');
 if(facts.error)issues.push(facts.error);else if(!Array.isArray(supplied))issues.push('ledger_rows_missing');
 if(!inventoryValid)issues.push('original_identity_set_unavailable');
 if(ledger?.original_denominator!==undefined&&ledger.original_denominator!==228)issues.push('denominator_mismatch');
 if(ledger?.run_id&&ledger.run_id!==facts.run_id)issues.push('run_id_mismatch');
 if(ledger?.plan_sha256&&ledger.plan_sha256!==facts.plan_sha256)issues.push('plan_hash_mismatch');
 const keyOf=r=>(r.original_unit_id??r.original_task_id??r.task_id??r.episode_id??r.unit_id??r.original_id)+'|'+r.model;
 const duplicates=new Set(rows.map(keyOf).filter((k,i,a)=>a.indexOf(k)!==i));
 const accepted=new Map();
 if(inventoryValid&&!issues.some(x=>x.endsWith('mismatch')))for(const r of rows){
  const key=keyOf(r),original=expected.get(key),status=r.disposition??r.current_disposition??r.status;
  let reason=null;
  const refs=r.evidence_sources??r.evidence??[];const evidence=Array.isArray(refs)?refs:[refs];
  const identitySource=r.source??r.identity_source;
  const event=identitySource?.path==='results/events/local-baseline.jsonl'?events.find(e=>e.event_id===identitySource.event_id&&e.model===r.model&&e.episode_id===r.episode_id&&e.split===r.split&&e.candidate_id==='B0-local-eqa-v1'&&e.type==='trial_finished'&&e.payload?.status==='invalidated'):null;
  const identityOK=event?original?.suite==='MP3D-EQA'&&event.attempt_id===r.attempt_id:(original?.identity_sources||[original?.source]).some(s=>s&&identitySource?.path===s.path&&identitySource?.sha256===s.sha256)&&verify(identitySource);
  const evidenceOK=e=>e?.receipt_sha256?!!event&&e.receipt_sha256===event.payload?.receipt_sha256&&e.path===event.payload?.evidence_path:verify(e);

  if(duplicates.has(key))reason='duplicate_identity';
  else if(!original||r.split!==original.split||r.suite&&r.suite!==original.suite)reason='original_identity_mismatch';
  else if(original.suite==='G1 Sonic'&&r.scene&&r.scene!==original.scene)reason='scene_identity_mismatch';
  else if(!identityOK)reason='identity_source_hash_mismatch';
  else if(!TERMINAL.has(status)&&status!=='ACTIVE_REPAIR')reason='unrecognized_disposition';
  else if(!text(r.reason)||!evidence.length||!evidence.every(evidenceOK))reason='reason_or_evidence_unverified';
  else if(status==='ACTIVE_REPAIR'&&(!text(r.owner)||!Number.isFinite(Date.parse(r.deadline??r.finish_deadline))))reason='repair_owner_or_deadline_missing';
  else if(status==='RESOLVED_EXECUTED'&&(!r.attempt_id||r.formal_admitted!==true||r.executed!==true||!events.some(e=>e.attempt_id===r.attempt_id&&e.model===r.model&&e.split===r.split&&e.suite===r.suite&&(e.episode_id===original.original_id||e.task_id===original.original_id)&&e.type==='trial_finished'&&e.payload?.scored===true&&e.payload?.status!=='invalidated')))reason='formal_execution_unproven';
  if(reason){issues.push(reason);continue;}
  accepted.set(key,{...original,source:event?original.source:identitySource,status,reason:text(r.reason),evidence:evidence.map(e=>e.receipt_sha256?{path:'results/events/local-baseline.jsonl',event_id:event.event_id,sha256:e.receipt_sha256,hash_basis:'receipt hash bound by public terminal event; private path masked'}:{path:e.path.startsWith('private/')?'受控身份包（仅校验字节哈希；内容未投影）':e.path,sha256:e.sha256}),owner:text(r.owner),deadline:r.deadline??r.finish_deadline??null,attempt_id:text(r.attempt_id),next_action:text(r.next_action)});
 }
 const projected=inventory.map(r=>accepted.get(r.original_id+'|'+r.model)||{...r,status:r.prior_status,reason:null,evidence:[]});
 const count=s=>projected.filter(r=>r.status===s).length;
 const closed=inventoryValid&&accepted.size===50&&!issues.length&&projected.every(r=>TERMINAL.has(r.status));
 return {version:'source-bound-blocker-closeout-v1',source,at:ledger?.updated_at??ledger?.at??null,validation:issues.length?'unavailable_or_partial':accepted.size===50?'validated':'partial',issues:[...new Set(issues)],original_planned:family.planned??progress.planned_b0??null,original_backlog:50,original_unexecuted:progress.not_run??null,baseline_executed:family.executed??null,baseline_valid:family.valid??null,failed_before_admission:family.failed_before_admission??null,identity_rows:inventoryValid?50:null,validated_dispositions:accepted.size,unaccounted_dispositions:50-accepted.size,closed,request_complete:closed&&ledger?.request_complete===true,remaining_acceptance:text(ledger?.remaining_acceptance),identity_limitation:text(ledger?.identity_limitation),pending:inventoryValid?count('PENDING'):family.blocked_pending??null,active_repair:ledger?count('ACTIVE_REPAIR'):null,active_backlog:inventoryValid?count('PENDING')+count('ACTIVE_REPAIR'):family.blocked_pending??null,resolved_executed:ledger?count('RESOLVED_EXECUTED'):null,failed_terminal:ledger?count('FAILED_TERMINAL'):null,skipped_this_round:ledger?count('SKIPPED_THIS_ROUND'):null,rows:projected,operations:facts.operations||[],notice:'处置闭合不是科研进展；本轮跳过不算执行或成功，原计划与原始历史计数保留。CLI 活跃不代表 GPU 正在运行；DEV 组件验证不代表正式任务完成。'};
}
