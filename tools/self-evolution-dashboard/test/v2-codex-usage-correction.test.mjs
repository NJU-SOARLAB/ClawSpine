import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {correctCodexTurnUsage,readCodexUsageCheckpoints} from '../src/v2-codex-usage-correction.mjs';
import {createDetailReader} from '../src/self-evolution-v2-details.mjs';
import {legacyCosts} from '../src/v2-legacy-costs.mjs';
import {passiveTokenIntegrity} from '../src/passive-integrity.mjs';
const sid='01a0d992-0326-7bc1-a464-4db5c89f642f',model='gpt-6-astra',provider='krill';
const totals=(input,output,cache=0)=>({input_tokens:input,output_tokens:output,cached_input_tokens:cache});
function fixture(){
 const usage=[{id:'a:0',attempt_id:'a',provider,model,...totals(100,10,40),cost_cny:null},{id:'b:0',attempt_id:'b',provider,model,...totals(250,30,100),cost_cny:null}];
 const attempts=usage.map((row,i)=>({id:row.attempt_id,task_id:`t${i}`,started_at:i*20+1,ended_at:i*20+15,result:{execution_model:{session_id:sid,provider,model},usage:[{provider,model,...totals(row.input_tokens,row.output_tokens,row.cached_input_tokens),source:'codex_json_turn',session_id:sid}]}}));
 const evidence={session_start:2000,source_path:'/fixture/rollout.jsonl',checkpoints:[{at:10000,usage:totals(100,10,40),sha256:'first'},{at:30000,usage:totals(250,30,100),sha256:'second'}]};
 return {usage,attempts,readCheckpoints:()=>evidence,evidence};
}
test('only checkpoint-confirmed cumulative receipts become deltas and preserve exact original values',()=>{
 const source=fixture(),before=JSON.stringify(source),out=correctCodexTurnUsage(source);
 assert.equal(JSON.stringify(source),before);assert.deepEqual(out.rows.map(r=>r.input_tokens),[100,150]);assert.deepEqual(out.rows.map(r=>r.output_tokens),[10,20]);
 assert.equal(out.rows[1].cached_input_tokens,60);assert.deepEqual(out.rows[1].usage_correction.original,totals(250,30,100));
 assert.equal(out.rows[1].usage_correction.start_checkpoint.sha256,'first');assert.equal(out.rows[1].usage_correction.end_checkpoint.sha256,'second');
 assert.equal(out.audit.removed_duplicate_tokens,110);assert.equal(out.audit.corrected_sessions,1);assert.equal(out.audit.ledger_unchanged,true);
});
test('a repeated checkpoint proves a zero-charge receipt, never another cumulative charge',()=>{
 const source=fixture();source.usage[1]={...source.usage[1],...totals(100,10,40)};source.attempts[1].result.usage[0]={...source.attempts[1].result.usage[0],...totals(100,10,40)};source.evidence.checkpoints[1].usage=totals(100,10,40);
 const out=correctCodexTurnUsage(source);assert.deepEqual(out.rows.map(r=>r.input_tokens),[100,0]);assert.equal(out.rows[1].output_tokens,0);assert.equal(out.rows[1].cached_input_tokens,0);
});
test('missing or conflicting evidence preserves unconfirmed rows and keeps earlier verified boundaries',()=>{
 for(const mutate of [s=>{s.evidence.checkpoints[1].usage=totals(251,30,100);},s=>{s.evidence.session_start=null;},s=>{s.evidence.checkpoints.splice(1,0,{at:19000,usage:totals(101,10,40)});},s=>{s.attempts[1].result.execution_model.session_id='other';}]){
  const source=fixture();mutate(source);const out=correctCodexTurnUsage(source);assert.deepEqual(out.rows.map(r=>r.input_tokens),[100,250]);assert.equal(out.audit.corrected_receipts,source.evidence.session_start===null?0:1);assert.ok(out.audit.diagnostics.length);
 }
});
test('per-request receipts and other sources are not assumed cumulative; mixed provider session is not reattributed',()=>{
 const source=fixture();source.attempts.forEach(a=>a.result.usage[0].source='native_request');assert.equal(correctCodexTurnUsage(source).audit.corrected_receipts,0);
 const mixed=fixture();mixed.usage[1].provider='other';mixed.attempts[1].result.execution_model.provider='other';mixed.attempts[1].result.usage[0].provider='other';const out=correctCodexTurnUsage(mixed);assert.equal(out.audit.corrected_receipts,0);assert.equal(out.audit.diagnostics[0].reason,'SESSION_ROUTE_CHANGED');
});
function writeRollout(home,start,rows){
 const dir=path.join(home,'sessions',new Date(start).toISOString().slice(0,10).replaceAll('-','/'));fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,`rollout-${sid}.jsonl`);
 const event=(at,usage)=>JSON.stringify({timestamp:new Date(at).toISOString(),type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{...usage,total_tokens:usage.input_tokens+usage.output_tokens}}}})+'\n';
 fs.writeFileSync(file,JSON.stringify({timestamp:new Date(start).toISOString(),type:'session_meta',payload:{id:sid}})+'\n'+JSON.stringify({type:'compacted',payload:{text:'x'.repeat(2*1024*1024)}})+'\n'+rows.map(row=>event(row.at,row.usage)).join(''));
 return {file,event};
}
test('bounded chunk reader skips giant unrelated records and indexes appended repeated checkpoint evidence',t=>{
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'codex-checkpoints-'));t.after(()=>fs.rmSync(home,{recursive:true,force:true}));const start=Date.parse('2026-09-25T17:00:00Z');
 const {file,event}=writeRollout(home,start,[{at:start+1000,usage:totals(100,10,40)}]);
 const first=readCodexUsageCheckpoints(home,sid,start);assert.equal(first.checkpoints.length,1);assert.equal(first.session_start,start);assert.equal(first.checkpoints[0].sha256.length,64);
 fs.appendFileSync(file,event(start+2000,totals(100,10,40)));const next=readCodexUsageCheckpoints(home,sid,start);assert.equal(next.checkpoints.length,2);
 assert.equal(readCodexUsageCheckpoints(home,'../../etc/passwd',start).checkpoints.length,0);
});
test('read-only detail projection, session totals, costs and passive settled use the same corrected ledger',t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'v2-corrected-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const home=path.join(root,'home');fs.mkdirSync(path.join(root,'reports'));
 const start=Date.parse('2026-09-25T17:00:00Z'),source=fixture();source.attempts.forEach(a=>{a.started_at+=start/1000;a.ended_at+=start/1000;});
 writeRollout(home,start+2000,source.evidence.checkpoints.map(row=>({...row,at:row.at+start})));
 const dbPath=path.join(root,'state.sqlite'),db=new DatabaseSync(dbPath);
 db.exec('CREATE TABLE events(id INTEGER);INSERT INTO events VALUES(1);CREATE TABLE attempts(id TEXT,task_id TEXT,started_at REAL,ended_at REAL,result TEXT,process TEXT);CREATE TABLE usage(id TEXT,attempt_id TEXT,provider TEXT,model TEXT,input_tokens INTEGER,output_tokens INTEGER,cached_input_tokens INTEGER,cost_cny REAL);CREATE TABLE evaluations(id INTEGER,created_at REAL);');
 for(const a of source.attempts)db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,?)').run(a.id,a.task_id,a.started_at,a.ended_at,JSON.stringify(a.result),'{}');
 for(const u of source.usage)db.prepare('INSERT INTO usage VALUES(?,?,?,?,?,?,?,?)').run(u.id,u.attempt_id,u.provider,u.model,u.input_tokens,u.output_tokens,u.cached_input_tokens,null);db.close();
 const before=fs.readFileSync(dbPath),snapshot={snapshot_id:'fixture',generated_at:new Date(start+60000).toISOString(),run:{id:'fixture',t0:new Date(start).toISOString()},events:[{id:1}],tasks:source.attempts.map(a=>({id:a.task_id,state:'done',kind:'controller'}))};
 const out=createDetailReader({root,codexHome:home}).project(snapshot);assert.deepEqual(fs.readFileSync(dbPath),before);
 assert.deepEqual(out.dashboard.usage_timeline.map(r=>r.input_tokens),[100,150]);assert.equal(out.dashboard.sessions[0].input_tokens,250);assert.equal(out.usage[0].input_tokens,250);
 const costs=legacyCosts(out);assert.equal(costs.usage.input_tokens,250);assert.equal(costs.usage.output_tokens,30);assert.equal(costs.usage.correction.raw_ledger_known_total_tokens,390);assert.equal(costs.usage.correction.net_correction_tokens,-110);
 const passive=passiveTokenIntegrity(out,{codexHome:home,now:start+60000});assert.equal(passive.settled.models[0].input_tokens,250);assert.equal(passive.settled.correction.removed_duplicate_tokens,110);assert.deepEqual(fs.readFileSync(dbPath),before);
});
test('cancelled partial turn is recovered only from durable process binding and exact checkpoint window',()=>{
 const source=fixture();
 const cancelled={id:'c:0',attempt_id:'c',provider,model,input_tokens:null,output_tokens:null,cached_input_tokens:null,cost_cny:null};
 source.usage.push(cancelled,{id:'d:0',attempt_id:'d',provider,model,...totals(400,50,150),cost_cny:null});
 source.attempts.push({id:'c',task_id:'tc',started_at:41,ended_at:55,process:{session_id:sid,provider,model},result:{outcome:'cancelled',usage:[{...cancelled,source:'not_observed',session_id:sid}]}},
  {id:'d',task_id:'td',started_at:61,ended_at:75,result:{execution_model:{session_id:sid,provider,model},usage:[{provider,model,...totals(400,50,150),source:'codex_json_turn',session_id:sid}]}});
 source.evidence.checkpoints.push({at:50000,usage:totals(300,40,120),sha256:'cancelled'},{at:70000,usage:totals(400,50,150),sha256:'resumed'});
 const out=correctCodexTurnUsage(source);
 assert.deepEqual(out.rows.map(r=>r.input_tokens),[100,150,50,100]);assert.equal(out.rows.reduce((n,r)=>n+r.input_tokens,0),400);
 assert.equal(out.audit.recovered_cancelled_receipts,1);assert.equal(out.audit.recovered_cancelled_tokens,60);
 assert.deepEqual(out.rows[2].usage_correction.original,{input_tokens:null,cached_input_tokens:null,output_tokens:null});
 assert.equal(out.rows[2].usage_correction.basis,'cancelled_attempt_process_binding_and_rollout_counter_boundaries');
 delete source.attempts[2].process;
 const unbound=correctCodexTurnUsage(source);assert.deepEqual(unbound.rows.slice(0,2).map(r=>r.input_tokens),[100,150]);
 assert.equal(unbound.rows[2].input_tokens,null);assert.equal(unbound.audit.corrected_receipts,2);assert.equal(unbound.audit.recovered_cancelled_receipts,0);
 assert.equal(unbound.audit.diagnostics.at(-1).action,'verified_prefix_preserved_unconfirmed_suffix_unchanged');
});
test('later unmatched or overlapping checkpoint does not erase a nonzero previously proven correction',()=>{
 const source=fixture();source.usage.push({id:'c:0',attempt_id:'c',provider,model,...totals(600,80,200),cost_cny:null});
 source.attempts.push({id:'c',task_id:'tc',started_at:41,ended_at:55,result:{execution_model:{session_id:sid,provider,model},usage:[{provider,model,...totals(600,80,200),source:'codex_json_turn',session_id:sid}]}});
 const out=correctCodexTurnUsage(source);assert.deepEqual(out.rows.map(r=>r.input_tokens),[100,150,600]);assert.equal(out.audit.corrected_receipts,2);
 assert.equal(out.audit.diagnostics[0].reason,'TERMINAL_COUNTER_NOT_MATCHED');assert.equal(out.audit.removed_duplicate_tokens,110);
 source.attempts[2].started_at=25;source.evidence.checkpoints.push({at:50000,usage:totals(600,80,200),sha256:'overlap'});
 const overlap=correctCodexTurnUsage(source);assert.equal(overlap.audit.corrected_receipts,2);assert.equal(overlap.audit.diagnostics[0].reason,'OVERLAPPING_ATTEMPT_COUNTER_WINDOWS');
});
