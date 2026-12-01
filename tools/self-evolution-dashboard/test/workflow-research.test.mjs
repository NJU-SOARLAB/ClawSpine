import test from 'node:test';
import assert from 'node:assert/strict';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
import {workflowResearch} from '../src/workflow-research.mjs';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
const source='t-1111111111111111',follow='t-2222222222222222',interim='t-3333333333333333';
function fixture(){
 const config={search:{scopes:{'r2r/q':{model:'q',episodes:[],selection:{baseline_id:'B0',episodes:[]}}}}};
 const snapshot={observed_at:new Date().toISOString(),run:{status:'ready'},native_controller:{status:'waiting'},
 candidates:[{id:'B0',scope:'__shared__',scopes:['r2r/q']},{id:'B1',parent_id:'B0',scope:'__shared__',scopes:['r2r/q'],proposal:`One mechanism from independent research ${source}.`}],
 tasks:[{id:source,kind:'research',state:'done'},{id:follow,kind:'research',state:'done'},{id:interim,kind:'research',state:'running'},
 {id:'baseline',kind:'evaluate',candidate_id:'B0',scope:'r2r/q',state:'running'},
 {id:'dev',kind:'evaluate',candidate_id:'B1',scope:'r2r/q',state:'running'}],
 results:[{candidate_id:'B0',scope:'r2r/q',model:'q',split:'dev',planned:24,valid:12,pending:12}],
 controller_research:{enabled:true,state:'running',active_task_id:interim,execution:{model:'gpt-6-sol',reasoning_effort:'low'}},
 algorithm_coverage:{mode:'shared',baseline_candidate_id:'B0',current_candidate_id:'B1',required_scopes:['r2r/q'],current:{candidate_id:'B1',artifact_sha256:'one-hash',scopes:[{scope:'r2r/q',model:'q',smoke:{state:'passed'},dev:{planned:24,valid:6,active:1,task_ids:['dev']},selection:{planned:12,valid:0,task_ids:[]}}]}}};
 return {config,snapshot};
}
test('current version source remains complete while later interim research and baseline run in parallel',()=>{
 const {config,snapshot}=fixture(),before=JSON.stringify(snapshot),workflow=v2ExecutionProgress(snapshot,config).workflow;
 const sourceNode=workflow.nodes.find(n=>n.id==='research');assert.equal(sourceNode.state,'completed');assert.equal(sourceNode.state_label,'本版方案已返回');assert.deepEqual(sourceNode.task_ids,[source]);assert.equal(sourceNode.planned,0);
 const decision=workflow.nodes.find(n=>n.id==='decision');assert.equal(decision.state,'current');assert.deepEqual(decision.concurrent_research_task_ids,[interim]);
 assert.ok(workflow.current_node_ids.includes('baseline'));assert.ok(workflow.current_node_ids.includes('dev'));assert.ok(workflow.current_node_ids.includes('decision'));assert.ok(!workflow.current_node_ids.includes('research'));
 assert.deepEqual(workflow.research_context.history,{total:3,completed:2,task_ids:[source,follow,interim]});
 assert.ok(workflow.edges.some(e=>e.from==='initial-smoke'&&e.to==='baseline'&&e.kind==='parallel'));
 assert.ok(workflow.edges.some(e=>e.from==='initial-smoke'&&e.to==='research'&&e.kind==='parallel'));
 assert.ok(!workflow.edges.some(e=>e.from==='baseline'&&e.to==='research'));
 assert.equal(JSON.stringify(snapshot),before);
});
test('unlinked version never borrows latest completed research; structured missing references remain unverified',()=>{
 const {config,snapshot}=fixture();snapshot.candidates[1].proposal='No research reference recorded';
 let node=v2ExecutionProgress(snapshot,config).workflow.nodes.find(n=>n.id==='research');assert.equal(node.state_label,'方案来源待关联');assert.equal(node.state,'planned');
 snapshot.candidates[1].research_task_ids=['missing'];node=v2ExecutionProgress(snapshot,config).workflow.nodes.find(n=>n.id==='research');assert.equal(node.state_label,'来源回执待核验');assert.notEqual(node.state,'completed');
 snapshot.candidates[1].research_task_ids=[source];assert.deepEqual(workflowResearch(snapshot).source_ids,[source]);
});
test('later completed or failed research cannot overwrite the adopted source or imply final version decision',()=>{
 const {config,snapshot}=fixture();snapshot.tasks.find(t=>t.id===interim).state='done';
 let w=v2ExecutionProgress(snapshot,config).workflow;assert.equal(w.nodes.find(n=>n.id==='research').state,'completed');assert.equal(w.nodes.find(n=>n.id==='decision').state,'observed');assert.equal(w.nodes.find(n=>n.id==='decision').planned,0);
 snapshot.tasks.find(t=>t.id===source).state='unavailable';w=v2ExecutionProgress(snapshot,config).workflow;assert.equal(w.nodes.find(n=>n.id==='research').state,'blocked');
});
test('render shows sibling baseline/iteration tracks and research history only in details, never 2/3 at source',async()=>{
 const out=await build({entryPoints:['src/execution-workflow.jsx'],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],loader:{'.css':'empty'},logLevel:'silent'}),module={exports:{}};
 new Function('require','module','exports',out.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
 const {config,snapshot}=fixture(),html=renderToStaticMarkup(React.createElement(module.exports.default,{workflow:v2ExecutionProgress(snapshot,config).workflow}));
 assert.match(html,/data-parallel-track="baseline"/);assert.match(html,/data-parallel-track="iteration"/);assert.match(html,/本版方案已返回/);assert.match(html,/后续研究进行中/);assert.match(html,/<details><summary>研究历史 · 已完成 2 次，共 3 次/);
 const research=html.match(/<button[^>]*data-stage="research"[\s\S]*?<\/button>/)?.[0];assert.ok(research);assert.doesNotMatch(research,/execution-node-count|data-current="true"/);
 assert.doesNotMatch(html,/基线就绪后进入进化循环|基线与历史结果、长期经验 → 方案评审/);
});
