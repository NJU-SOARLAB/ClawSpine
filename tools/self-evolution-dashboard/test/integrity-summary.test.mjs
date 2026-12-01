import test from 'node:test';import assert from 'node:assert/strict';
import {currentIntegrityEpoch,integritySummary} from '../src/integrity-summary.mjs';
test('current route only, incomplete tests and stale evidence have honest compact labels',()=>{
 const now=Date.parse('2026-09-28T16:00:00Z'),epoch={epoch_id:'sol',route_fingerprint:'route',requested_model:'gpt-6-sol',identity_status:'VERIFIED',serving_integrity_status:'VERIFIED',last_verification:{timestamp:'2026-09-28T15:55:00Z',result:{probability:.91}},last_aig:{complete:true},aig_policy:{serving_integrity_status:'VERIFIED',warnings:[{}]}};
 const i={configuration:{model:'gpt-6-sol',route_fingerprint:'route'},epochs:[epoch],periodic_monitor:{enabled:true,status:'SCHEDULED',interval_seconds:1800},probe_cost:{integrity_input_tokens:100,integrity_output_tokens:10},aig:{cost:{aig_input_tokens:200,aig_output_tokens:20}}};
 assert.equal(integritySummary(i,now).identity,'匹配');assert.equal(integritySummary(i,now).service,'通过 · 计量提示');assert.equal(integritySummary(i,now).tokens,330);
 assert.equal(currentIntegrityEpoch({...i,configuration:{model:'gpt-6-astra',route_fingerprint:'route'}}),null);
 assert.equal(currentIntegrityEpoch({...i,configuration:{model:'gpt-6-sol',route_fingerprint:'rotated'}}),null);
 assert.equal(integritySummary({...i,epochs:[{...epoch,last_aig:{complete:false}}]},now).service,'检测未完成');
 assert.equal(integritySummary(i,now+3600001).identity,'结果待更新');
});

import {modeltraceMatch} from '../src/modeltrace-policy.mjs';
test('each Astra/Sol probability threshold is inclusive and never certifies unsupported or missing samples',()=>{
 const policy={accepted_models:['gpt-6-astra','gpt-6-sol'],min_probability:.8};
 const result=(a,s)=>({used_outputs:1,prediction:'gpt-6-astra',results:[{model:'gpt-6-astra',probability:a},{model:'gpt-6-sol',probability:s}]});
 assert.equal(modeltraceMatch(result(.6,.2),'gpt-6-sol',policy).status,'SUSPECT');
 assert.equal(modeltraceMatch(result(.8,.1),'gpt-6-sol',policy).status,'VERIFIED');
 assert.equal(modeltraceMatch(result(.1,.8),'gpt-6-sol',policy).matched_model,'gpt-6-sol');
 assert.equal(modeltraceMatch(result(.599,.2),'gpt-6-sol',policy).status,'SUSPECT');
 assert.equal(modeltraceMatch(result(.99,.005),'gpt-6-sol',policy).status,'VERIFIED');
 assert.equal(modeltraceMatch({},'gpt-6-sol',policy).status,'UNKNOWN');
 assert.equal(modeltraceMatch(result(.9,.1),'gpt-6-luna',policy),null);
});
