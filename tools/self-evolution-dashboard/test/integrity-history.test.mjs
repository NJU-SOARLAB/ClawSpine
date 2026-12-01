import test from 'node:test';import assert from 'node:assert/strict';
import {integrityHistory} from '../src/integrity-history.mjs';
test('history shows only real samples, attributes probe deltas and preserves mismatches across model switches',()=>{
 const epochs=[{epoch_id:'a',requested_model:'gpt-6-astra',start_time:'2026-09-28T15:00:00Z'},{epoch_id:'s',requested_model:'gpt-6-sol',start_time:'2026-09-28T15:30:00Z'}];
 const verifications=[{id:1,epoch_id:'a',at:'2026-09-28T15:10:00Z',body:{mode:'FAST',verdict:'FAST_PASS',result:{prediction:'gpt-6-astra',used_outputs:1}}},{id:2,epoch_id:'s',at:'2026-09-28T15:40:00Z',body:{mode:'FAST',verdict:'FAST_SUSPECT',result:{prediction:'gpt-6-astra',used_outputs:1},aig:{complete:true,serving_integrity_status:'VERIFIED'}}}];
 const probes=[{epoch_id:'a',at:'2026-09-28T15:01:00Z',body:{input_tokens:100,output_tokens:10}},{epoch_id:'s',at:'2026-09-28T15:31:00Z',body:{kind:'modeltrace',input_tokens:20,output_tokens:2}},{epoch_id:'s',at:'2026-09-28T15:39:00Z',body:{kind:'aig',cost:{aig_input_tokens:30,aig_output_tokens:3}}}];
 const x=integrityHistory(verifications,probes,epochs);assert.equal(x.total,2);assert.equal(x.review_count,1);assert.equal(x.records[0].model,'gpt-6-sol');assert.equal(x.records[0].prediction,'gpt-6-astra');assert.equal(x.records[0].tokens,55);assert.equal(x.records[1].tokens,110);
 assert.deepEqual(integrityHistory([],[],epochs),{total:0,review_count:0,records:[]});
});
