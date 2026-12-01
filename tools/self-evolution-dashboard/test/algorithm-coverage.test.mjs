import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
import {legacyCore} from '../src/v2-legacy-core.mjs';
import {lineageView} from '../src/lineage-tree.mjs';
const require=createRequire(import.meta.url);
const fixture=()=>{
 const scopes=['r2r/q','rxr/q'],measure=(planned,valid=0,task_ids=[])=>({planned,valid,missing:planned-valid,invalid:0,active:task_ids.length,task_ids,active_task_ids:task_ids,complete:valid===planned});
 const current={candidate_id:'shared-v1',artifact:'/frozen/shared-v1',artifact_sha256:'same-algorithm',implementation_task_ids:[],scopes:scopes.map((scope,index)=>({scope,model:'q',registered:true,artifact_sha256:'same-algorithm',smoke:{state:index?'missing':'passed',verdict:index?null:'pass',task_id:index?null:'smoke-new'},dev:measure(24,index?0:6,index?[]:['new-dev']),selection:measure(12),currentissues:[],required_action:index?'派发本范围冒烟':'继续 DEV',state:index?'unstarted':'running'}))};
 const snapshot={observed_at:new Date().toISOString(),run:{status:'ready'},candidates:[{id:'base',scope:'',scopes},{id:'old',parent_id:'base',scope:'r2r/q'},{id:'shared-v1',parent_id:'base',scope:'',scopes,artifact:'/frozen/shared-v1'},{id:'later-unselected',parent_id:'base',scope:'rxr/q',created_at:1900000000}],tasks:[{id:'infra-old',kind:'development',state:'unavailable',candidate_id:null},{id:'infra-fixed',kind:'development',state:'done',candidate_id:null},{id:'smoke-old',kind:'smoke',state:'unavailable',candidate_id:'old',scope:'r2r/q'},{id:'smoke-new',kind:'smoke',state:'done',candidate_id:'shared-v1',scope:'r2r/q'},{id:'new-dev',kind:'evaluate',state:'running',candidate_id:'shared-v1',scope:'r2r/q'}],task_specs:[{id:'new-dev',split:'dev'}],smoke_checks:[{task_id:'smoke-old',candidate_id:'old',scope:'r2r/q',model:'q',state:'failed'},{task_id:'smoke-new',candidate_id:'shared-v1',scope:'r2r/q',model:'q',state:'passed',verdict:'pass'}],results:[{candidate_id:'shared-v1',scope:'r2r/q',model:'q',split:'dev',planned:24,valid:6}],algorithm_coverage:{mode:'shared',current_candidate_id:'shared-v1',baseline_candidate_id:'base',required_scopes:scopes,current,baseline:{candidate_id:'base',coverage_complete:true},history:{candidate_count:4,smoke:{task_count:2,passed:1,failed:1}}}};
 const config={search:{scopes:Object.fromEntries(scopes.map(scope=>[scope,{model:'q',episodes:Array.from({length:24},(_,i)=>({episode_id:'d'+i})),selection:{baseline_id:'base',episodes:Array.from({length:12},(_,i)=>({episode_id:'s'+i}))}}]))}};
 return {snapshot,config};
};
async function component(name){const out=await build({entryPoints:['src/'+name+'.jsx'],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});const m={exports:{}};new Function('require','module','exports',out.outputFiles[0].text)(require,m,m.exports);return m.exports;}
test('current shared version counts both required scopes, keeps undeployed gaps, and separates historical infrastructure',()=>{
 const {snapshot,config}=fixture(),p=v2ExecutionProgress(snapshot,config),node=id=>p.workflow.nodes.find(n=>n.id===id);
 assert.equal(node('candidate-smoke').done,1);assert.equal(node('candidate-smoke').planned,2);assert.equal(node('candidate-smoke').state,'partial');
 assert.deepEqual(node('candidate-smoke').task_ids,['smoke-new']);assert.equal(node('dev').done,6);assert.equal(node('dev').planned,48);assert.equal(node('selection').planned,24);
 assert.equal(node('hypothesis').planned,0);assert.equal(node('hypothesis').state,'observed');assert.equal(node('hypothesis').state_label,'产物已登记');
 assert.deepEqual(node('hypothesis').task_ids,[]);assert.equal(p.workflow.historical_nodes.find(n=>n.id==='hypothesis').planned,2);
 snapshot.algorithm_coverage.current.scopes[1].smoke={state:'failed',task_id:'rxr-failed',failure_code:'SMOKE_FAIL'};
 assert.equal(v2ExecutionProgress(snapshot,config).workflow.nodes.find(n=>n.id==='candidate-smoke').state,'blocked');
 snapshot.algorithm_coverage.current.state='closed';snapshot.algorithm_coverage.current.disposition='superseded';
 const closed=v2ExecutionProgress(snapshot,config);assert.deepEqual(closed.workflow.current_node_ids,[]);assert.match(closed.workflow.nodes.find(n=>n.id==='dev').state_label,/已关闭/);assert.equal(closed.workflow.nodes.find(n=>n.id==='dev').done,6);
});
test('shared current candidate remains one lineage node with both benchmark result rows',()=>{
 const {snapshot,config}=fixture();snapshot.results.push({candidate_id:'shared-v1',scope:'rxr/q',model:'q',split:'dev',planned:24,valid:3});
 const core=legacyCore(snapshot,config),candidate=core.candidates.find(c=>c.candidate_id==='shared-v1');
 assert.equal(core.candidates.filter(c=>c.candidate_id==='shared-v1').length,1);assert.deepEqual(candidate.scopes,['r2r/q','rxr/q']);
 assert.deepEqual(candidate.per_model.map(r=>r.scope),['r2r/q','rxr/q']);
 assert.equal(core.evolution.current.candidate_id,'shared-v1');
 assert.equal(lineageView(core.candidates,null,{currentCandidateId:core.evolution.current_candidate_id}).selected,'shared-v1');
});
test('current baseline admission is highlighted once while the later evolution loop waits for its first candidate',async()=>{
 const {snapshot,config}=fixture();
 snapshot.algorithm_coverage.current_candidate_id='base';snapshot.algorithm_coverage.current.candidate_id='base';snapshot.results=[];
 snapshot.candidates=snapshot.candidates.filter(candidate=>candidate.id==='base');
 snapshot.tasks=['r2r','rxr'].map(scope=>({id:'base-smoke-'+scope,kind:'smoke',state:'running',candidate_id:'base',scope:scope+'/q'}));
 snapshot.smoke_checks=snapshot.tasks.map(task=>({task_id:task.id,candidate_id:'base',scope:task.scope,model:'q',state:'running'}));
 snapshot.algorithm_coverage.current.scopes.forEach(row=>{row.smoke={state:'running',task_id:'base-smoke-'+row.scope.split('/')[0]};row.dev={planned:24,valid:0};row.selection={planned:12,valid:0};});
 let progress=v2ExecutionProgress(snapshot,config);
 assert.deepEqual(progress.workflow.current_node_ids,['initial-smoke']);
 for(const id of ['hypothesis','candidate-smoke','dev','selection','decision']){const node=progress.workflow.nodes.find(n=>n.id===id);assert.equal(node.state_label,'待首个新版本');assert.equal(node.state,'planned');assert.deepEqual(node.task_ids,[]);assert.deepEqual(node.running_task_ids,[]);assert.equal(node.planned,0);}
 assert.equal(progress.workflow.nodes.find(n=>n.id==='baseline').planned,72);
 assert.equal(progress.workflow.algorithm_coverage.current.scopes.length,2);
 const Pane=(await component('execution-pane')).default,html=renderToStaticMarkup(React.createElement(Pane,{execution:progress}));
 assert.equal((html.match(/aria-current="step"/g)||[]).length,1);assert.match(html,/data-stage="initial-smoke" data-state="current" data-current="true"/);assert.match(html,/data-coverage-scope="r2r\/q"/);assert.match(html,/data-coverage-scope="rxr\/q"/);
 snapshot.tasks.push({id:'research-independent',kind:'research',state:'running'});snapshot.controller_research={enabled:true,state:'running',active_task_id:'research-independent',execution:{model:'gpt-6-astra',reasoning_effort:'low'}};
 progress=v2ExecutionProgress(snapshot,config);assert.deepEqual(progress.workflow.current_node_ids,['initial-smoke','research']);
});
test('stopped legacy runs explicitly label cumulative records without rewriting old outcomes',()=>{
 const {snapshot,config}=fixture();delete snapshot.algorithm_coverage;snapshot.run.status='stopped';
 const before=JSON.stringify(snapshot),p=v2ExecutionProgress(snapshot,config);
 assert.equal(p.workflow.run_finished,true);assert.deepEqual(p.workflow.current_node_ids,[]);
 const implementation=p.workflow.nodes.find(n=>n.id==='hypothesis');assert.equal(implementation.count_label,'历史累计');assert.equal(implementation.done,1);assert.equal(implementation.planned,2);assert.match(implementation.state_label,/历史记录/);
 assert.equal(p.workflow.nodes.find(n=>n.id==='dev').state,'not_completed');assert.equal(JSON.stringify(snapshot),before);
});
test('coverage renders a per-benchmark matrix with current counters and folded historical evidence',async()=>{
 const {snapshot,config}=fixture(),Pane=(await component('execution-pane')).default;
 const html=renderToStaticMarkup(React.createElement(Pane,{execution:v2ExecutionProgress(snapshot,config)}));
 for(const text of ['当前统一算法版本','shared-v1','r2r','rxr','同版本冒烟','未运行','历史累计与失败记录','infra-old'])assert.ok(html.includes(text),text);
 assert.match(html,/data-coverage-scope="r2r\/q"/);assert.match(html,/data-coverage-scope="rxr\/q"/);assert.match(html,/<details class="execution-history-summary"><summary>/);
 const Candidate=(await component('lineage-pane')).Candidate,core=legacyCore(snapshot,config);
 const detail=renderToStaticMarkup(React.createElement(Candidate,{candidate:core.candidates.find(c=>c.candidate_id==='shared-v1')}));
 assert.match(detail,/统一算法 · 多 Benchmark 验证/);assert.match(detail,/data-coverage-scope="rxr\/q"/);
});
