import test from 'node:test';import assert from 'node:assert/strict';
import {schedulerFact} from '../src/v2-resource-facts.mjs';
test('late same-attempt terminal evidence releases allocation while retaining original failure',()=>{
 const input={attempt:{id:'t-1',task_id:'t',ended_at:100},task:{state:'unavailable',remote_reconciliation:{attempt_id:'t-1',job_id:1234,run_id:'same',terminal:true,state:'STOPPED',observed_at:200}},result:{outcome:'external_blocked',scheduler:{job_id:1234,run_id:'same',state:'STOPPING'},release:{scheduler_released:false}},process:{}};
 let fact=schedulerFact(input);assert.equal(fact.state,'external_blocked');assert.equal(fact.scheduler_state,'STOPPED');assert.equal(fact.scheduler_allocation_released,true);assert.equal(fact.scheduler_observed_at,new Date(200000).toISOString());
 input.task.remote_reconciliation.attempt_id='different-attempt';fact=schedulerFact(input);assert.equal(fact.scheduler_allocation_released,false);
 input.task.remote_reconciliation.attempt_id='t-1';input.task.remote_reconciliation.job_id=999;fact=schedulerFact(input);assert.equal(fact.scheduler_allocation_released,false);
});
