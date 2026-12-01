import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';import {pathToFileURL} from 'node:url';import {createHash} from 'node:crypto';
import {candidatePlugins} from './candidate-plugins.mjs';
import {nativeTurnOutcome} from './habitat/native-trial.mjs';
import {navigationModelRows} from './model-profile.mjs';
test('native turn transport error differs from normal text completion',()=>{
 const make=reason=>({records:[{event:{type:'turn/start',seq:1,data:{turn:1}}},{event:{type:'user/message',seq:2,data:{source:{rpcId:'r'}}}},{event:{type:'turn/end',seq:3,data:{turn:1,reason}}}]});
 assert.equal(nativeTurnOutcome(make({kind:'error',error:{code:'TIMEOUT'}}),'r').status,'infra_failure');
 assert.deepEqual(nativeTurnOutcome(make({kind:'error',error:{code:'RATE_LIMIT',message:'429 MODEL_CALL_LIMIT'}}),'r'),
   {status:'model_incomplete',domain:'task_limit',code:'MODEL_CALL_LIMIT',message:'429 MODEL_CALL_LIMIT',retry_safe:false});
 const upstream=nativeTurnOutcome(make({kind:'error',error:{code:'RATE_LIMIT',message:'429 Provider throttled request'}}),'r');
 assert.equal(upstream.status,'infra_failure');assert.equal(upstream.code,'RATE_LIMIT');
 assert.equal(upstream.message,'429 Provider throttled request');
 assert.equal(nativeTurnOutcome(make({kind:'completed'}),'r').status,'model_incomplete');
 assert.equal(nativeTurnOutcome(make({kind:'cancelled'}),'r').status,'cancelled');
});
test('candidate code is a real native plugin and tampering prevents deployment',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'candidate-plugin-'));
 try{const file=path.join(root,'module.mjs');fs.writeFileSync(file,"export const name='fixture';export function apply(ctx){ctx.tools.register({name:'route_notes',execute:()=>42});}");
 const manifest={files:{'module.mjs':createHash('sha256').update(fs.readFileSync(file)).digest('hex')},plugins:[{id:'notes',entry:'module.mjs',tools:['route_notes']}]};
 const receipt=path.join(root,'loads.jsonl');const rows=candidatePlugins(root,manifest,root,receipt);assert.equal(rows[0].name,root+'/.loaders/0.mjs');
 const plugin=await import(pathToFileURL(path.join(root,'.loaders/0.mjs')));let tool;await plugin.apply({tools:{register:t=>tool=t}});assert.equal(tool.execute(),42);
 assert.equal(JSON.parse(fs.readFileSync(receipt,'utf8')).event,'loaded');
 fs.writeFileSync(file,'changed');assert.throws(()=>candidatePlugins(root,manifest),/CHANGED/);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('context compaction uses the actor model and is opt-in per frozen runtime',()=>{
 const old=navigationModelRows({model:'qwen3.8-flash'});assert(!old.some(r=>r.id==='compaction-basic'));
 const row=navigationModelRows({model:'qwen3.8-flash',contextPolicy:{threshold_ratio:.23,retain_ratio:.08}}).find(r=>r.id==='compaction-basic');
 assert.equal(row.config.summarizationModel,'qwen3.8-flash');assert.equal(row.config.thresholdRatio,.23);
});
