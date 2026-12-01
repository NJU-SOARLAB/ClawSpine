/** Development-task projection only: it never emits formal trial events. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {buildParallelTracks} from './execution-progress.mjs';
const defaultSources=JSON.parse(fs.readFileSync(new URL('../development-sources.json',import.meta.url),'utf8'));
const hash=data=>createHash('sha256').update(data).digest('hex');
const num=value=>typeof value==='number'&&Number.isFinite(value)?value:null;
const boolean=value=>typeof value==='boolean'?value:value===0?false:value===1?true:null;
const text=value=>typeof value==='string'?value.slice(0,1200):null;
const terminal=status=>['completed','timeout','timed_out','failed','stopped','environment_terminal','cancelled','interrupted','model_incomplete'].includes(status);
const schedulerTerminal=status=>['SUCCEEDED','FAILED','STOPPED','CANCELLED','FINISHED','COMPLETED'].includes(String(status).toUpperCase());
// Raw hashes describe captured bytes. Identity follows semantic facts so an
// export timestamp, polling timestamp or unrelated registry entry cannot make
// an unchanged development cohort look like new experimental evidence.
function semantic(value,{evidence=false,observationMetadata=false}={}){
  if(Array.isArray(value))return value.map(item=>semantic(item,{evidence,observationMetadata}));
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort()
    .filter(key=>key!=='generated_at'&&!(observationMetadata&&key==='last_observed_at')&&!(evidence&&key==='sha256'&&value.semantic_sha256))
    .map(key=>[key,semantic(value[key],{evidence,observationMetadata})]));
  return value;
}
const semanticHash=(value,options)=>hash(JSON.stringify(semantic(value,options)));

function source(root,relative,{limit=128*1024}={}){
  if(typeof relative!=='string'||path.isAbsolute(relative)||relative.split('/').includes('..')||/(?:^|\/)(private|holdout|reviews)(?:\/|$)|\.private\./i.test(relative))return{path:relative,status:'rejected_source'};
  const target=path.resolve(root,relative);
  if(!target.startsWith(path.resolve(root)+path.sep))return{path:relative,status:'rejected_source'};
  try{const stat=fs.lstatSync(target);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>limit||fs.realpathSync(target)!==target)return{path:relative,status:'rejected_source'};const bytes=fs.readFileSync(target),data=JSON.parse(bytes.toString('utf8'));return{path:relative,status:'available',sha256:hash(bytes),semantic_sha256:semanticHash(data),semantic_scope:'document_without_generated_at',data};}catch(error){return{path:relative,status:error.code==='ENOENT'?'awaiting_receipt':'source_unavailable'};}
}
const evidence=s=>Object.fromEntries(['path','status','sha256','semantic_sha256','semantic_scope'].filter(k=>s[k]!==undefined).map(k=>[k,s[k]]));
function visible(data){return data?.split!=='holdout'&&data?.cohort!=='holdout'&&data?.visibility!=='private';}
function normalizeRow(row,spec,extra){
  const extraData=extra?.data?.scored===false&&visible(extra.data)?extra.data:null;
  const more=(extraData?.models||extraData?.rows||[]).find(x=>x.model===row.model&&(row.arm===undefined||x.arm===row.arm));
  const raw=row.existing_development_metrics||row.metrics||more?.metrics||{};
  const status=text(row.trial_status??row.status)??'unknown';
  const success=boolean(raw.success??row.private_goal_reached);
  const subgoalDenominator=num(row.full_subgoal_denominator),subgoals=num(row.successful_subgoals);
  const wholeSequence=boolean(row.raw_composite_success_full_sequence??raw.success?.composite_success);
  const answerAccuracy=num(raw.answer_accuracy),answered=boolean(row.answered);
  const outcome=spec.kind==='goat'?(wholeSequence===true?'sequence_success':wholeSequence===false?'sequence_failed':'unknown'):
    spec.kind==='eqa'?(answered===false?'no_answer':answerAccuracy===null?'unknown':answerAccuracy>0?'answer_correct':'answer_incorrect'):
    success===true?'goal_reached':success===false?'goal_not_reached':'unknown';
  const requests=num(row.requests??row.request_count),unknown=num(row.unknown_native_usage_requests??row.usage_unknown_requests??row.unknown_usage);
  return{row_id:text(row.receipt_sha256??more?.receipt_sha256)??`${spec.id}:${row.model}:${row.arm??'authoring'}`,
    model:text(row.model),arm:text(row.arm)??(spec.kind==='route'&&spec.id==='original-route-pilot'?'初始试跑':'B0'),suite:text(row.suite)??spec.suite,
    scored:false,status,terminal:terminal(status),admitted:row.admitted===true,released:typeof row.released==='boolean'?row.released:null,outcome,
    metrics:{success:spec.kind==='route'?success:null,spl:num(typeof raw.spl==='object'?raw.spl?.composite_spl:raw.spl),ne:num(typeof raw.distance_to_goal==='object'?raw.distance_to_goal?.distance_to_target:raw.distance_to_goal),path_length:num(raw.path_length),ndtw:num(raw.ndtw),answer_accuracy:answerAccuracy,answered,successful_subgoals:subgoals,full_subgoal_denominator:subgoalDenominator,full_sequence_success:wholeSequence},
    primitive_steps:num(row.primitive_steps??row.steps),started_at:text(row.started_at),finished_at:text(row.finished_at),
    usage:{known_tokens:num(row.known_native_tokens??row.known_tokens),requests,unknown_requests:unknown,coverage:requests!==null&&requests>0&&unknown!==null?(requests-unknown)/requests:null,scope:'native_model_generation; memory/embedding not added here'},
    prompt:{sha256:text(row.prompt_sha256??row.loaded_prompt_sha256),bytes:num(row.prompt_bytes),chars:num(row.prompt_chars)},
    verification:{inputs_unchanged:row.inputs_unchanged===true,model_binding_verified:row.model_binding_verified===true,prompt_wire_verified:row.prompt_wire_verified===true,receipt_sha256:text(row.receipt_sha256??more?.receipt_sha256)},
  };
}

export function buildDevelopmentSnapshot(root,run={},config=defaultSources){
  const groups=[],sources=[];
  for(const spec of config.groups||[]){
    const src=source(root,spec.source);sources.push(evidence(src));
    if(!src.data){if(spec.optional)continue;groups.push({id:spec.id,title:spec.title,suite:spec.suite,kind:spec.kind,status:src.status,scored:false,rows:[],condition:spec.condition,source:evidence(src),candidate_promoted:false});continue;}
    if(src.data.scored!==false||!visible(src.data)){groups.push({id:spec.id,title:spec.title,suite:spec.suite,kind:spec.kind,status:'not_development_public',scored:false,rows:[],source:evidence(src),condition:spec.condition,candidate_promoted:false});continue;}
    const extra=spec.metrics_source?source(root,spec.metrics_source):null;if(extra)sources.push(evidence(extra));
    const normalized=(src.data.rows||src.data.models||[]).filter(row=>visible(row)&&row.scored!==true&&typeof row.model==='string').map(row=>normalizeRow(row,spec,extra));
    const rows=[...new Map(normalized.map(row=>[row.row_id,row])).values()];
    groups.push({id:spec.id,title:spec.title,suite:spec.suite,kind:spec.kind,status:rows.length&&rows.every(r=>r.terminal)?'terminal_receipts':'partial_receipts',scored:false,condition:spec.condition,source:evidence(src),...(extra?{metrics_source:evidence(extra)}:{}),candidate_promoted:false,decision:text(src.data.decision),decision_author:text(src.data.decision_author),matched_hardware:typeof src.data.matched_gpu_model_driver==='boolean'?src.data.matched_gpu_model_driver:null,rows,
      limitations:(Array.isArray(src.data.limitations)?src.data.limitations:[]).slice(0,8).map(text).filter(Boolean)});
  }
  const registry=source(root,'control/jobs.json',{limit:1024*1024});
  const jobs=registry.data?.jobs||[];
  const attempts=new Set((config.in_progress||[]).flatMap(spec=>spec.job_attempts||[]));
  const selectedJobs=jobs.filter(j=>attempts.has(j.attempt)&&(!run.run_id||j.run_id===run.run_id))
    .map(j=>({job_id:j.job_id,attempt:text(j.attempt),scheduler_status:text(j.status),submitted_at:text(j.submitted_at),ended_at:text(j.ended_at),last_observed_at:text(j.last_observed_at),scored:false}))
    .sort((a,b)=>String(a.job_id).localeCompare(String(b.job_id))||String(a.attempt).localeCompare(String(b.attempt)));
  if(registry.data){registry.semantic_sha256=semanticHash(selectedJobs,{observationMetadata:true});registry.semantic_scope='selected_development_job_public_facts_without_polling_time';}
  sources.push(evidence(registry));
  const inProgress=(config.in_progress||[]).map(spec=>{
    const checkpoint=source(root,spec.source);sources.push(evidence(checkpoint));
    const selected=selectedJobs.filter(j=>(spec.job_attempts||[]).includes(j.attempt));
    const actual=groups.find(g=>g.id===spec.result_group);
    let status='awaiting_receipt';
    if(actual?.rows?.length&&actual.rows.every(r=>r.terminal))status='results_recovered';
    else if(selected.some(j=>!schedulerTerminal(j.scheduler_status)))status='running';
    else if(selected.length)status='recovering_receipts';
    return{id:spec.id,title:spec.title,planned:spec.planned??num(checkpoint.data?.planned),scored:false,status,task_success:null,candidate_promoted:false,source:evidence(checkpoint),jobs:selected};
  });
  const unique=new Map();for(const group of groups)for(const row of group.rows)if(row.admitted&&row.terminal&&(row.primitive_steps>0||row.usage.requests>0))unique.set(row.row_id,row);
  const terminalRows=[...unique.values()];
  const body={schema_version:1,generator_version:'development-0.2.0',identity_basis:'semantic_sources_v1; raw_sha256_and_observation_timestamps_are_captured_provenance',cohort:'development_authoring',scored:false,formal_baseline_unchanged:true,
    counts:{terminal_task_trials:terminalRows.length,groups_with_results:groups.filter(g=>g.rows.length).length,models_with_results:[...new Set(terminalRows.map(r=>r.model))]},
    tracks:buildParallelTracks(run,terminalRows.length),
    groups,in_progress:inProgress,sources,
    limitations:['开发任务与正式基线完全分开；不汇总异质任务的整体成功率。','单开发情景对照不能证明总体提升或满足 H/E 晋级门槛；P1/P2 未据此晋级。','本表 tokens 为已观测 native 生成量；缺失 usage 单列，不视为零；不再累加到总 token 台账。','接口连通、硬件检查、合成审计和开始任务前失败不算已执行开发任务。']};
  return{...body,snapshot_id:'development-'+semanticHash(body,{evidence:true,observationMetadata:true}).slice(0,20),generated_at:new Date().toISOString()};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const root=path.resolve(process.argv[2]||path.join(path.dirname(fileURLToPath(import.meta.url)),'../..'));
  const run=JSON.parse(fs.readFileSync(path.join(root,'run.json'),'utf8'));
  const snapshot=buildDevelopmentSnapshot(root,run),file=path.join(root,'reports/development_snapshot.json');
  let previous;try{previous=JSON.parse(fs.readFileSync(file,'utf8'));}catch{}
  const changed=previous?.snapshot_id!==snapshot.snapshot_id;
  if(changed){fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.tmp-'+process.pid;fs.writeFileSync(tmp,JSON.stringify(snapshot,null,2)+'\n',{mode:0o600});fs.renameSync(tmp,file);}
  console.log(JSON.stringify({snapshot_id:snapshot.snapshot_id,terminal_task_trials:snapshot.counts.terminal_task_trials,changed,output:file}));
}
