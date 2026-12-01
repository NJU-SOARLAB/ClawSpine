import test from 'node:test';
import assert from 'node:assert/strict';
import {buildControllerResearch} from '../src/controller-research-state.mjs';
import {buildArchitectureState} from '../src/architecture-state.mjs';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
const require=createRequire(import.meta.url);
const fixture=()=>({observed_at:new Date().toISOString(),tasks:[{id:'research-1',kind:'research',state:'running'}],native_controller:{status:'waiting',current_session_id:'owner-sol',execution:{model:'gpt-6-sol',reasoning_effort:'max'}},controller_research:{enabled:true,state:'running',active_task_id:'research-1',current_session_id:'research-astra',execution:{model:'gpt-6-astra',provider:'krill',reasoning_effort:'low'},memory:{config_file:'/private/config',bank_ids:['experiment-history']}}});
const node=(graph,id)=>graph.nodes.find(item=>item.id===id);
async function component(name){const out=await build({entryPoints:['src/'+name+'.jsx'],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});const module={exports:{}};new Function('require','module','exports',out.outputFiles[0].text)(require,module,module.exports);return module.exports.default;}

test('research and owner remain independently bound; only fresh exact research work lights the role',()=>{
 const snapshot=fixture(),graph=buildArchitectureState(snapshot);
 assert.equal(node(graph,'research').state,'active');assert.equal(node(graph,'research').subtitle,'gpt-6-astra · low · krill');
 assert.equal(node(graph,'controller').subtitle,'gpt-6-sol');assert.notEqual(node(graph,'controller').state,'active');assert.notEqual(node(graph,'code').state,'active');
 assert.equal(buildControllerResearch(snapshot).sessionId,'research-astra');
 for(const patch of [{tasks:[]},{tasks:[{id:'research-1',kind:'controller',state:'running'}]},{observed_at:'2020-01-01T00:00:00Z'},{tasks:[{id:'different-task',kind:'research',state:'running'}]}])assert.notEqual(buildControllerResearch({...snapshot,...patch}).visual,'active');
 assert.equal(graph.edges.find(e=>e.id==='memory-research').state,'unknown');
 snapshot.controller_research.memory.last_action='recall';snapshot.controller_research.memory.last_at=new Date().toISOString();
 assert.equal(buildArchitectureState(snapshot).edges.find(e=>e.id==='memory-research').state,'recent');
});
test('idle, queued, completed, disabled and needs attention are real states, not assumed model calls',()=>{
 for(const [state,label,visual] of [['idle','待命','ready'],['queued','等待执行','waiting'],['needs_attention','需要处理','unavailable']]){
  const snapshot=fixture();snapshot.controller_research.state=state;
  const view=buildControllerResearch(snapshot);assert.equal(view.label,label);assert.equal(view.visual,visual);assert.equal(view.active,false);
 }
 const snapshot=fixture();snapshot.controller_research.state='completed';snapshot.controller_research.latest_review={task_id:'research-1',completed_at:new Date().toISOString(),summary:'提出可检验的新方案。'};
 assert.equal(buildControllerResearch(snapshot).visual,'recent');assert.equal(buildArchitectureState(snapshot).edges.find(e=>e.id==='research-controller').state,'recent');
 snapshot.controller_research.latest_review.completed_at='2020-01-01T00:00:00Z';assert.equal(buildControllerResearch(snapshot).visual,'ready');
 assert.equal(buildControllerResearch({}).label,'未启用');
 for(const [state,expected] of [['ready','queued'],['done','completed'],['waiting_external','needs_attention'],['unavailable','needs_attention'],['cancelled','cancelled'],['not_configured','disabled']]){
  snapshot.controller_research.state=state;assert.equal(buildControllerResearch(snapshot).status,expected);assert.equal(buildControllerResearch(snapshot).active,false);
 }
});
test('research is shown as its own loop activity and never counted as implementation or final report',()=>{
 const snapshot=fixture(),progress=v2ExecutionProgress(snapshot,{}),workflow=progress.workflow;
 assert.deepEqual(workflow.current_node_ids,['research']);assert.equal(progress.stage_id,'evolution');assert.equal(progress.stage_label,'方案研究');
 assert.equal(workflow.nodes.find(n=>n.id==='hypothesis').planned,0);assert.deepEqual(progress.milestones.find(m=>m.id==='final-report').task_ids,[]);
 assert.deepEqual(workflow.loop_node_ids,['research','hypothesis','candidate-smoke','dev','selection','decision']);
 assert.ok(workflow.edges.some(e=>e.from==='initial-smoke'&&e.to==='research'&&e.kind==='parallel'));
 assert.ok(workflow.edges.some(e=>e.from==='research'&&e.to==='hypothesis'&&e.kind==='sequence'));
 assert.ok(workflow.edges.some(e=>e.from==='decision'&&e.to==='research'&&e.kind==='loop'));
 assert.ok(!workflow.edges.some(e=>e.from==='decision'&&e.to==='hypothesis'));
 snapshot.native_controller.status='blocked';const independent=v2ExecutionProgress(snapshot,{});assert.equal(independent.workflow.nodes.find(n=>n.id==='research').state,'current');
});
test('architecture keeps the original graph and displays independent research evidence without raw context',async()=>{
 const Architecture=await component('architecture-pane'),snapshot=fixture();
 snapshot.controller_research.latest_review={task_id:'research-1',summary:'明确假设与否定条件。',prompt:'SECRET_PROMPT'};
 const html=renderToStaticMarkup(React.createElement(Architecture,{snapshot}));
 for(const text of ['SYSTEM IN MOTION','一个负责人，两条进化路径','方案评审 Codex','gpt-6-astra · low · krill','gpt-6-sol','历史结果','Hindsight','research-astra','research-1','experiment-history','明确假设与否定条件'])assert.ok(html.includes(text),text);
 assert.equal((html.match(/<foreignObject /g)||[]).length,10);assert.match(html,/architecture-node--recovery/);assert.match(html,/<svg[\s\S]*architecture-node--research[\s\S]*<\/svg>/);assert.doesNotMatch(html,/architecture-research-band/);
 assert.doesNotMatch(html,/SECRET_PROMPT|\/private\/config/);
 const Pane=await component('execution-pane'),rendered=renderToStaticMarkup(React.createElement(Pane,{execution:v2ExecutionProgress(snapshot,{})}));
 assert.match(rendered,/data-stage="research" data-state="current" data-current="true"/);
 assert.match(rendered,/基线测评与版本迭代可同步进行/);
 assert.match(rendered,/结果与证据返回方案评审，进入下一轮/);
 assert.doesNotMatch(rendered,/execution-research-branch/);
 const loopRow=rendered.split('execution-flow-row--loop')[1].split('execution-loop-return')[0];
 assert.deepEqual([...loopRow.matchAll(/data-stage="([^"]+)"/g)].map(match=>match[1]),['research','hypothesis','candidate-smoke','dev','selection','decision']);
});
