import test from 'node:test';
import assert from 'node:assert/strict';
import {partitionSessionUsage} from '../src/codex-usage-allocation.mjs';
const sid='s',time=n=>`2026-09-18T00:0${n}:00Z`;
const u=(input,output=10,cached=0,reasoning=2)=>({input_tokens:input,output_tokens:output,total_tokens:input+output,cached_tokens:cached,reasoning_tokens:reasoning,cache_write_tokens:0});
const setting=(n,provider,model='gpt-6-astra')=>({session_id:sid,occurred_at:time(n),actual_provider_id:provider,model,service_tier:'default',turn_id:'t'+n,origin:'turn_context',setting_id:'s'+n});
const checkpoint=(n,usage,extra={})=>({session_id:sid,occurred_at:time(n),checkpoint_id:'c'+n,usage,...extra});
const group=observations=>({session_id:sid,model:'gpt-6-astra',observations:observations.map(c=>({...c,...c.usage}))});
const total=rows=>rows.reduce((n,r)=>n+(r.total_tokens||0),0);
test('actual request binding partitions provider switches without moving old cumulative usage',()=>{
 const settings=[setting(0,'openai'),setting(2,'krill')];const a=checkpoint(1,u(100),{request:{usage:u(100),occurred_at:time(1),turn_id:'t0',request_id:'r1'}}),b=checkpoint(3,u(180,20,50,5),{request:{usage:u(80,10,50,3),occurred_at:time(3),turn_id:'t2',request_id:'r2'}});
 const facts={settings,checkpoints:[a,b],quota_snapshots:[{session_id:sid,occurred_at:time(1),actual_provider_id:'openai',plan_type:'pro'}]};
 const {allocations}=partitionSessionUsage(group([a,b]),facts);assert.equal(total(allocations),200);assert.equal(allocations[0].provider,'openai_codex_subscription');assert.equal(allocations[1].provider,'krill');assert.equal(allocations[1].total_tokens,90);assert.equal(allocations[1].cached_tokens,50);assert.equal(allocations[1].reasoning_tokens,3);assert.equal(allocations[1].request_input_tokens,80);assert.equal(allocations[1].actual_calls_known,1);assert.equal(allocations[1].billing_account,'unknown');
});
test('a switch without matching request evidence leaves its delta unallocated while retaining total',()=>{
 const a=checkpoint(1,u(100)),b=checkpoint(3,u(200,20));const {allocations,diagnostics}=partitionSessionUsage(group([a,b]),{settings:[setting(0,'openai'),setting(2,'krill')],checkpoints:[a,b]});assert.equal(total(allocations),220);assert.equal(allocations[1].provider,'unknown');assert.equal(allocations[1].model,'gpt-6-astra');assert.equal(allocations[1].request_input_tokens,null);assert.equal(diagnostics[0].kind,'ambiguous_provider_or_model_interval');
});
test('model change and provider change are independent dimensions',()=>{
 const a=checkpoint(1,u(10),{request:{usage:u(10),occurred_at:time(1),turn_id:'t0'}}),b=checkpoint(3,u(30,20,0,4),{request:{usage:u(20),occurred_at:time(3),turn_id:'t2'}});const {allocations}=partitionSessionUsage(group([a,b]),{settings:[setting(0,'krill','model-a'),setting(2,'krill','model-b')],checkpoints:[a,b]});assert.deepEqual(allocations.map(a=>a.model),['model-a','model-b']);assert.deepEqual(allocations.map(a=>a.provider),['krill','krill']);assert.equal(allocations[1].agent_model,'gpt-6-astra');
});
test('duplicate and unmarked reset are not billed twice; explicit epochs are independently accounted',()=>{
 const a=checkpoint(1,u(100)),b=checkpoint(2,u(100)),c=checkpoint(3,u(20)),d=checkpoint(4,u(200));const r=partitionSessionUsage(group([a,b,c,d]),{});assert.equal(total(r.allocations),210);assert.equal(r.allocations.length,2);assert.equal(r.allocations[0].provider,'unknown');const reset=partitionSessionUsage({...group([c]),counter_epoch:'verified-reset'},{});assert.equal(total(reset.allocations),30);
});
test('context tier evidence comes from a single delta rather than session cumulative input',()=>{
 const a=checkpoint(1,u(200000),{request:{usage:u(200000),occurred_at:time(1),turn_id:'t0'}}),b=checkpoint(2,u(400000,20,0,4),{request:{usage:u(200000),occurred_at:time(2),turn_id:'t0'}});const r=partitionSessionUsage(group([a,b]),{settings:[setting(0,'krill')],checkpoints:[a,b]});assert.deepEqual(r.allocations.map(a=>a.request_input_tokens),[200000,200000]);assert.equal(total(r.allocations),400020);
});
test('missing last usage and late subset recovery remain unknown rather than zero or latest provider',()=>{
 const a=checkpoint(1,{input_tokens:100,output_tokens:10,total_tokens:110}),b=checkpoint(3,u(200,20,150,5));const {allocations}=partitionSessionUsage(group([a,b]),{settings:[setting(0,'krill')],checkpoints:[a,b]});assert.equal(total(allocations),220);assert.equal(allocations[0].cached_tokens,undefined);assert.equal(allocations[0].request_count_known,false);const cacheRecovery=allocations.find(a=>a.accounting_basis==='unallocated_subset_recovery'&&a.cached_tokens===150);assert.equal(cacheRecovery.provider,'unknown');
});
test('historical cutoff excludes later provider switch and checkpoint',()=>{
 const a=checkpoint(1,u(100)),b=checkpoint(3,u(300));const {allocations}=partitionSessionUsage(group([a,b]),{settings:[setting(0,'krill'),setting(2,'openai')],checkpoints:[a,b]},{cutoff:time(1)});assert.equal(total(allocations),110);assert.equal(allocations[0].provider,'krill');
});
test('incremental supervisor audit event is not added to its registered session checkpoint',async()=>{
 const {projectUsage}=await import('../src/usage.mjs');
 const facts={registry:[{review_id:'r-new',session_id:sid,model:'gpt-5.6-terra',model_provider:'krill',execution_mode:'bounded-maintenance',ended_at:time(1),usage:u(100)}]};
 const ev={event_id:'delta',type:'usage',source_id:'codex-supervisor',occurred_at:time(1),model:'gpt-5.6-terra',payload:{request_id:'r-new-delta',session_id:sid,role:'outer_codex',usage_basis:'session_checkpoint_delta',input_tokens:100,output_tokens:10,total_tokens:110}};
 let before,after;projectUsage([],[],facts,{onAccountingRows:r=>before=r});projectUsage([ev],[],facts,{onAccountingRows:r=>after=r});
 assert.equal(total(after),total(before));assert.equal(total(after),110);
});
test('resumed Astra and fresh Sol/Terra checkpoints plus mirrored deltas reconcile by actual model',async()=>{
 const {projectUsage}=await import('../src/usage.mjs');
 const registry=[['a-old','astra','gpt-6-astra',100,1],['a-new','astra','gpt-6-astra',150,2],['s','sol','gpt-5.6-sol',20,2],['t','terra','gpt-5.6-terra',30,2]].map(([review_id,session_id,model,input,n])=>({review_id,session_id,model,model_provider:'krill',execution_mode:'persistent-stage-resume',ended_at:time(n),usage:u(input)}));
 const settings=[['astra','gpt-6-astra'],['sol','gpt-5.6-sol'],['terra','gpt-5.6-terra']].map(([session_id,model])=>({...setting(0,'krill',model),session_id}));
 const events=registry.slice(1).map(r=>({event_id:r.review_id+'delta',type:'usage',source_id:'codex-supervisor',occurred_at:r.ended_at,model:r.model,payload:{request_id:r.review_id,session_id:r.session_id,role:'outer_codex',usage_basis:'session_checkpoint_delta',input_tokens:r.session_id==='astra'?50:r.usage.input_tokens,output_tokens:10}}));
 let rows;projectUsage(events,[],{registry,settings},{onAccountingRows:r=>rows=r});
 const byModel=Object.fromEntries(['gpt-6-astra','gpt-5.6-sol','gpt-5.6-terra'].map(m=>[m,total(rows.filter(r=>r.model===m))]));
 assert.deepEqual(byModel,{'gpt-6-astra':160,'gpt-5.6-sol':30,'gpt-5.6-terra':40});
});
test('delta after older checkpoint stays counted until a covering checkpoint arrives, including historical cutoff',async()=>{
 const {projectUsage}=await import('../src/usage.mjs');
 const registry=[{review_id:'old',session_id:sid,model:'gpt-6-astra',execution_mode:'persistent-stage-resume',ended_at:time(1),usage:u(100)}];
 const delta={event_id:'d',type:'usage',source_id:'codex-supervisor',occurred_at:time(2),model:'gpt-6-astra',payload:{request_id:'delta',session_id:sid,role:'outer_codex',usage_basis:'session_checkpoint_delta',input_tokens:50,output_tokens:0,total_tokens:50}};
 const newer={...registry[0],review_id:'new',ended_at:time(3),usage:u(150)};
 for(const [rs,options] of [[registry,{}],[[...registry,newer],{cutoff:time(2)}],[[...registry,newer],{}]]){
  let rows;projectUsage([delta],[],{registry:rs,settings:[setting(0,'krill')]},{...options,onAccountingRows:r=>rows=r});assert.equal(total(rows),160);
 }
});
