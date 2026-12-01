import {createHash} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readResourceReceipts} from '../src/resource-receipts.mjs';
import {buildResourceFacts} from '../src/resources.mjs';
const run={run_id:'t',models:['qwen3.8-flash'],baseline_candidate_id:'B0-local-v1',baseline_candidates_by_suite:{'HM3D ObjectNav':'B0-local-objectnav-v1'}};
const condition={condition_id:'navigation-local-frozen-v1',official_equivalence:false};
const write=(r,p,v)=>{p=path.join(r,p);fs.mkdirSync(path.dirname(p),{recursive:true});fs.writeFileSync(p,JSON.stringify(v));};
const fixture=fn=>{const root=fs.mkdtempSync(path.join(os.tmpdir(),'resource-ns-'));try{fn(root);}finally{fs.rmSync(root,{recursive:true});}};
function fact(id,candidate,suite='r2r_ce',scored=true){return{cohort:'dev',job_group:'dev-g00',wire:[],body_admission_event:true,condition,worker:{gpu:[{name:'Measured GPU'}]},receipt:{trial_id:id,unit_id:id,model:run.models[0],candidate_id:candidate,suite,scored,admitted:true,released:true,finished_at:'2026-09-18T00:00:01Z'}};}
test('all namespaces join exact owned queue attempts and P3 authoring stays unscored',()=>fixture(root=>{
 const groups=[['local-b0-v1','local-b0-r2r-dev-g00-a1','B0-local-v1','r2r_ce'],['local-rxr-b0-v1','local-b0-rxr-dev-g00-a1','B0-local-v1','rxr_ce'],['local-objectnav-b0-v1','local-b0-objectnav-dev-g00-a1','B0-local-objectnav-v1','hm3d_objectnav'],['p3-selection-v1','p3-r2r-dev-g00-a1','P3-local-v1','r2r_ce']];
 const jobs=[];for(const [i,[ns,attempt,candidate,suite]]of groups.entries()){jobs.push({job_id:i+1,run_id:'t',attempt,status:'SUCCEEDED',gpus:1});write(root,`private/habitat/${ns}/observed/latest-facts.private.json`,{facts:[fact(String(i),candidate,suite)]});write(root,`control/habitat/${ns}/queue.json`,{tasks:[{attempt,output:`/private/${ns}/results/dev-g00`}]});}
 const p3=fact('authoring','P3-execution-terminal','r2r_ce',false);write(root,'private/habitat/prompt-authoring-a3/comparison-facts.private.json',{facts:[{...p3,arm:'P3',source_path:'/nas/habitat/prompt-authoring-a3/results/dev-g00/s0/t/receipt.private.json',diagnostics:{body_admission_event:true}},{...fact('control','B0-local-v1'),arm:'B0'}]});jobs.push({job_id:5,run_id:'t',attempt:'prompt-authoring-a3-p3-g00-a1',status:'SUCCEEDED',gpus:1});write(root,'control/jobs.json',{jobs});
 const f=readResourceReceipts(root,run);assert.equal(f.facts.length,5);assert.equal(f.invalid,0);const r=buildResourceFacts(root,run);assert.equal(r.workers.length,5);assert.equal(r.workers.reduce((n,w)=>n+w.trial_receipts,0),5);assert.equal(r.receipt_bridge.observed_receipts,3);assert.equal(r.workers[4].unscored_trial_receipts,1);assert.equal(r.workers[4].formal_valid,0);assert.equal(r.workers[4].formal_successes,null);assert.equal(r.summary.observed_gpu_hours,null);
}));
test('ambiguous queue or source scored mismatch cannot attach a receipt to a job',()=>fixture(root=>{
 write(root,'private/habitat/local-rxr-b0-v1/observed/latest-facts.private.json',{facts:[fact('rxr','B0-local-v1','rxr_ce')]});write(root,'control/habitat/local-rxr-b0-v1/queue.json',{tasks:[{attempt:'wrong',output:'/results/dev-g00'}]});assert.equal(readResourceReceipts(root,run).invalid,1);
 write(root,'private/habitat/prompt-authoring-a3/comparison-facts.private.json',{facts:[{...fact('p3','P3-execution-terminal'),arm:'P3',source_path:'/nas/habitat/prompt-authoring-a3/results/dev-g00/s/t/receipt.private.json'}]});assert.equal(readResourceReceipts(root,run).invalid,2);
}));

test('recovered scheduler evidence is exact task bound, hash checked and independent of submit time',()=>fixture(root=>{
 const rel='private/habitat/resource-recovery-a1/scheduler/job-17.log';const logfile=path.join(root,rel);fs.mkdirSync(path.dirname(logfile),{recursive:true});
 const log='2026-09-18T00:01:00Z Task #37 claimed for Job #17\n2026-09-18 00:10:00.000 [INFO] Updated task 37 status to RUNNING\n2026-09-18 00:20:00.000 [INFO] Updated task 37 status to SUCCEEDED\n';fs.writeFileSync(logfile,log);
 const job={job_id:17,run_id:'t',attempt:'owned',status:'SUCCEEDED',gpus:1,submitted_at:'2026-09-18T00:00:00Z',ended_at:'2026-09-18T00:20:01Z'};write(root,'control/jobs.json',{jobs:[job]});
 const row={job_id:17,run_id:'t',attempt:'owned',task_id:37,scheduler_started_at:'2026-09-18T00:10:00.000+00:00',scheduler_ended_at:'2026-09-18T00:20:00.000+00:00',terminal_status:'SUCCEEDED',timing_basis:'owned_task_scheduler_log_UTC',evidence:[{path:rel,sha256:createHash('sha256').update(log).digest('hex')}],gpu_models:[]};
 write(root,'reports/resource-recovery-a1/index.json',{run_id:'t',rows:[row]});let f=buildResourceFacts(root,run);assert.equal(f.workers[0].gpu_hours,1/6);assert.equal(f.workers[0].submitted_lifecycle_gpu_hours_upper_bound,1/3);assert.equal(f.workers[0].gpu_model,null);
 row.scheduler_started_at='2026-09-18T00:00:00.000+00:00';write(root,'reports/resource-recovery-a1/index.json',{run_id:'t',rows:[row]});assert.equal(buildResourceFacts(root,run).workers[0].gpu_hours,null);
 row.scheduler_started_at='2026-09-18T00:10:00.000+00:00';row.task_id=999;write(root,'reports/resource-recovery-a1/index.json',{run_id:'t',rows:[row]});assert.equal(buildResourceFacts(root,run).workers[0].gpu_hours,null);
 row.task_id=37;write(root,'reports/resource-recovery-a1/index.json',{run_id:'t',rows:[row]});fs.appendFileSync(logfile,'changed');assert.equal(buildResourceFacts(root,run).workers[0].gpu_hours,null);
}));

test('OVON baseline and P3 RxR score namespaces retain distinct baseline eligibility',()=>fixture(root=>{
 const configured={...run,baseline_candidates_by_suite:{...run.baseline_candidates_by_suite,'HM3D-OVON':'B0-local-ovon-v1'}};
 write(root,'control/jobs.json',{jobs:[{job_id:1,run_id:'t',attempt:'local-b0-ovon-dev-g00-a1',status:'RUNNING',gpus:1},{job_id:2,run_id:'t',attempt:'p3-rxr-selection-g00-a1',status:'RUNNING',gpus:1}]});
 write(root,'private/habitat/local-ovon-b0-v1/observed/latest-facts.private.json',{facts:[fact('ovon','B0-local-ovon-v1','hm3d_ovon')]});
 write(root,'private/habitat/p3-rxr-selection-v1/observed/latest-facts.private.json',{facts:[{...fact('p3rxr','P3-local-v1','rxr_ce'),cohort:'selection',job_group:'selection-g00'}]});
 const r=buildResourceFacts(root,configured);assert.equal(r.workers.reduce((n,w)=>n+w.trial_receipts,0),2);assert.equal(r.receipt_bridge.observed_receipts,1);assert.equal(r.receipt_bridge.invalid_compact_receipts,0);
}));
test('root-owned raw authoring and G1 receipts expose hardware with unknown boundary release preserved',()=>fixture(root=>{
 write(root,'control/jobs.json',{jobs:[{job_id:1,run_id:'t',attempt:'ovon-native-a1-g00-a2',status:'SUCCEEDED',gpus:1},{job_id:2,run_id:'t',attempt:'g1-semantic-native-a3',status:'FAILED',gpus:1}]});
 write(root,'control/habitat/ovon-native-a1/queue.json',{tasks:[{attempt:'ovon-native-a1-g00-a2',output:'/ns/results/dev-g00'}]});
 write(root,'private/habitat/ovon-native-a1/s0/t/receipt.private.json',fact('rawovon','native-ovon','hm3d_ovon',false).receipt);write(root,'private/habitat/ovon-native-a1/worker-input-receipt.json',{gpu:[{name:'Measured L20Z'}]});
 write(root,'control/g1/semantic-native-a3/queue.json',{tasks:[{attempt:'g1-semantic-native-a3'}]});
 const dir='control/g1/semantic-native-a3/recovered-private/qwen3_8-flash';write(root,dir+'/result.json',{model:run.models[0],scored:false,split:'dev',task_id:'task',status:'timeout',native:{trialId:'g1native',nativePromptAccepted:true}});write(root,dir+'/runtime/run.json',{gpuIdentity:'0, private-uuid, private-pci, Measured RTX 4090, driver'});
 const r=buildResourceFacts(root,run);assert.equal(r.workers[0].trial_receipts,1);assert.equal(r.workers[1].trial_receipts,1);assert.equal(r.workers[1].gpu_model,'Measured RTX 4090');assert.equal(r.workers[1].trial_release_known,false);assert.equal(r.workers.reduce((n,w)=>n+w.formal_valid,0),0);assert.equal(r.receipt_bridge.observed_receipts,0);assert.equal(JSON.stringify(r).includes('private-uuid'),false);
}));

test('scored GOAT/EQA and their raw pilots coexist without baseline aliasing',()=>fixture(root=>{
 const configured={...run,baseline_candidates_by_suite:{GOAT:'B0-local-goat-v1','MP3D-EQA':'B0-local-eqa-v1'}};const jobs=[];
 for(const [i,alias]of ['goat','eqa'].entries()){
  const ns=`local-${alias}-b0-v1`,candidate=`B0-local-${alias}-v1`,suite=alias==='goat'?'goat_bench':'mp3d_eqa';
  const scoredAttempt=`local-b0-${alias}-dev-g00-a1`,pilotAttempt=`local-${alias}-native-a1-g00-a1`;
  jobs.push({job_id:2*i+1,run_id:'t',attempt:scoredAttempt,status:'SUCCEEDED',gpus:1},{job_id:2*i+2,run_id:'t',attempt:pilotAttempt,status:'SUCCEEDED',gpus:1});
  write(root,`private/habitat/${ns}/observed/latest-facts.private.json`,{facts:[fact(alias,candidate,suite)]});
  write(root,`private/habitat/${ns}/native-recovered-a1/s0/pilot/receipt.private.json`,fact(alias+'pilot','B0-'+alias+'-native-a1',suite,false).receipt);
  write(root,`control/habitat/${ns}/native-mission-queue.json`,{tasks:[{attempt:pilotAttempt,output:'/native/results/dev-g00'}]});
 }
 write(root,'control/jobs.json',{jobs});const f=buildResourceFacts(root,configured);assert.equal(f.receipt_bridge.invalid_compact_receipts,0);assert.equal(f.receipt_bridge.observed_receipts,2);assert.equal(f.workers.reduce((n,w)=>n+w.trial_receipts,0),4);assert.equal(f.workers.reduce((n,w)=>n+w.unscored_trial_receipts,0),2);
}));
test('M1 comparison references and G1 a5/a6 keep authoring separate and hardware missing',()=>fixture(root=>{
 write(root,'control/jobs.json',{jobs:[{job_id:1,run_id:'t',attempt:'action-feedback-m1-dev-g00-a1',status:'SUCCEEDED',gpus:1},{job_id:2,run_id:'t',attempt:'g1-semantic-native-a5',status:'FAILED',gpus:1},{job_id:3,run_id:'t',attempt:'g1-semantic-native-a6',status:'RUNNING',gpus:1}]});
 const m=fact('m1','M1-measured-action-feedback','hm3d_objectnav',false);write(root,'private/habitat/action-feedback-m1/comparison-facts.private.json',{facts:[{...m,arm:'M1',source_path:'/nas/habitat/action-feedback-m1/results/dev-g00/s0/t/receipt.private.json',diagnostics:{body_admission_event:true}},{...fact('oldB0','B0-local-objectnav-v1'),arm:'B0'}]});
 for(const version of ['a5','a6'])write(root,`control/g1/semantic-native-${version}/queue.json`,{tasks:[{attempt:`g1-semantic-native-${version}`}]});
 write(root,'control/g1/semantic-native-a5/recovered-private/qwen3_8-flash/result.json',{model:run.models[0],scored:false,split:'dev',task_id:'task',status:'timeout',native:{trialId:'g1a5',nativePromptAccepted:true}});
 const f=buildResourceFacts(root,run);assert.equal(f.receipt_bridge.observed_receipts,0);assert.equal(f.receipt_bridge.invalid_compact_receipts,0);assert.deepEqual(f.workers.map(w=>w.trial_receipts),[1,1,0]);assert.ok(f.workers.every(w=>w.formal_valid===0));assert.equal(f.workers[1].gpu_model,null);assert.equal(f.workers[2].gpu_model,null);assert.equal(JSON.stringify(f).includes('oldB0'),false);
}));
