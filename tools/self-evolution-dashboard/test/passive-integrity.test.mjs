import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {passiveTokenIntegrity, tokenIssues} from '../src/passive-integrity.mjs';
const sid='01a0d992-0326-7bc1-a464-4db5c89f642f';
function fixture(t) {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'passive-integrity-'));
 t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
 const dir=path.join(home,'sessions/2026/09/26');fs.mkdirSync(dir,{recursive:true});
 return {home,file:path.join(dir,`rollout-2026-09-26T01-00-00-${sid}.jsonl`)};
}
function token(at,input,output,totalInput,totalOutput) {
 return JSON.stringify({timestamp:at,type:'event_msg',payload:{type:'token_count',info:{last_token_usage:{input_tokens:input,cached_input_tokens:0,output_tokens:output,reasoning_output_tokens:0,total_tokens:input+output},total_token_usage:{input_tokens:totalInput,cached_input_tokens:0,output_tokens:totalOutput,reasoning_output_tokens:0,total_tokens:totalInput+totalOutput}}}})+'\n';
}
function snapshot(){return {run:{t0:'2026-09-25T17:00:00Z'},dashboard:{sessions:[{id:sid,model:'gpt-6-astra',provider:'fixture',status:'running',started_at:'2026-09-25T17:00:00Z'}],usage_timeline:[]}};}
test('session tail samples deduplicate repeated checkpoints and retain only latest cumulative totals',t=>{
 const {home,file}=fixture(t),first=token('2026-09-25T17:10:00Z',100,10,100,10);
 fs.writeFileSync(file,first+first+token('2026-09-25T17:12:00Z',200,20,300,30));
 const source=snapshot();source.dashboard.sessions.push({...source.dashboard.sessions[0]});
 source.dashboard.usage_timeline=[{id:'settled',model:'gpt-6-astra',provider:'fixture',input_tokens:100,output_tokens:10}];
 const before=JSON.stringify(source),view=passiveTokenIntegrity(source,{codexHome:home,now:Date.parse('2026-09-25T17:15:00Z')});
 assert.equal(JSON.stringify(source),before);assert.equal(view.live.sources.length,1);assert.equal(view.live.sampled_observations,2);
 assert.equal(view.live.sources[0].total_token_usage.total_tokens,330);
 assert.equal(view.live.sources[0].latest_checkpoint_at,'2026-09-25T17:12:00Z');
 assert.equal(view.live.output_tokens,30);assert.equal(view.settled.models[0].output_tokens,10);
 assert.equal(view.settled.models[0].known_requests,null);assert.equal(view.model_calls,0);assert.equal(view.anomaly_count,0);
 fs.appendFileSync(file,token('2026-09-25T17:13:00Z',50,5,350,35));
 const changed=passiveTokenIntegrity(source,{codexHome:home,now:Date.parse('2026-09-25T17:15:00Z')});
 assert.equal(changed.live.sources[0].total_token_usage.total_tokens,385);assert.equal(changed.live.sampled_observations,3);
});
test('latest cumulative checkpoint is available even when event omits last usage',t=>{
 const {home,file}=fixture(t);fs.writeFileSync(file,JSON.stringify({timestamp:'2026-09-25T17:12:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:900,output_tokens:80,total_tokens:980}}}})+'\n');
 const view=passiveTokenIntegrity(snapshot(),{codexHome:home,now:Date.parse('2026-09-25T17:15:00Z')});
 assert.equal(view.live.sources[0].status,'CONNECTED');assert.equal(view.live.sources[0].total_token_usage.total_tokens,980);assert.equal(view.live.sampled_observations,0);
 assert.equal(view.live.sources[0].total_token_usage.cached_input_tokens,null);
});
test('missing fields remain unknown, detector usage is excluded and contradictions have concrete reasons',()=>{
 const view=passiveTokenIntegrity({dashboard:{usage_timeline:[{id:'missing',model:'m',provider:'p',input_tokens:null,output_tokens:null},{id:'bad',model:'m',provider:'p',input_tokens:10,output_tokens:2,cached_input_tokens:11},{id:'probe',role:'integrity_probe',model:'m',input_tokens:99,output_tokens:99}]}});
 assert.equal(view.settled.receipts,2);assert.equal(view.settled.coverage,.5);assert.equal(view.settled.models[0].input_tokens,10);
 assert.equal(view.status,'WARNING');assert.equal(view.anomalies[0].code,'CACHE_EXCEEDS_INPUT');
 assert.deepEqual(tokenIssues({input_tokens:null,output_tokens:null}),[]);
 assert.deepEqual(tokenIssues({input_tokens:3,output_tokens:2,total_tokens:9,reasoning_tokens:3}).map(i=>i.code),['REASONING_EXCEEDS_OUTPUT','TOTAL_MISMATCH']);
});
test('only bound sessions and post-start events appear; incomplete final lines are ignored',t=>{
 const {home,file}=fixture(t);fs.writeFileSync(file,token('2026-09-25T16:00:00Z',200,20,200,20)+token('2026-09-25T17:12:00Z',10,1,210,21)+'{"timestamp":');
 const view=passiveTokenIntegrity(snapshot(),{codexHome:home,now:Date.parse('2026-09-25T17:15:00Z')});
 assert.equal(view.live.sampled_observations,1);assert.equal(view.live.output_tokens,1);
 const unbound=passiveTokenIntegrity({dashboard:{sessions:[]}},{codexHome:home});assert.equal(unbound.live.sources.length,0);
});
test('compaction context-size checkpoints retain cumulative usage without false accounting warning',t=>{
 const {home,file}=fixture(t),event=JSON.parse(token('2026-09-25T17:12:00Z',0,0,1000,50));
 event.payload.info.last_token_usage.total_tokens=42000;
 fs.writeFileSync(file,JSON.stringify({timestamp:'2026-09-25T17:11:59.900Z',type:'compacted',payload:{}})+'\n'+JSON.stringify(event)+'\n');
 const view=passiveTokenIntegrity(snapshot(),{codexHome:home,now:Date.parse('2026-09-25T17:15:00Z')});
 assert.equal(view.live.sources[0].total_token_usage.total_tokens,1050);assert.equal(view.live.sources[0].context_only_checkpoints,1);
 assert.equal(view.live.sampled_observations,0);assert.equal(view.anomaly_count,0);
});
