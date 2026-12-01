/** Explicit one-shot checks owned by the existing evolution controller.
 * This module never starts a scheduler or enqueues/retries work. Dashboard reads
 * the public JSON projection; only the CLI worker opens evidence tables.
 */
import fs from 'node:fs';
import path from 'node:path';
import {legacyIntegrity} from './v2-legacy-integrity.mjs';
import {modeltraceMatch} from './modeltrace-policy.mjs';
import {interpretAIGCoverage} from './integrity-policy.mjs';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {cachedIntegrityCapabilities,controllerDetectionConfig} from './integrity-capabilities.mjs';
import {passiveTokenIntegrity} from './passive-integrity.mjs';
import {readIntegrityMonitor} from './integrity-monitor-view.mjs';

const now=()=>new Date().toISOString();
export function probeUsageRows(db,{afterId=0,runId,epochId,provider,model}){
  return db.prepare('SELECT id,body FROM integrity_probes WHERE id>? AND epoch_id=? ORDER BY id').all(afterId,epochId).map(row=>{
    const probe=JSON.parse(row.body),aig=probe.kind==='aig',cost=probe.cost||{},cache=aig?probe.detail?.test_info?.cache_read_tokens:null;
    const input=aig?cost.aig_input_tokens:probe.input_tokens,output=aig?cost.aig_output_tokens:probe.output_tokens;
    return {id:`integrity:${runId}:${row.id}`,provider,model,input_tokens:input??null,output_tokens:output??null,
      cached_input_tokens:Number.isFinite(cache)&&cache>=0&&Number.isFinite(input)&&cache<=input?cache:null,cost_cny:null};
  });
}
const projectionFile=root=>path.join(root,'reports/integrity-current.json');
export function atomicIntegrityProjection(root,value){
  const file=projectionFile(root);fs.mkdirSync(path.dirname(file),{recursive:true});
  const temporary=file+'.'+process.pid+'.tmp';
  fs.writeFileSync(temporary,JSON.stringify(value,null,2)+'\n',{mode:0o600});fs.renameSync(temporary,file);
}
export function readLiveIntegrity(root,snapshot){
  let value;
  try{value=JSON.parse(fs.readFileSync(projectionFile(root),'utf8'));}
  catch(error){if(error.code!=='ENOENT')throw error;value=legacyIntegrity(snapshot);}
  if(value.manual_check?.status==='RUNNING'&&value.manual_check.owner_pid){
    try{process.kill(value.manual_check.owner_pid,0);}catch(error){if(error.code==='ESRCH')value={...value,manual_check:{...value.manual_check,status:'INTERRUPTED',error:'CHECK_WORKER_EXITED'}};}
  }
  const task=snapshot?.tasks?.find(t=>t.id===value.manual_check?.task_id);
  if(['QUEUED','RUNNING'].includes(value.manual_check?.status)&&task&&['failed','cancelled','completed','done','unavailable'].includes(task.state))value={...value,manual_check:{...value.manual_check,status:'INTERRUPTED',error:'CONTROLLER_TASK_'+task.state.toUpperCase()}};
  const capabilities=cachedIntegrityCapabilities(root,snapshot);
  const passive=passiveTokenIntegrity(snapshot);
  const periodic=readIntegrityMonitor(root);
  const matching=controllerDetectionConfig(root,snapshot).modeltrace_policy;
  const history=value.check_history?{...value.check_history,records:value.check_history.records.map(r=>{const m=modeltraceMatch({results:r.match_scores||[],used_outputs:r.samples,prediction:r.prediction},r.model,matching);return m?{...r,match:m,identity:m.status==='VERIFIED'?'匹配':m.status==='SUSPECT'?'待复核':'证据不足'}:r;})}:undefined;
  if(history)history.review_count=history.records.filter(r=>r.identity!=='匹配'||['异常','待复核','未完成'].includes(r.service)).length;
  return {...value,check_history:history,matching_policy:matching,configuration:capabilities,passive_monitor:passive,periodic_monitor:periodic,configured_routes_count:capabilities.status==='CONFIGURED'?1:0,capability_canary:value.capability_canary||capabilities.capability_canary,counts_basis:'recorded_independent_application_responses_excluding_probes',epochs:(value.epochs||[]).map(e=>({...e,modeltrace_match:modeltraceMatch(e.last_verification?.result,e.requested_model,matching),display_policy:interpretAIGCoverage(e)})),presentation:{...value.presentation,mode:'live',read_only:false,note:'已接入本轮实时 Token 观测与用量回执。模型身份和服务质量由独立的 ModelTrace / AIG 检测提供证据。'},manual_check:{enabled:true,algorithms:['quick','full','canary'],...value.manual_check,periodic:periodic.enabled}};
}
const submissions=new Map();
function controllerCommand(root,{python,packageRoot}){
  let binding;
  try{binding=JSON.parse(fs.readFileSync(path.join(root,'evolution.json'),'utf8')).controller_command;}catch{}
  return {python:binding?.python||python,cwd:binding?.cwd||path.resolve(packageRoot,'../..'),module:binding?.module||'tools.self_evolution'};
}
function enqueueDiagnostic(error){
  const timedOut=error?.killed===true||error?.code==='ETIMEDOUT';
  const reason=timedOut?'CONTROLLER_COMMAND_TIMEOUT':error?.code==='ENOENT'?'CONTROLLER_COMMAND_UNAVAILABLE':
    error?.code==='EACCES'?'CONTROLLER_COMMAND_DENIED':/No module named\b/.test(String(error?.stderr||''))?'CONTROLLER_MODULE_UNAVAILABLE':'CONTROLLER_COMMAND_FAILED';
  // Never publish subprocess text: Python tracebacks/arguments can include credentials.
  return {stage:'controller_enqueue',reason,exit_code:Number.isInteger(error?.code)?error.code:null,
    signal:['SIGHUP','SIGINT','SIGQUIT','SIGABRT','SIGKILL','SIGTERM'].includes(error?.signal)?error.signal:null,timed_out:timedOut};
}
/** POST-only helper; one existing queue entry, no detector process in the server. */
export async function enqueueLiveCheck(root,{algorithm='quick',snapshot={},execute,python=process.env.SELF_EVOLUTION_PYTHON||'/home/user/miniforge3/bin/python3',node=process.execPath,packageRoot=fileURLToPath(new URL('..',import.meta.url))}={}){
  if(!['quick','full','canary'].includes(algorithm))throw Object.assign(new Error('INVALID_INTEGRITY_ALGORITHM'),{status:400});
  if(submissions.has(root))return submissions.get(root);
  const submit=async()=>{
    const prior=readLiveIntegrity(root,snapshot);
    if(['QUEUED','RUNNING'].includes(prior.manual_check?.status))return {task_id:prior.manual_check.task_id,status:prior.manual_check.status,already_running:true};
    if(!execute){const [{execFile},{promisify}]=await Promise.all([import('node:child_process'),import('node:util')]);execute=promisify(execFile);}
    const requestId='integrity-'+randomUUID();
    const directory=path.join(root,'control/integrity-requests');fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const specFile=path.join(directory,requestId+'.json');
    const profile=controllerDetectionConfig(root,snapshot).profile;
    const spec={argv:[node,path.join(packageRoot,'scripts/integrity-check.mjs'),'--run-root',root,'--algorithm',algorithm,'--task-id',requestId,...(profile?['--profile',profile]:[])],gpus:0,require_result:true,resource_key:'integrity-check',timeout_seconds:algorithm==='full'?3600:1200};
    fs.writeFileSync(specFile,JSON.stringify(spec)+'\n',{mode:0o600});
    // Deployed dashboards are independent releases. The run owns the controller
    // checkout, and that binding may change while this dashboard stays running.
    const command=controllerCommand(root,{python,packageRoot});
    let output;
    try{output=await execute(command.python,['-m',command.module,'--root',root,'enqueue','--kind','integrity','--spec',specFile,'--key',requestId,'--max-attempts','1'],{cwd:command.cwd,timeout:30000,maxBuffer:65536});}
    catch(error){throw Object.assign(new Error('INTEGRITY_CONTROLLER_ENQUEUE_FAILED'),{status:503,diagnostic:enqueueDiagnostic(error)});}
    const taskId=output.stdout.trim();if(!/^[a-zA-Z0-9_-]+$/.test(taskId))throw new Error('INVALID_CONTROLLER_TASK_RECEIPT');
    // Enqueue can race with worker startup; never overwrite a RUNNING/result projection.
    const latest=readLiveIntegrity(root,snapshot);
    const current=latest.manual_check;
    if(current?.request_id===requestId||current?.task_id===requestId||current?.task_id===taskId)return {task_id:taskId,request_id:current.request_id||requestId,status:current.status||'QUEUED'};
    atomicIntegrityProjection(root,{...prior,manual_check:{enabled:true,periodic:false,algorithms:['quick','full','canary'],status:'QUEUED',algorithm,request_id:requestId,task_id:taskId,queued_at:now()}});
    return {task_id:taskId,request_id:requestId,status:'QUEUED'};
  };
  const pending=submit();submissions.set(root,pending);try{return await pending;}finally{submissions.delete(root);}
}
export async function runLiveIntegrity(root,{algorithm='quick',profile=null,config,dependencies={},taskId=null,reason='manual'}={}){
  if(!['quick','full','canary'].includes(algorithm))throw new Error('INVALID_INTEGRITY_ALGORITHM');
  if(!['manual','periodic'].includes(reason)||reason==='periodic'&&algorithm!=='quick')throw new Error('INVALID_INTEGRITY_SCHEDULE');
  if(!fs.existsSync(path.join(root,'evolution.json')))throw new Error('EXPLICIT_V2_RUN_REQUIRED');
  const [{DatabaseSync},{IntegrityGuard},{IntegrityScheduler},{discoverExplicitCodexRoute},{createProbeClient}]=await Promise.all([
    import('node:sqlite'),import('./integrity.mjs'),import('./integrity-scheduler.mjs'),import('./codex-integrity-route.mjs'),import('./integrity-provider.mjs')]);
  const cfg=structuredClone(config||JSON.parse(fs.readFileSync(new URL('../integrity.config.json',import.meta.url),'utf8')));
  if(reason==='periodic')cfg.aig.periodic_check=true;
  cfg.decision_policy.modeltrace=controllerDetectionConfig(root).modeltrace_policy;
  const db=new DatabaseSync(path.join(root,'state.sqlite'));
  // Also tolerate contention in lookups preceding guard initialization.
  db.exec('PRAGMA busy_timeout=10000');
  const requestId=taskId;
  if(!profile)profile=controllerDetectionConfig(root).profile||(dependencies.discover?'fixture':null);

  if(taskId&&db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").get())taskId=db.prepare('SELECT id FROM tasks WHERE dedupe_key=? OR id=?').get(taskId,taskId)?.id||taskId;
  const guard=new IntegrityGuard(db,cfg);let started=now(),check={status:'RUNNING',algorithm,profile,reason,task_id:taskId,request_id:requestId,started_at:started,owner_pid:process.pid};
  const previousProbeId=db.prepare('SELECT COALESCE(MAX(id),0) AS id FROM integrity_probes').get().id;
  const runId=JSON.parse(fs.readFileSync(path.join(root,'evolution.json'),'utf8')).id||path.basename(root);
  let usageBinding;
  const before=guard.snapshot();
  let capabilityCanary;try{capabilityCanary=JSON.parse(fs.readFileSync(projectionFile(root),'utf8')).capability_canary;}catch{}
  const publish=()=>{
    const value={...guard.snapshot(),capability_canary:capabilityCanary,generated_at:now(),manual_check:{enabled:true,algorithms:['quick','full','canary'],periodic:reason==='periodic',...check},
      integration:{passive:'explicit_current_profile',active:reason==='periodic'?'controller_owned_periodic_check':'controller_owned_manual_check',evolution_gate:'not_enforced',historical_responses:'immutable'},
      presentation:{mode:'live',read_only:false,run_id:runId,as_of:now(),note:'当前显式 Codex 配置与凭据摘要绑定；ModelTrace / AIG 实际检测结果。手动检测不会重启基准实验，刷新不会调用模型。'}};
    atomicIntegrityProjection(root,value);return value;
  };
  let timer;
  try{
    if(!profile)throw new Error('CONTROLLER_PROFILE_NOT_PUBLISHED');
    const binding=(dependencies.discover||discoverExplicitCodexRoute)({...controllerDetectionConfig(root),profile},cfg.codex_profile_discovery);
    cfg.routes=[binding.route];
    const epoch=guard.registerRoute(binding.provenance,'manual-profile:'+profile);
    usageBinding={afterId:previousProbeId,runId,epochId:epoch.epoch_id,provider:binding.route.provider,model:binding.route.model};
    guard.routeDiscovery={status:'BOUND',profile,provider:binding.route.provider,model:binding.route.model,protocol:binding.route.protocol,epoch_id:epoch.epoch_id,bound_since:epoch.start_time,endpoint:binding.route.base_url,api_key_sha256:binding.provenance.api_key_sha256,route_config_hash:binding.route.route_config_hash,evidence:'explicit named profile + current credential digest',historical_usage_rebound:false};
    publish();timer=setInterval(publish,1000);timer.unref();
    const clientFactory=route=>{const client=(dependencies.clientFactory||createProbeClient)(route);return {complete:async(...args)=>{
      const response=await client.complete(...args),current=guard.epoch(epoch.epoch_id);
      if(response.model)current.returned_model=response.model;
      current.last_response={response_id:response.response_id||null,http_status:response.http_status||null,latency_ms:response.latency_ms||null};guard.save(current);return response;
    }};};
    if(algorithm==='canary'){
      const {runCapabilityCanary}=await import('./integrity-canary.mjs');
      const earlier=capabilityCanary;
      capabilityCanary=await runCapabilityCanary(binding.route,{client:clientFactory(binding.route),record:probe=>guard.probe(epoch.epoch_id,probe)});
      capabilityCanary.history=[...(earlier?.history||[]),...(earlier?[{condition_id:earlier.condition_id,finished_at:earlier.finished_at,passed:earlier.passed,total:earlier.total,status:earlier.status}]:[])].slice(-20);
      check={...check,status:capabilityCanary.status,finished_at:now(),verdict:capabilityCanary.status};publish();
      return {outcome:'completed',evaluations:[],usage:probeUsageRows(db,usageBinding),artifacts:{integrity_projection:projectionFile(root),integrity_status:check.status,capability_canary:capabilityCanary,request_purpose:'integrity_probe'},release:{}};
    }
    const record=await new IntegrityScheduler(guard,{...dependencies,clientFactory}).verify(epoch.epoch_id,{reason,algorithm,traceMode:algorithm==='quick'?'FAST':'FULL'});
    const current=guard.epoch(epoch.epoch_id);
    const incomplete=record.verdict==='MODELTRACE_INCONCLUSIVE'||current.last_aig?.complete===false;
    current.check_status=incomplete?'INCONCLUSIVE':'COMPLETED';current.next_retry_at=null;guard.save(current);
    check={...check,status:incomplete?'INCONCLUSIVE':'COMPLETED',finished_at:now(),verdict:record.verdict,error:current.last_aig?.error||record.result?.reason||null};
    const result=publish();
    return {outcome:'completed',evaluations:[],usage:probeUsageRows(db,usageBinding),artifacts:{integrity_projection:projectionFile(root),integrity_status:check.status,integrity_binding:{provider:binding.route.provider,model:binding.route.model,profile,reason},integrity_probe_usage:{modeltrace_requests:result.probe_cost.integrity_probe_requests-before.probe_cost.integrity_probe_requests,input_tokens:result.probe_cost.integrity_input_tokens-before.probe_cost.integrity_input_tokens,output_tokens:result.probe_cost.integrity_output_tokens-before.probe_cost.integrity_output_tokens,aig:current.last_aig?.cost||null,request_purpose:'integrity_probe'}},release:{}};
  }catch(error){
    // Exception messages from provider/network implementations may contain secrets.
    const safe=/^[A-Z_]+$/.test(error.message)?error.message:'INTEGRITY_CHECK_FAILED';
    check={...check,status:'FAILED',finished_at:now(),error:safe};guard.routeDiscovery??={status:'UNAVAILABLE',reason:safe};publish();
    return {outcome:'infra_error',failure:{code:safe,message:'Model integrity check could not complete; see the published detection status.',retryable:false},evaluations:[],usage:usageBinding?probeUsageRows(db,usageBinding):[],artifacts:{integrity_projection:projectionFile(root)},release:{}};
  }finally{if(timer)clearInterval(timer);db.close();}
}
