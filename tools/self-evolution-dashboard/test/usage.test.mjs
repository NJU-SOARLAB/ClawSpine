import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {projectUsage} from '../src/usage.mjs';
import {buildUsageFacts} from '../src/usage-sources.mjs';
const sid='01a0b0d7-615a-7951-b143-cb9b7dd73663';
const event=(id,total,extra={})=>({type:'usage',event_id:id,source_id:'codex-supervisor',occurred_at:`2026-09-18T0${/\d/.test(id.at(-1))?id.at(-1):1}:00:00Z`,model:'m',payload:{request_id:id,role:'outer_codex',total_tokens:total,...extra}});
const reg=(id,extra={})=>({review_id:id,session_id:sid,model:'m',execution_mode:'persistent-stage-resume',...extra});
test('persistent reviews are cumulative, interrupted gaps included by next checkpoint, raw evidence retained',()=>{
  const totals=[11043975,31764741,47330116,81207874,95619364];const events=totals.map((n,i)=>event('r'+i,n));
  const result=projectUsage(events,[],{registry:events.map(e=>reg(e.event_id)).concat(reg('interrupted',{usage:null,status:'interrupted'}))});
  assert.equal(result.known_total_tokens,95619364);assert.equal(result.correction.raw_ledger_known_total_tokens,266966070);assert.equal(result.codex_sessions,1);assert.equal(result.foreground_codex_usage,'unknown');
});
test('native DSH and memory per-request rows do not session-dedupe; cache/reasoning remain subsets',()=>{
  const result=projectUsage([event('a',120,{role:'native_dsh',session_id:sid,input_tokens:100,output_tokens:20,cached_tokens:80,reasoning_tokens:5}),event('b',120,{role:'native_dsh',session_id:sid,input_tokens:100,output_tokens:20}),event('c',50,{role:'memory',session_id:sid}),event('c',50,{role:'memory',session_id:sid})]);
  assert.equal(result.known_total_tokens,290);assert.equal(result.provider_requests,3);assert.equal(result.cached_tokens,80);assert.equal(result.reasoning_tokens,5);
});
test('stage changes do not reset a session; new SID and explicit counter epoch do',()=>{
  const events=[event('r1',100),event('r2',200),event('r3',30,{counter_epoch:'verified-reset'}),event('r4',40)];
  const result=projectUsage(events,[],{registry:[reg('r1',{stage:'preflight'}),reg('r2',{stage:'baseline'}),reg('r3'),reg('r4',{session_id:'other'})]});
  assert.equal(result.known_total_tokens,270);assert.equal(result.codex_sessions,2);
});
test('duplicate and unmarked nonmonotone checkpoints cannot double count or silently reset',()=>{
  const events=[event('r1',100),event('r2',100),event('r3',50),event('r4',200)];const result=projectUsage(events,[],{registry:events.map(e=>reg(e.event_id))});
  assert.equal(result.known_total_tokens,200);assert.equal(result.session_checkpoints[0].duplicate_observations,1);assert.equal(result.session_checkpoints[0].nonmonotone_observations,1);
});
test('unknown usage stays unknown; partial subset and missing turns do not become zero',()=>{
  const result=projectUsage([event('unknown',null,{role:'memory'}),event('r1',100,{input_tokens:90,output_tokens:10})],[],{registry:[reg('r1'),reg('missing',{usage:null})]});
  assert.equal(result.known_total_tokens,100);assert.equal(result.requests_with_usage,1);assert.equal(result.coverage,0.5);assert.equal(result.cached_tokens,null);assert.equal(result.cost_known_cny,null);
});
test('registered live numerical checkpoint supersedes completed-review checkpoint, historical cutoff obeyed',()=>{
  const facts={registry:[reg('r1')],checkpoints:[{session_id:sid,occurred_at:'2026-09-18T02:00:00Z',usage:{total_tokens:160},checkpoint_id:'x'},{session_id:'unregistered',occurred_at:'2026-09-18T02:00:00Z',usage:{total_tokens:999999},checkpoint_id:'bad'}]};
  assert.equal(projectUsage([event('r1',100)],[],facts).known_total_tokens,160);assert.equal(projectUsage([event('r1',100)],[],facts,{cutoff:'2026-09-18T01:30:00Z'}).known_total_tokens,100);
});
test('numeric source reads only registered session and increments complete lines without churn',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'usage-facts-')),sessionsRoot=path.join(root,'sessions');fs.mkdirSync(path.join(root,'reports/codex'),{recursive:true});fs.mkdirSync(sessionsRoot);
  const file=path.join(sessionsRoot,'rollout-date-'+sid+'.jsonl');const line=(total)=>JSON.stringify({timestamp:'2026-09-18T02:00:00Z',type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:total}}}})+'\n';
  try{fs.writeFileSync(path.join(root,'reports/codex/index.json'),JSON.stringify({sessions:[reg('r1')]}));fs.writeFileSync(file,JSON.stringify({type:'session_meta',payload:{id:sid}})+'\n'+JSON.stringify({type:'response_item',payload:{type:'reasoning',text:'DO_NOT_EXPORT'}})+'\n'+line(100));fs.writeFileSync(path.join(sessionsRoot,'rollout-other.jsonl'),'invalid private contents');
    const first=buildUsageFacts(root,{sessionsRoot}),same=buildUsageFacts(root,{sessionsRoot});assert.equal(first.facts_id,same.facts_id);assert(!JSON.stringify(first).includes('DO_NOT_EXPORT'));assert.equal(first.checkpoints.length,1);
    fs.appendFileSync(file,line(100).replace('02:00:00','02:01:00'));assert.equal(buildUsageFacts(root,{sessionsRoot}).facts_id,first.facts_id);
    const more=line(200);fs.appendFileSync(file,more.slice(0,-1));assert.equal(buildUsageFacts(root,{sessionsRoot}).facts_id,first.facts_id);fs.appendFileSync(file,'\n');const second=buildUsageFacts(root,{sessionsRoot});assert.equal(second.checkpoints.length,2);assert.notEqual(second.facts_id,first.facts_id);
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('naive usage timestamps are excluded and audited, ambiguous cutoff rejected',()=>{
  const e={...event('r1',100),occurred_at:'2026-09-18T01:00:00'};const result=projectUsage([e]);assert.equal(result.known_total_tokens,null);assert.equal(result.correction.diagnostics[0].kind,'invalid_usage_timestamp');assert.throws(()=>projectUsage([],[],{},{cutoff:'2026-09-18T01:00:00'}));
});
test('anticipated explicit producer metadata and legacy mapped review checkpoints share one counter',()=>{
  const old=event('r1',100),upgraded=event('r2',150,{session_id:sid,usage_basis:'session_cumulative_checkpoint',accounting_version:'session-checkpoints-v2'});
  const result=projectUsage([old,upgraded],[],{registry:[reg('r1'),reg('r2')]});assert.equal(result.known_total_tokens,150);assert.equal(result.correction.raw_ledger_known_total_tokens,250);assert.equal(result.codex_sessions,1);
});
test('legacy outer reviews are separate from provider requests; invalid provider subsets are unknown',()=>{
  const result=projectUsage([event('outer',50),event('provider',10,{role:'native_dsh',input_tokens:8,output_tokens:2,cached_tokens:99,reasoning_tokens:4})]);
  assert.equal(result.provider_requests,1);assert.equal(result.legacy_codex_reviews,1);assert.equal(result.cached_tokens,null);assert.equal(result.reasoning_tokens,null);assert.equal(result.cached_tokens_coverage,0);assert.equal(result.correction.diagnostics.length,2);assert.equal(result.known_total_tokens,60);
});
