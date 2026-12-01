import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildResourceFacts} from '../src/resources.mjs';
import {project} from '../src/projection.mjs';
import {Collector} from '../src/collector.mjs';

const run={run_id:'test',baseline_candidate_id:'B0-local-v1',models:['qwen3.8-flash','deepseek-v4.1-flash'],limits:{}};
const condition={condition_id:'navigation-local-frozen-v1',official_equivalence:false,claim_scope:'local_vln_ce_like'};
const at='2026-09-18T02:31:00.726Z';
const write=(root,file,value)=>{const target=path.join(root,file);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,JSON.stringify(value));};
const withRoot=fn=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'resources-test-'));try{fn(root);}finally{fs.rmSync(root,{recursive:true});}};
const job=(n,extra={})=>({run_id:'test',job_id:n,attempt:`job-${n}`,cluster:'scheduler_h100',status:'SUCCEEDED',gpus:1,submitted_at:'2026-09-18T02:00:00Z',ended_at:'2026-09-18T02:30:00Z',...extra});
const fact=(extra={})=>({job_group:'dev-g00',cohort:'dev',condition,body_admission_event:true,configuration_sha256:'verified-hash',receipt:{trial_id:'t1',unit_id:'unit1',candidate_id:'B0-local-v1',model:run.models[0],scored:true,admitted:true,released:true,started_at:at,finished_at:'2026-09-18T02:32:00.726Z',private_goal:'NEVER_PUBLIC'},worker:{gpu:[{name:'NVIDIA L20Z',uuid:'PRIVATE_UUID'}]},wire:[{at,request_body:'PRIVATE_PROMPT'}],...extra});
const event=(type,extra={})=>({run_id:'test',event_id:`local-v1-t1-${type==='trial_admitted'?'admitted':'finished'}`,source_id:'local-baseline',source_seq:type==='trial_admitted'?1:2,type,occurred_at:at,attempt_id:'t1',episode_id:'unit1',candidate_id:'B0-local-v1',model:run.models[0],suite:'R2R-CE',split:'dev',payload:{benchmark_condition:condition,...(type==='trial_finished'?{status:'completed',scored:true,success:false}:{})},...extra});

test('every registered job reaches public workers; scheduler success does not invent task success',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:Array.from({length:87},(_,i)=>job(i+1,{status:i<79?'SUCCEEDED':i<86?'RUNNING':'PENDING',ended_at:i<79?'2026-09-18T02:30:00Z':null,last_observed_at:at}))});
  const f=buildResourceFacts(root,run);const s=project(run,[],[],{},{},null,{},f);
  assert.equal(s.workers.length,87);assert.equal(s.resources.registered_jobs,87);assert.equal(s.resources.terminal_jobs,79);assert.equal(s.resources.running_jobs,7);assert.equal(s.resources.queued_jobs,1);
  assert.equal(s.resources.scheduler_success_is_task_success,false);assert.equal(s.workers[0].formal_successes,null);assert.equal(s.workers[0].task_outcome,'unobserved');assert.equal(s.progress.b0.admitted,0);assert.equal(s.progress.planned_b0,228);
  assert.equal(s.resources.observed_gpu_hours,null);assert.equal(s.resources.gpu_hours_unknown_jobs,87);assert.ok(s.resources.submitted_lifecycle_gpu_hours_upper_bound>39);
}));

test('verified hardware, body release and scored failure remain distinct from scheduler status',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{attempt:'local-b0-r2r-dev-g00-a1',started_at:'2026-09-18T02:10:00Z'}),job(2,{run_id:'other-run'})]});
  write(root,'private/habitat/local-b0-v1/observed/latest-facts.private.json',{facts:[fact()]});
  const events=[event('trial_admitted'),event('trial_finished')],f=buildResourceFacts(root,run,events),s=project(run,events,[],{},{},null,{},f);
  assert.equal(f.workers.length,1);const w=f.workers[0];assert.equal(w.gpu_model,'NVIDIA L20Z');assert.equal(w.hardware_basis,'worker_input_receipt');assert.equal(w.gpu_hours,1/3);assert.equal(w.gpu_hours_basis,'scheduler_running_interval');assert.equal(w.trials_released,1);assert.equal(w.formal_valid,1);assert.equal(w.formal_successes,0);
  assert.equal(s.progress.b0.admitted,1);assert.equal(s.progress.b0.completed,1);assert.equal(s.progress.valid,1);assert.equal(s.progress.planned_b0,228);assert.equal(f.receipt_bridge.status,'connected');
  assert.equal(JSON.stringify(f).includes('NEVER_PUBLIC'),false);assert.equal(JSON.stringify(f).includes('PRIVATE_'),false);
}));

test('missing receipt events are an explicit gap; unscored pilots and queued jobs never fill formal counters',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{status:'PENDING',attempt:'local-b0-r2r-dev-g00-a1',ended_at:null})]});
  write(root,'private/habitat/local-b0-v1/observed/latest-facts.private.json',{facts:[fact(),fact({receipt:{...fact().receipt,trial_id:'pilot',scored:false}})]});
  const f=buildResourceFacts(root,run,[]);assert.equal(f.receipt_bridge.observed_receipts,1);assert.equal(f.receipt_bridge.missing_admission_events,1);assert.equal(f.receipt_bridge.missing_terminal_events,1);assert.equal(f.receipt_bridge.status,'gap');
  const s=project(run,[],[],{},{},null,{},f);assert.equal(s.progress.b0.admitted,0);assert.equal(s.progress.b0.completed,0);assert.equal(s.progress.valid,0);assert.equal(s.progress.not_run,228);
}));

test('unrevealed holdout receipt details do not reach resource projection',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{attempt:'local-b0-r2r-holdout-g00-a1'})]});
  write(root,'private/habitat/local-b0-v1/observed/latest-facts.private.json',{facts:[fact({cohort:'holdout',job_group:'holdout-g00',worker:{gpu:[{name:'SECRET_SCORE_OR_MEDIA'}]}})]});
  const f=buildResourceFacts(root,run,[event('trial_finished',{split:'holdout'})]);assert.equal(JSON.stringify(f).includes('SECRET'),false);assert.equal(f.workers[0].formal_successes,null);assert.equal(f.workers[0].trial_receipts,0);
}));

test('registered result references connect measured hardware and scheduler time without exporting private fields',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{result_receipt:'reports/job-one.json'})]});
  write(root,'reports/job-one.json',{gpu:[{model:'Measured GPU',uuid:'PRIVATE_UUID'}],scheduled_running_seconds:600,resources_released_all:true,prompt:'PRIVATE_PROMPT'});
  const f=buildResourceFacts(root,run);assert.equal(f.workers[0].gpu_model,'Measured GPU');assert.equal(f.workers[0].gpu_hours,1/6);assert.equal(f.workers[0].reported_task_release,true);assert.equal(f.summary.gpu_hours_unknown_jobs,0);assert.equal(JSON.stringify(f).includes('PRIVATE_'),false);
}));

test('exact owned task scheduler log connects missing GPUh; unrelated task status is ignored',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{task_id:23,ended_at:null,terminal_event_receipt:'control/job-terminal.log'})]});
  fs.writeFileSync(path.join(root,'control/job-terminal.log'),'2026-09-18 02:00:00.000 [INFO] Updated task 999 status to RUNNING\n2026-09-18 02:10:00.000 [INFO] Updated task 23 status to RUNNING\n2026-09-18 02:30:00.000 [INFO] Updated task 23 status to SUCCEEDED\n');
  const f=buildResourceFacts(root,run);assert.equal(f.workers[0].gpu_hours,1/3);assert.equal(f.workers[0].gpu_hours_basis,'owned_task_scheduler_terminal_log_UTC');assert.equal(f.workers[0].started_at,'2026-09-18T02:10:00.000+00:00');assert.equal(f.workers[0].ended_at,'2026-09-18T02:30:00.000+00:00');
}));

test('registered scheduler receipt binds missing task ID; another job cannot supply that binding',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{scheduler_status_receipt:'reports/scheduler.json',terminal_event_receipt:'control/job-terminal.log'})]});
  write(root,'reports/scheduler.json',{id:1,tasks:[{id:23,job_id:1,status:'SUCCEEDED'}]});
  fs.writeFileSync(path.join(root,'control/job-terminal.log'),'2026-09-18 02:10:00.000 [INFO] Updated task 23 status to RUNNING\n2026-09-18 02:30:00.000 [INFO] Updated task 23 status to SUCCEEDED\n');
  let f=buildResourceFacts(root,run);assert.equal(f.workers[0].gpu_hours,1/3);assert.equal(f.workers[0].scheduler_task_id,23);
  write(root,'reports/scheduler.json',{id:2,tasks:[{id:23,job_id:2,status:'SUCCEEDED'}]});
  f=buildResourceFacts(root,run);assert.equal(f.workers[0].gpu_hours,null);assert.equal(f.workers[0].scheduler_task_id,null);
}));

test('worker valid counts share metric rules for unadmitted, invalidated, nonboolean and timeout receipts',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{attempt:'local-b0-r2r-dev-g00-a1'})]});
  write(root,'private/habitat/local-b0-v1/observed/latest-facts.private.json',{facts:[fact()]});
  const cases=[
    {admitted:false,status:'completed',success:false,expected:0},
    {admitted:true,status:'invalidated',success:false,expected:0},
    {admitted:true,status:'completed',success:1,expected:0},
    {admitted:true,status:'timed_out',success:true,expected:0},
    {admitted:true,status:'timed_out',success:false,expected:1},
  ];
  for(const c of cases){const events=[...(c.admitted?[event('trial_admitted')]:[]),event('trial_finished',{payload:{benchmark_condition:condition,scored:true,status:c.status,success:c.success}})];const f=buildResourceFacts(root,run,events),s=project(run,events);assert.equal(f.workers[0].formal_valid,c.expected);assert.equal(f.workers[0].formal_valid,s.progress.valid);}
}));

test('ambiguous valid retries across workers are excluded from both workers and formal totals',()=>withRoot(root=>{
  write(root,'control/jobs.json',{jobs:[job(1,{attempt:'local-b0-r2r-dev-g00-a1'}),job(2,{attempt:'local-b0-r2r-dev-g01-a1'})]});
  write(root,'private/habitat/local-b0-v1/observed/latest-facts.private.json',{facts:[fact(),fact({job_group:'dev-g01',receipt:{...fact().receipt,trial_id:'t2'}})]});
  const events=[event('trial_admitted'),event('trial_finished'),event('trial_admitted',{attempt_id:'t2',event_id:'a2'}),event('trial_finished',{attempt_id:'t2',event_id:'f2'})];
  const f=buildResourceFacts(root,run,events),s=project(run,events);assert.deepEqual(f.workers.map(w=>w.formal_valid),[0,0]);assert.equal(s.progress.valid,0);assert.equal(s.health.ambiguous_scored_units,1);
}));

test('malformed compact facts are explicit gaps and mismatched event IDs cannot impersonate receipts',()=>withRoot(root=>{
  write(root,'private/habitat/local-b0-v1/observed/latest-facts.private.json',{facts:[null,fact()]});
  const f=buildResourceFacts(root,run,[event('trial_admitted',{model:run.models[1]}),event('trial_finished')]);
  assert.equal(f.receipt_bridge.status,'gap');assert.equal(f.receipt_bridge.invalid_compact_receipts,1);assert.equal(f.receipt_bridge.missing_admission_events,1);assert.equal(f.receipt_bridge.missing_terminal_events,0);
}));

test('identical facts do not create snapshot churn across collector restart or nested generated_at changes',()=>withRoot(root=>{
  write(root,'run.json',run);let c=new Collector(root);const first=c.collect();c.close();const file=path.join(root,'reports/report_snapshot.json'),before=fs.statSync(file).mtimeMs;
  c=new Collector(root);const second=c.collect();c.close();assert.equal(second.snapshot_id,first.snapshot_id);assert.equal(second.generated_at,first.generated_at);assert.equal(fs.statSync(file).mtimeMs,before);
  const a=project(run,[],[],{},{},{snapshot_id:'stable',generated_at:'2026-01-01T00:00:00Z'}),b=project(run,[],[],{},{},{snapshot_id:'stable',generated_at:'2026-09-18T00:00:00Z'});assert.equal(a.snapshot_id,b.snapshot_id);
}));

test('projection orders offset timestamps by actual instant',()=>{
  const older={...event('candidate'),event_id:'old',occurred_at:'2026-09-18T10:00:00+08:00',payload:{decision:'old'}};
  const newer={...older,event_id:'new',occurred_at:'2026-09-18T02:30:00Z',payload:{decision:'new'}};
  assert.equal(project(run,[newer,older]).candidates[0].decision,'new');
});

test('invalid and naive source timestamps stay visibly degraded across idle polls and restart until repaired',()=>withRoot(root=>{
  write(root,'run.json',run);const file=path.join(root,'results/events/test.jsonl');fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,JSON.stringify(event('trial_admitted',{occurred_at:'2026-09-18T02:31:00'}))+'\n');
  let c=new Collector(root);let s=c.collect();assert.equal(s.progress.admitted,0);assert.equal(s.health.collector_status,'degraded');const firstId=s.snapshot_id;
  assert.equal(c.collect().health.collector_status,'degraded');assert.equal(c.collect().snapshot_id,firstId);c.close();
  c=new Collector(root);assert.equal(c.collect().health.collector_status,'degraded');c.close();
  fs.writeFileSync(file,JSON.stringify(event('trial_admitted'))+'\n');
  c=new Collector(root);s=c.collect();assert.equal(s.progress.admitted,1);assert.equal(s.health.collector_status,'healthy');assert.equal(s.health.ingest_errors.length,0);c.close();
}));
