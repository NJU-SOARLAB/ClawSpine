import {projectUsage} from '../src/usage.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildUsageFacts} from '../src/usage-sources.mjs';
import {partitionSessionUsage} from '../src/codex-usage-allocation.mjs';
const sid='01a0b0d7-615a-7951-b143-cb9b7dd73663',t=n=>`2026-09-18T01:0${n}:00Z`;
const usage=(i,o=10,c=0)=>({input_tokens:i,cached_input_tokens:c,cache_write_input_tokens:0,output_tokens:o,reasoning_output_tokens:0,total_tokens:i+o});
const event=(n,type,payload)=>({timestamp:t(n),type,payload});
test('source keeps exact nested settings and per-response evidence, excludes private payloads and unknown sessions',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-attribution-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);const file=path.join(sessionsRoot,'rollout-'+sid+'.jsonl');
 try{
  fs.writeFileSync(path.join(root,'reports/codex/index.json'),JSON.stringify({sessions:[{review_id:'r',session_id:sid,model:'gpt-6-astra',execution_mode:'persistent-stage-resume'}]}));
  const rows=[event(0,'session_meta',{id:sid,model_provider:'openai',cwd:'PRIVATE_CWD'}),event(0,'turn_context',{model:'gpt-6-astra',turn_id:'old',developer_instructions:'PRIVATE_INSTRUCTION'}),event(1,'token_usage_record',{thread_id:sid,session_id:sid,turn_id:'old',response_id:'PRIVATE_RESPONSE_ID',usage:usage(100),thread_token_usage:usage(100)}),event(1,'event_msg',{type:'token_count',info:{total_token_usage:usage(100),last_token_usage:usage(100)},rate_limits:{plan_type:'pro',primary:{used_percent:20,window_minutes:10080,resets_at:1790296244},credits:{balance:'PRIVATE_BALANCE'}}}),event(2,'event_msg',{type:'thread_settings_applied',thread_settings:{model:'gpt-6-astra',model_provider_id:'krill',service_tier:'default',developer_instructions:'PRIVATE_SETTING'}}),event(2,'turn_context',{model:'gpt-6-astra',turn_id:'new'}),event(3,'token_usage_record',{thread_id:sid,session_id:'verified-parent-session',turn_id:'new',usage:usage(200,20,50),thread_token_usage:usage(300,30,50)}),event(3,'event_msg',{type:'token_count',info:{total_token_usage:usage(300,30,50),last_token_usage:usage(200,20,50)}}),event(3,'response_item',{type:'message',content:'PRIVATE_PROMPT'}),event(3,'event_msg',{type:'agent_message',message:'PRIVATE_AGENT'})];
  fs.writeFileSync(file,rows.map(JSON.stringify).join('\n')+'\n');fs.writeFileSync(path.join(sessionsRoot,'rollout-unregistered.jsonl'),'PRIVATE_UNREGISTERED');
  const facts=buildUsageFacts(root,{sessionsRoot});assert.equal(facts.errors.length,0);assert.equal(facts.checkpoints.length,2);assert.equal(facts.quota_snapshots.length,1);assert.equal(facts.settings.find(s=>s.origin==='thread_settings_applied').occurred_at,t(2));assert.equal(facts.checkpoints[1].request.usage.cache_write_tokens,0);assert(!JSON.stringify(facts).includes('PRIVATE_'));
  const result=partitionSessionUsage({session_id:sid,model:'gpt-6-astra',observations:facts.checkpoints.map(c=>({...c,...c.usage}))},facts);assert.deepEqual(result.allocations.map(r=>[r.provider,r.total_tokens]),[['openai_codex_subscription',110],['krill',220]]);assert(result.allocations.every(r=>r.request_count_known));
  fs.appendFileSync(file,JSON.stringify(rows[7])+'\n');assert.equal(buildUsageFacts(root,{sessionsRoot}).facts_id,facts.facts_id);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('cache lacks last request evidence when request cumulative metadata does not match',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-unknown-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);
 try{fs.writeFileSync(path.join(root,'reports/codex/index.json'),JSON.stringify({sessions:[{review_id:'r',session_id:sid}]}));fs.writeFileSync(path.join(sessionsRoot,'rollout-'+sid+'.jsonl'),[event(0,'session_meta',{id:sid,model_provider:'krill'}),event(0,'turn_context',{model:'gpt-6-astra',turn_id:'t'}),event(1,'token_usage_record',{thread_id:sid,usage:usage(20),thread_token_usage:usage(20)}),event(2,'event_msg',{type:'token_count',info:{total_token_usage:usage(100)}})].map(JSON.stringify).join('\n')+'\n');const facts=buildUsageFacts(root,{sessionsRoot});assert.equal(facts.checkpoints[0].request,null);const {allocations}=partitionSessionUsage({session_id:sid,observations:facts.checkpoints.map(c=>({...c,...c.usage}))},facts);assert.equal(allocations[0].request_count_known,false);assert.equal(allocations[0].request_input_tokens,null);assert.equal(allocations[0].provider,'krill');}finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('projected snapshots group Codex deltas compactly and historical quota obeys cutoff',async()=>{
 const {projectUsage}=await import('../src/usage.mjs');
 const a={session_id:sid,occurred_at:t(1),checkpoint_id:'a',usage:usage(100),last_token_usage:usage(100)},b={session_id:sid,occurred_at:t(2),checkpoint_id:'b',usage:usage(300,30,50),last_token_usage:usage(200,20,50)};
 const facts={registry:[{review_id:'r',session_id:sid,model:'gpt-6-astra'}],settings:[{session_id:sid,occurred_at:t(0),model:'gpt-6-astra',actual_provider_id:'krill'}],checkpoints:[a,b],quota_snapshots:[{session_id:sid,occurred_at:t(1),plan_type:'pro'},{session_id:sid,occurred_at:t(3),plan_type:'pro'}]};
 const result=projectUsage([],[],facts,{cutoff:t(2)});assert.equal(result.codex_allocations,undefined);assert.equal(result.codex_allocation_groups.length,1);const g=result.codex_allocation_groups[0];assert.equal(g.known_total_tokens,330);assert.equal(g.actual_calls_known,2);assert.equal(g.first_checkpoint_id,'a');assert.equal(g.last_checkpoint_id,'b');assert.equal(g.account_scope,'krill');assert.equal(g.billing_account,'unknown');assert.equal(result.quota_observations.length,1);assert.equal(result.codex_allocation_reconciliation.allocated_total_tokens,330);assert.equal(result.codex_allocation_reconciliation.session_high_watermark_total_tokens,330);
});

test('related descendants are virtual, transitive, own-thread counters exclude copied parent history and settings',async()=>{
 const {projectUsage}=await import('../src/usage.mjs');
 const child='01a0b0d7-615a-7951-b143-cb9b7dd73664',grandchild='01a0b0d7-615a-7951-b143-cb9b7dd73665',foreign='01a0b0d7-615a-7951-b143-cb9b7dd73666',fork='01a0b0d7-615a-7951-b143-cb9b7dd73667';
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-descendant-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);
 const registry=JSON.stringify({sessions:[{review_id:'r',session_id:sid,model:'gpt-6-astra',execution_mode:'persistent-stage-resume'}]}),write=(id,rows)=>fs.writeFileSync(path.join(sessionsRoot,'rollout-'+id+'.jsonl'),rows.map(JSON.stringify).join('\n')+'\n');
 const meta=(id,parent)=>event(0,'session_meta',{id,model_provider:'krill',...(parent?{source:{subagent:{thread_spawn:{parent_thread_id:parent,agent_path:'PRIVATE_PATH'}}},forked_from_id:parent}:{})});
 const ownSettings=id=>event(2,'event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{model:'gpt-6-astra',model_provider_id:'krill',service_tier:'default'}});
 const request=(id,i)=>event(3,'token_usage_record',{thread_id:id,session_id:sid,turn_id:'own-'+id,usage:usage(i),thread_token_usage:usage(i)});
 try{
  fs.writeFileSync(path.join(root,'reports/codex/index.json'),registry);
  write(sid,[meta(sid),event(0,'turn_context',{model:'gpt-6-astra',turn_id:'root'}),event(1,'event_msg',{type:'token_count',info:{total_token_usage:usage(1000)}})]);
  const replay=[meta(sid),event(1,'event_msg',{type:'thread_settings_applied',thread_id:sid,thread_settings:{model:'PRIVATE_PARENT_MODEL',model_provider_id:'openai'}}),event(1,'turn_context',{model:'PRIVATE_PARENT_MODEL',turn_id:'parent'}),event(1,'token_usage_record',{thread_id:sid,session_id:sid,turn_id:'parent',usage:usage(999999),thread_token_usage:usage(999999)}),event(1,'event_msg',{type:'token_count',info:{total_token_usage:usage(999999)},rate_limits:{plan_type:'pro',primary:{used_percent:40,window_minutes:10080,resets_at:1790296244}}})];
  write(child,[meta(child,sid),...replay,ownSettings(child),event(2,'turn_context',{model:'gpt-6-astra',turn_id:'own-'+child}),request(child,100),event(3,'event_msg',{type:'token_count',info:{total_token_usage:usage(100)}})]);
  write(grandchild,[meta(grandchild,child),...replay,ownSettings(grandchild),event(2,'turn_context',{model:'gpt-6-astra',turn_id:'own-'+grandchild}),request(grandchild,200)]);
  write(foreign,[meta(foreign),request(foreign,888888)]);
  write(fork,[event(0,'session_meta',{id:fork,model_provider:'krill',forked_from_id:sid}),request(fork,777777)]);
  const facts=buildUsageFacts(root,{sessionsRoot}),result=projectUsage([],[],facts);
  assert.equal(fs.readFileSync(path.join(root,'reports/codex/index.json'),'utf8'),registry);
  assert.equal(facts.registry.filter(r=>r.virtual_registry).length,2);assert.equal(facts.descendant_sessions.find(d=>d.session_id===grandchild).root_session_id,sid);assert.equal(facts.descendant_sessions.find(d=>d.session_id===grandchild).relationship_depth,2);
  assert(!JSON.stringify(facts).includes('PRIVATE_'));assert(!facts.registry.some(r=>r.session_id===foreign||r.session_id===fork));assert.equal(facts.quota_snapshots.length,0);
  assert.deepEqual(facts.checkpoints.filter(c=>c.session_id===child).map(c=>c.usage.total_tokens),[110]);assert.deepEqual(facts.checkpoints.filter(c=>c.session_id===grandchild).map(c=>c.usage.total_tokens),[210]);
  assert.equal(result.known_total_tokens,1330);assert.equal(result.codex_sessions,3);assert.equal(result.codex_allocation_reconciliation.allocated_total_tokens,1330);assert.equal(result.by_provider[0].provider,'krill');
  const childRows=result.codex_allocation_groups.filter(r=>r.session_id===child||r.session_id===grandchild);assert(childRows.every(r=>r.model==='gpt-6-astra'&&r.actual_calls_known===1));
  assert.equal(buildUsageFacts(root,{sessionsRoot}).facts_id,facts.facts_id);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('discovery decodes only unrelated first-line metadata and never parses its history',()=>{
 const foreign='01a0b0d7-615a-7951-b143-cb9b7dd73668',root=fs.mkdtempSync(path.join(os.tmpdir(),'source-header-only-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);
 const file=path.join(sessionsRoot,'rollout-'+foreign+'.jsonl'),header=JSON.stringify(event(0,'session_meta',{id:foreign,model_provider:'krill'}))+'\n';
 const parse=JSON.parse;
 try{fs.writeFileSync(path.join(root,'reports/codex/index.json'),JSON.stringify({sessions:[{review_id:'r',session_id:sid}]}));fs.writeFileSync(file,header+'PRIVATE_UNRELATED_BODY');JSON.parse=(text,...args)=>{assert(!String(text).includes('PRIVATE_UNRELATED_BODY'));return parse(text,...args);};assert.equal(buildUsageFacts(root,{sessionsRoot}).registry.length,1);
 }finally{JSON.parse=parse;fs.rmSync(root,{recursive:true,force:true});}
});

test('authorized foreground exact-header rollovers deduplicate responses and price only post-T0 request timestamps',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-foreground-')),sessionsRoot=path.join(root,'sessions'),evidenceDir=path.join(root,'control/maintenance/usage-pricing-20260918T060241Z');fs.mkdirSync(evidenceDir,{recursive:true});fs.mkdirSync(sessionsRoot);
 const first=path.join(sessionsRoot,'rollout-'+sid+'.jsonl'),second=path.join(sessionsRoot,'rollout-'+sid+'_same-thread-rollover.jsonl'),impostor=path.join(sessionsRoot,'rollout-'+sid+'_impostor.jsonl');
 const req=(n,id,own,total)=>event(n,'token_usage_record',{thread_id:sid,session_id:sid,turn_id:'t'+n,response_id:id,usage:own,thread_token_usage:total}),write=(file,rows)=>fs.writeFileSync(file,rows.map(JSON.stringify).join('\n')+'\n');
 const meta=event(0,'session_meta',{id:sid,model_provider:'openai',cwd:'PRIVATE_CWD'}),pre=req(1,'pre',usage(100),usage(100)),post=req(3,'post',usage(200,20,50),usage(300,30,50));
 try{
  fs.writeFileSync(path.join(root,'run.json'),JSON.stringify({t0:t(2)}));
  fs.writeFileSync(path.join(evidenceDir,'VERIFIED_FOREGROUND_USAGE_SOURCE.json'),JSON.stringify({session_id:sid,rollouts:[first,second,impostor].map(file=>({path:file,session_meta_id:sid}))}));
  write(first,[meta,event(0,'turn_context',{model:'gpt-6-astra',turn_id:'t1'}),pre,event(2,'event_msg',{type:'token_count',info:{total_token_usage:usage(100)},rate_limits:{plan_type:'pro',primary:{used_percent:20,window_minutes:10080,resets_at:1790296244}}}),event(2,'response_item',{type:'message',text:'PRIVATE_CONVERSATION'}),event(3,'turn_context',{model:'gpt-6-astra',turn_id:'t3'}),post]);
  write(second,[meta,post,event(4,'event_msg',{type:'thread_settings_applied',thread_id:sid,thread_settings:{model:'gpt-6-astra',model_provider_id:'krill'}}),event(4,'turn_context',{model:'gpt-6-astra',turn_id:'t5'}),req(5,'krill',usage(300,30,100),usage(600,60,150))]);
  write(impostor,[event(0,'session_meta',{id:'01a0b0d7-615a-7951-b143-cb9b7dd73669',model_provider:'krill'}),req(5,'false',usage(999999),usage(999999))]);
  const facts=buildUsageFacts(root,{sessionsRoot}),rows=facts.foreground_allocations,c=facts.foreground_coverage;
  assert.deepEqual(rows.map(r=>[r.provider,r.total_tokens]),[['openai_codex_subscription',220],['krill',330]]);assert(rows.every(r=>r.role==='foreground_codex'&&r.request_count_known));assert.equal(rows[0].request_input_tokens,200);assert.equal(rows[0].cached_tokens,50);
  assert.equal(c.pre_t0_requests_omitted,1);assert.equal(c.duplicate_response_records,1);assert.equal(c.counter_reconciliation.all_observed_increments_match,true);assert.equal(c.verified_rollouts,2);assert.equal(c.status,'partial');assert.equal(c.global_account_activity,'unknown');assert.equal(facts.errors.length,1);assert.equal(facts.registry.length,0);assert.equal(facts.checkpoints.length,0);assert(!JSON.stringify(facts).includes('PRIVATE_'));
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('child context without settings event is promoted only by matching own-thread response turn id',async()=>{
 const {projectUsage}=await import('../src/usage.mjs'),child='01a0b0d7-615a-7951-b143-cb9b7dd73670';
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'source-child-turn-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);
 try{
  fs.writeFileSync(path.join(root,'reports/codex/index.json'),JSON.stringify({sessions:[{review_id:'r',session_id:sid}]}));
  fs.writeFileSync(path.join(sessionsRoot,'rollout-'+sid+'.jsonl'),JSON.stringify(event(0,'session_meta',{id:sid,model_provider:'krill'}))+'\n');
  const rows=[event(0,'session_meta',{id:child,model_provider:'krill',source:{subagent:{thread_spawn:{parent_thread_id:sid}}}}),event(0,'session_meta',{id:sid,model_provider:'openai'}),event(0,'turn_context',{model:'PRIVATE_PARENT_MODEL',turn_id:'copied-parent'}),event(1,'turn_context',{model:'gpt-6-astra',turn_id:'own-child',developer_instructions:'PRIVATE'}),event(2,'token_usage_record',{thread_id:sid,session_id:sid,turn_id:'copied-parent',usage:usage(999999),thread_token_usage:usage(999999)}),event(3,'token_usage_record',{thread_id:child,session_id:sid,turn_id:'own-child',usage:usage(100),thread_token_usage:usage(100)})];
  fs.writeFileSync(path.join(sessionsRoot,'rollout-'+child+'.jsonl'),rows.map(JSON.stringify).join('\n')+'\n');
  const facts=buildUsageFacts(root,{sessionsRoot}),result=projectUsage([],[],facts),setting=facts.settings.find(s=>s.session_id===child&&s.origin==='turn_context');
  assert.equal(setting.model,'gpt-6-astra');assert.equal(setting.actual_provider_id,'krill');assert.equal(setting.ownership_evidence,'own_token_usage_record.thread_id_and_turn_id');assert(!JSON.stringify(facts).includes('PRIVATE'));
  assert.equal(result.by_model_provider[0].model,'gpt-6-astra');assert.equal(result.by_model_provider[0].provider,'krill');assert.equal(result.by_model_provider[0].known_total_tokens,110);assert.equal(result.by_model_provider[0].actual_calls_known,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('running review usage uses exact observed checkpoint time instead of session start',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'running-review-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);
 try{
  fs.writeFileSync(path.join(root,'reports/codex/index.json'),JSON.stringify({sessions:[{review_id:'running',session_id:sid,model:'gpt-6-astra',started_at:t(0),ended_at:null,execution_mode:'bounded-maintenance',usage_basis:'session_cumulative_checkpoint',usage:usage(100)}]}));
  fs.writeFileSync(path.join(sessionsRoot,'rollout-'+sid+'.jsonl'),[event(1,'session_meta',{id:sid,model_provider:'krill'}),event(2,'turn_context',{model:'gpt-6-astra',turn_id:'t'}),event(3,'event_msg',{type:'token_count',info:{total_token_usage:usage(100),last_token_usage:usage(100)}})].map(JSON.stringify).join('\n')+'\n');
  const facts=buildUsageFacts(root,{sessionsRoot}),result=projectUsage([],[],facts);assert.equal(facts.registry[0].usage_observed_at,t(3));assert.equal(result.known_total_tokens,110);assert.equal(result.by_model_provider.length,1);assert.equal(result.by_model_provider[0].model,'gpt-6-astra');assert.equal(result.by_model_provider[0].provider,'krill');
  const historical=projectUsage([],[],facts,{cutoff:t(2)});assert.equal(historical.known_total_tokens,null,'A running aggregate cannot leak later usage into its session-start interval');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
