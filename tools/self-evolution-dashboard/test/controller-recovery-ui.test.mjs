import test from 'node:test';
import assert from 'node:assert/strict';
import {buildControllerRecovery} from '../src/controller-recovery-state.mjs';
import {buildArchitectureState} from '../src/architecture-state.mjs';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
const require=createRequire(import.meta.url);
const nowMs=Date.parse('2026-09-27T00:00:00Z'),at=seconds=>new Date(nowMs-seconds*1000).toISOString();
const fixture=(state='diagnosing')=>({observed_at:at(2),tasks:[{id:'recovery-task',kind:'recovery',state:'running'}],controller_recovery:{enabled:true,state,active:{id:'incident-1',state,created_at:at(60),failed_task_id:'failed-turn',failed_session_id:'failed-sid',failed_error:{code:'PROCESS_EXIT',message:'工具执行未完成'},diagnostic_task_id:'recovery-task',diagnostic_session_id:'recovery-sid',reason:'恢复原有实验目标与执行条件。'}}});

test('recovery absent, disabled or idle cannot light the architecture or invoke a task',()=>{
 for(const snapshot of [{},{controller_recovery:{enabled:false,state:'diagnosing'}},{controller_recovery:{enabled:true,state:'idle'}},{controller_recovery:{enabled:true,state:'diagnosing'},observed_at:at(2)}]){
  const view=buildControllerRecovery(snapshot,{nowMs}),graph=buildArchitectureState(snapshot,{nowMs});
  assert.notEqual(view.visual,'active');assert.equal(view.diagnosing,false);
  assert.notEqual(graph.nodes.find(node=>node.id==='recovery').state,'active');
  assert.ok(graph.edges.filter(edge=>edge.id.includes('recovery')).every(edge=>edge.state!=='active'));
 }
 assert.equal(buildControllerRecovery({},{nowMs}).status,'disabled');
 assert.equal(buildControllerRecovery({controller_recovery:{enabled:true,state:'idle'}},{nowMs}).label,'待命');
});
test('diagnostic activity requires fresh publication and the exact running diagnostic task',()=>{
 const snapshot=fixture();assert.equal(buildControllerRecovery(snapshot,{nowMs}).visual,'active');
 for(const patch of [{observed_at:at(200)},{observed_at:undefined},{tasks:[]},{tasks:[{id:'other',state:'running'}]},{tasks:[{id:'recovery-task',state:'done'}]}])assert.notEqual(buildControllerRecovery({...snapshot,...patch},{nowMs}).visual,'active');
 assert.equal(buildControllerRecovery({...snapshot,observed_at:at(200)},{nowMs}).label,'状态待核验');
});
test('verification waits for measured progress and recovery success is recent only by its receipt time',()=>{
 const snapshot=fixture('verifying');snapshot.controller_recovery.active.applied_at=at(40);
 let view=buildControllerRecovery(snapshot,{nowMs});assert.equal(view.label,'验证恢复');assert.equal(view.visual,'waiting');assert.equal(view.verifying,true);
 let graph=buildArchitectureState(snapshot,{nowMs});assert.equal(graph.edges.find(edge=>edge.id==='recovery-controller').state,'waiting');
 snapshot.controller_recovery.state='recovered';snapshot.controller_recovery.active.state='recovered';snapshot.controller_recovery.active.closed_at=at(30);
 view=buildControllerRecovery(snapshot,{nowMs});assert.equal(view.visual,'recent');assert.equal(view.label,'已恢复');
 snapshot.controller_recovery.active.closed_at=at(1200);assert.equal(buildControllerRecovery(snapshot,{nowMs}).visual,'ready');
});
test('needs attention and superseded incidents retain honest terminal status and all nine original modules',()=>{
 for(const [status,label,visual] of [['needs_attention','需要处理','unavailable'],['superseded','已由后续事件接替','waiting']]){
  const graph=buildArchitectureState(fixture(status),{nowMs}),recovery=graph.nodes.find(node=>node.id==='recovery');
  assert.equal(recovery.status,label);assert.equal(recovery.state,visual);
  assert.deepEqual(graph.nodes.filter(node=>!['recovery','research'].includes(node.id)).map(node=>node.id),['user','controller','memory','code','executor','worker','facts','evaluator','dsh']);
  assert.equal(graph.nodes.length,11);
 }
});
test('idle recovery publishes its own configured model and never inherits the owner model',()=>{
 const snapshot={native_controller:{execution:{model:'gpt-6-astra',provider:'krill',reasoning_effort:'high'}},controller_recovery:{enabled:true,state:'idle',active:null,diagnostic:{model:'qwen3.8-max',provider:'bailian-token-plan',reasoning_effort:'high',requested_effort:'high'}}};
 const view=buildControllerRecovery(snapshot,{nowMs}),graph=buildArchitectureState(snapshot,{nowMs});
 assert.equal(view.executionLabel,'qwen3.8-max · high · 百炼 Token Plan');assert.equal(view.visual,'ready');assert.equal(view.diagnosing,false);
 assert.equal(graph.nodes.find(n=>n.id==='controller').subtitle,'gpt-6-astra');
 assert.equal(graph.nodes.find(n=>n.id==='recovery').subtitle,view.executionLabel);
 assert.equal(buildControllerRecovery({native_controller:snapshot.native_controller},{nowMs}).executionLabel,'');
});
async function component(name){const out=await build({entryPoints:['src/'+name+'.jsx'],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});const module={exports:{}};new Function('require','module','exports',out.outputFiles[0].text)(require,module,module.exports);return module.exports.default;}
test('recovery view retains exact incident evidence without exposing arbitrary prompt fields',async()=>{
 const Pane=await component('controller-recovery-pane'),snapshot=fixture('recovered');
 Object.assign(snapshot.controller_recovery.active,{new_session_id:'owner-new',prompt:'NEVER_RENDER_PRIVATE_PROMPT',api_key:'NEVER_RENDER_CREDENTIAL'});
 snapshot.dashboard={sessions:[{id:'diagnostic-index',task_id:'recovery-task',session_id:'recovery-sid'}]};
 const html=renderToStaticMarkup(React.createElement(Pane,{snapshot}));
 for(const value of ['incident-1','PROCESS_EXIT','failed-turn','failed-sid','recovery-task','recovery-sid','owner-new','本次事故第 1 次','恢复原有实验目标','/api/codex/diagnostic-index'])assert.ok(html.includes(value),value);
 assert.doesNotMatch(html,/NEVER_RENDER|<details[^>]*open/);
 const Architecture=await component('architecture-pane'),graph=renderToStaticMarkup(React.createElement(Architecture,{snapshot}));
 assert.match(graph,/SYSTEM IN MOTION/);assert.match(graph,/一个负责人，两条进化路径/);assert.match(graph,/viewBox="0 0 600 434"/);
 assert.equal((graph.match(/<foreignObject /g)||[]).length,10);assert.match(graph,/architecture-node--recovery/);
 assert.match(graph,/任务与事实/);assert.match(graph,/恢复后验证/);
});
test('idle recovery model stays visible in card and diagram without manufacturing incident details',async()=>{
 const snapshot={controller_recovery:{enabled:true,state:'idle',diagnostic:{model:'qwen3.8-max',provider:'bailian-token-plan',reasoning_effort:'high'}}};
 for(const name of ['controller-recovery-pane','architecture-pane']){
  const Pane=await component(name),html=renderToStaticMarkup(React.createElement(Pane,{snapshot}));
  assert.match(html,/qwen3.8-max · high · 百炼 Token Plan/);assert.match(html,/待命/);assert.doesNotMatch(html,/事故与恢复依据|本次事故第/);
 }
});

test('local recovery and periodic status checks display independently of owner rotation',async()=>{
 const snapshot=fixture('diagnosing');
 snapshot.controller_recovery.status_check={interval_seconds:1800,last_check_at:at(30),next_check_at:at(-1770)};
 snapshot.controller_recovery.active.target='task';snapshot.controller_recovery.active.trigger='status_check';
 const view=buildControllerRecovery(snapshot,{nowMs});assert.match(view.checkLabel,/每 30 分钟/);
 const Pane=await component('controller-recovery-pane');
 const html=renderToStaticMarkup(React.createElement(Pane,{snapshot}));
 for(const label of ['独立任务；保留当前负责人会话','状态检查发现','最近检查'])assert.ok(html.includes(label),label);
});
