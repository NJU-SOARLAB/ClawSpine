import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {legacyIntegrity,referencedIntegrity} from '../src/v2-legacy-integrity.mjs';
import {readLiveIntegrity} from '../src/live-integrity.mjs';

async function component(name){
  const require=createRequire(import.meta.url);
  const built=await build({entryPoints:[new URL('../src/'+name,import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',loader:{'.css':'empty'},plugins:[{name:'shared-react',setup(b){b.onResolve({filter:/^react$/},()=>({path:pathToFileURL(require.resolve('react')).href,external:true}));}}]});
  return (await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`)).default;
}
test('phase duration never establishes readiness and each phase retains its score boundary',async()=>{
  const Phase=await component('experiment-phase.jsx');
  const phase={id:'burn_in',sequence:1,role:'rehearsal_excluded_from_clean',state:'running',started_at:'2026-09-23T00:00:00Z',scheduled_end:'2026-09-23T01:00:00Z',experiment_deadline:'2026-09-23T08:00:00Z'};
  const render=props=>renderToStaticMarkup(React.createElement(Phase,props));
  const html=render({phase,now:Date.parse('2026-09-23T02:00:00Z')});
  for(const label of ['基础设施与完整流程预演','1.0 小时','进行中','尚无核验回执','不计入后续干净实验成绩','各阶段进度'])assert(html.includes(label),label);
  const clean=render({phase:{...phase,id:'clean',sequence:2,role:'scored_evolution',started_at:phase.scheduled_end,scheduled_end:phase.experiment_deadline},readiness:{state:'blocked',checks:[{id:'gpu',state:'failed',evidence:{receipt:'test-gpu-receipt'}}]}});
  for(const label of ['干净实验','7.0 小时','待处理','失败','test-gpu-receipt','独立运行记录'])assert(clean.includes(label),label);
  assert.equal(render({}), '');
});
test('prior real integrity reference preserves evidence without verifying or charging the new run',t=>{
  const parent=fs.mkdtempSync(path.join(os.tmpdir(),'phase-integrity-'));t.after(()=>fs.rmSync(parent,{recursive:true,force:true}));
  const prior=path.join(parent,'prior'),current=path.join(parent,'current');fs.mkdirSync(path.join(prior,'reports'),{recursive:true});fs.mkdirSync(current);
  const value=legacyIntegrity({run:{id:'prior'},generated_at:'2026-09-23T00:00:00Z',dashboard:{sessions:[{id:'sid',model:'gpt-6-astra',provider:'krill'}]}});
  value.epochs[0].identity_status='VERIFIED';value.epochs[0].last_aig={score:100,overall_verdict:'pass'};value.manual_check={enabled:true,status:'COMPLETED'};value.probe_cost.integrity_probe_requests=12;
  const file=path.join(prior,'reports/integrity-current.json'),original=JSON.stringify(value);fs.writeFileSync(file,original);
  const reference=referencedIntegrity({root:prior,run_id:'prior'},'clean');
  assert.deepEqual(reference.epochs,value.epochs);assert.equal(reference.presentation.mode,'archive');assert.equal(reference.presentation.reference_for_run_id,'clean');assert.equal(reference.presentation.verification_freshness,'HISTORICAL_REFERENCE');assert.equal(reference.manual_check.enabled,false);assert.equal(fs.readFileSync(file,'utf8'),original);
  const live=readLiveIntegrity(current,{run:{id:'clean'},dashboard:{}});assert.equal(live.probe_cost.integrity_probe_requests,0);assert.equal(live.epochs.length,0);assert.equal(live.manual_check.enabled,true);
  assert.throws(()=>referencedIntegrity({root:prior,run_id:'wrong'},'clean'),e=>e.status===409);
});
test('integrity selector retains current paid controls and both historical evidence choices',async()=>{
  const Pane=await component('integrity-pane.jsx');const value=legacyIntegrity({run:{id:'clean'},dashboard:{}});value.manual_check={enabled:true};value.presentation.mode='live';
  const html=renderToStaticMarkup(React.createElement(Pane,{integrity:value,referenceEndpoint:'/api/integrity?run=reference',historyEndpoint:'/api/integrity?run=archive'}));
  for(const label of ['立即检测','此前运行检测 · 历史参考','72 小时历史 ModelTrace / AIG','本轮执行与检测证据'])assert(html.includes(label),label);
});
test('prior v2 history serves original evidence but all action routes remain disabled',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'phase-history-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.mkdirSync(path.join(root,'reports'));
  fs.writeFileSync(path.join(root,'reports/evolution.json'),JSON.stringify({schema:'self-evolution.v2',snapshot_id:'prior-snapshot',run:{id:'prior',status:'finished'},conversation:{messages:[{id:'m',text:'original',response:'recorded',created_at:1,updated_at:2,status:'delivered'}]},tasks:[],dashboard:{}}));
  const {createV2Handler}=await import('../src/self-evolution-v2-server.mjs');const http=await import('node:http');
  const server=http.createServer(createV2Handler({root,packageRoot:root,readOnly:true}));await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>new Promise(resolve=>server.close(resolve)));const base='http://127.0.0.1:'+server.address().port;
  const health=await fetch(base+'/api/health').then(r=>r.json());assert.equal(health.read_only,true);assert.equal(health.archive_only,true);assert.deepEqual(health.interactive_routes,[]);
  const chat=await fetch(base+'/api/oversight').then(r=>r.json());assert.equal(chat.read_only,true);assert.equal(chat.mode,'archive');assert.equal(chat.messages[1].text,'recorded');assert.equal(chat.csrf_token,undefined);
  const integrity=await fetch(base+'/api/integrity').then(r=>r.json());assert.equal(integrity.manual_check.enabled,false);assert.equal(integrity.presentation.mode,'archive');
  for(const route of ['/api/oversight/messages','/api/oversight/control','/api/integrity/check'])assert.equal((await fetch(base+route,{method:'POST',body:'{}'})).status,405);
  assert.equal(fs.existsSync(path.join(root,'state.sqlite')),false);
});
test('latest inconclusive probe never presents an earlier identity field as current verified',async()=>{
 const Pane=await component('integrity-pane.jsx');const value=legacyIntegrity({run:{id:'clean'},dashboard:{}});value.presentation.mode='live';value.route_discovery={epoch_id:'probe'};value.epochs=[{epoch_id:'probe',requested_model:'gpt-6-astra',provider:'fixture',identity_status:'VERIFIED',serving_integrity_status:'UNKNOWN',integrity_state:'PROBATIONARY',check_status:'INCONCLUSIVE',anomalies:[],last_verification:{verdict:'MODELTRACE_INCONCLUSIVE',result:{prediction:'gpt-6-astra',probability:.99,used_outputs:2}}}];
 const html=renderToStaticMarkup(React.createElement(Pane,{integrity:value}));assert(html.includes('检测结束，证据不足'));assert(html.includes('此前 ModelTrace 样本'));assert(html.includes('身份检测</span><strong>证据不足</strong>'));assert(html.includes('2 个有效输出'));assert.equal(value.epochs[0].identity_status,'VERIFIED');
});
