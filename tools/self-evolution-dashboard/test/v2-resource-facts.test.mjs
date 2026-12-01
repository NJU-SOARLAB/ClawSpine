import test from 'node:test';
import assert from 'node:assert/strict';
import {schedulerFact,legacyResourceFacts} from '../src/v2-resource-facts.mjs';
const base={attempt:{id:'a',task_id:'t',started_at:100,ended_at:null,measured_gpu_hours:null},task:{kind:'evaluate',state:'running',model:'qwen'},result:{},process:{}};
test('actual journal gives pending/running allocation and GPU count before result exists',()=>{
 const w=schedulerFact({...base,journal:{job_id:123,state:'RUNNING',num_gpus:1,cluster:'queue',updated_at:110}});
 const {workers,resources}=legacyResourceFacts({dashboard:{status:'ready',workers:[w]}});
 assert.equal(workers[0].status,'RUNNING');assert.equal(workers[0].terminal,false);assert.equal(workers[0].gpus,1);
 assert.equal(resources.registered_jobs,1);assert.equal(resources.running_jobs,1);assert.equal(resources.observed_gpu_hours,null);
 assert.equal(resources.gpu_hours_unknown_jobs,1);assert.equal(resources.hardware_known_jobs,0);
});
test('CPU attempts excluded and lifecycle upper bound never becomes measured GPU time',()=>{
 const gpu=schedulerFact({...base,attempt:{...base.attempt,ended_at:200},result:{outcome:'completed',gpu_hours_lifecycle_upper:.2,release:{scheduler_released:true}},journal:{job_id:123,state:'SUCCEEDED',num_gpus:1},hardware:'RTX 4090'});
 const cpu=schedulerFact({...base,task:{kind:'proposal',state:'done'},process:{pid:42}});
 const x=legacyResourceFacts({resources:{measured_gpu_hours:0},dashboard:{status:'ready',workers:[gpu,cpu,gpu]}});
 assert.equal(x.workers.length,1);assert.equal(x.resources.local_attempts_excluded,1);assert.equal(x.resources.terminal_jobs,1);
 assert.equal(x.resources.observed_gpu_hours,null);assert.equal(x.resources.submitted_lifecycle_gpu_hours_upper_bound,.2);
 assert.equal(x.workers[0].scheduler_allocation_released,true);assert.equal(x.workers[0].gpu_model,'RTX 4090');
});
test('scores and release are independent of scheduler success',()=>{
 const w=schedulerFact({...base,result:{evaluations:[{valid:true,success:false},{valid:false,success:null}],scheduler:{job_id:1,state:'SUCCEEDED'}}});
 assert.equal(w.formal_valid,1);assert.equal(w.formal_successes,0);assert.equal(w.trial_release_known,false);assert.equal(w.reported_task_release,null);
 const mismatch=schedulerFact({...base,result:{scheduler:{job_id:1,state:'FAILED'}},journal:{job_id:2,state:'SUCCEEDED'}});
 assert.equal(mismatch.scheduler_state,'FAILED');
});

import {gpuReferenceRows} from '../src/expenses.mjs';
test('submitted cluster supplies hardware before bootstrap, masked labels retain evidence and exact observations win',()=>{
 const w=schedulerFact({...base,journal:{job_id:123,state:'RUNNING',num_gpus:1,cluster:'baidu_bj_rtx6000',updated_at:110}});
 const view=legacyResourceFacts({dashboard:{status:'ready',workers:[w]}});
 assert.equal(view.workers[0].gpu_model,'NVIDIA RTX 6000');assert.equal(view.resources.hardware_unknown_jobs,0);
 const rows=gpuReferenceRows([{...view.workers[0],gpu_model:'NVIDIA RPBZZZ6',hardware_basis:'bootstrap_nvidia_smi'}]);
 assert.equal(rows[0].reported_gpu_model,'NVIDIA RPBZZZ6');assert.equal(rows[0].effective_gpu_model,'NVIDIA RTX 6000');
 assert.equal(rows[0].rate_per_gpu_hour_cny,7.35);assert.equal(rows[0].amount_cny,null);
 const exact=gpuReferenceRows([{...view.workers[0],gpu_model:'NVIDIA RTX 4090',hardware_basis:'bootstrap_nvidia_smi',gpu_hours:2}]);
 assert.equal(exact[0].effective_gpu_model,'NVIDIA RTX 4090');assert.equal(exact[0].amount_cny,3.96);
});
