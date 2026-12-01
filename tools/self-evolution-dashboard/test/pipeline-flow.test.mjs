import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {legacyCore} from '../src/v2-legacy-core.mjs';
import {buildBenchmarkHistory} from '../src/benchmark-history.mjs';
import {lineageView} from '../src/lineage-tree.mjs';
import {treeSearchSummary} from '../src/tree-search-state.mjs';
import {smokePresentation} from '../src/self-evolution-v2-view.mjs';

function fixture(){
 const scopes=['r2r_ce/model','rxr_ce/model'];
 const config={id:'pipeline-fixture',started_at:'2026-09-30T00:00:00Z',search:{scopes:Object.fromEntries(scopes.map(scope=>[scope,{model:'model',episodes:[{episode_id:'d1'},{episode_id:'d2'}],selection:{baseline_id:'B0',episodes:[{episode_id:'s1'}]}}]))}};
 const count=(planned,valid,successes=0)=>({planned,valid,successes,missing:planned-valid,invalid:0,active:0,scheduled:valid,task_ids:[],complete:valid===planned});
 const coverage=(id,dev,selection)=>({candidate_id:id,artifact_sha256:id,state:dev===2?'complete':'partial',scopes:scopes.map(scope=>({scope,model:'model',smoke:{state:'passed',verdict:'pass',task_id:`smoke-${id}-${scope}`},dev:count(2,dev,id==='C1'?1:0),selection:count(1,selection),currentissues:[]}))});
 const baseline=coverage('B0',2,1),child=coverage('C1',2,0),partial=coverage('C2',1,0);
 const snapshot={schema:'self-evolution.v2',generated_at:'2026-09-30T10:00:00Z',run:{id:config.id,status:'ready'},candidates:[{id:'B0',status:'active',scopes},{id:'C1',parent_id:'B0',status:'active',scopes},{id:'C2',parent_id:'B0',status:'active',scopes}],tasks:[{id:'research',kind:'research',state:'done'},{id:'implementation',kind:'proposal',state:'done',candidate_id:'C1'}],smoke_checks:[],results:[],dashboard:{evaluations:[]},events:[],usage:[],comparisons:[],algorithm_coverage:{mode:'shared',current_candidate_id:'B0',baseline_candidate_id:'B0',baseline,current:baseline,required_scopes:scopes},tree_search:{enabled:true,frontier:[{candidate_id:'C1',state:'measured'}],nodes:[baseline,child,partial].map(coverage=>({candidate_id:coverage.candidate_id,coverage})),proposals:[]},pipeline:{enabled:true,policy:'baseline_first_v1',run_status:'ready',status:'exploration',baseline_id:'B0',baseline_complete:true,candidate_measurement_allowed:true,design_open:true,baseline,candidates:[{candidate_id:'C1',dev_complete:true,selection_required:false,selection_complete:false},{candidate_id:'C2',dev_complete:false,selection_required:false,selection_complete:false}],shortlist:null,comparisons:scopes.map(scope=>({scope,model:'model',candidate_id:'C1',baseline_id:'B0',split:'dev',complete:true,comparable:true,planned_pairs:2,valid_pairs:2,baseline_sr:0,candidate_sr:.5,delta_sr:.5}))}};
 for(const candidate of [baseline,child,partial])for(const scope of candidate.scopes){
  snapshot.smoke_checks.push({...scope.smoke,scope:scope.scope,model:'model',candidate_id:candidate.candidate_id,updated_at:'2026-09-30T01:00:00Z'});
  snapshot.tasks.push({id:scope.smoke.task_id,kind:'smoke',state:'done',scope:scope.scope,candidate_id:candidate.candidate_id});
  for(const split of ['dev','selection']){
   const measurement=scope[split];
   snapshot.results.push({...measurement,candidate_id:candidate.candidate_id,scope:scope.scope,model:'model',split,sr:measurement.valid?measurement.successes/measurement.valid:null,unrun:measurement.missing,pending:0});
   for(let i=0;i<measurement.valid;i++)snapshot.dashboard.evaluations.push({id:snapshot.dashboard.evaluations.length+1,candidate_id:candidate.candidate_id,scope:scope.scope,model:'model',split,episode_id:split==='dev'?`d${i+1}`:'s1',valid:true,success:i<measurement.successes,metrics:{spl:0,distance_to_goal:4,ndtw:.1},created_at:candidate.candidate_id==='B0'?'2026-09-30T02:00:00Z':'2026-09-30T03:00:00Z'});
  }
 }
 snapshot.smoke_checks.push({task_id:'cancelled-duplicate',candidate_id:'B0',scope:scopes[1],model:'model',state:'uncertain',summary:'Cancelled duplicate; original pass retained',updated_at:'2026-09-30T04:00:00Z'});
 return {snapshot,config};
}

async function component(name){
 const out=await build({entryPoints:[`src/${name}.jsx`],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],loader:{'.css':'empty'},logLevel:'silent'}),module={exports:{}};
 new Function('require','module','exports',out.outputFiles[0].text)(createRequire(import.meta.url),module,module.exports);
 return module.exports;
}

test('one projection keeps canonical smoke, B0 focus, every branch and DEV/selection evidence consistent',async()=>{
 const {snapshot,config}=fixture();
 for(const scope of Object.values(config.search.scopes))delete scope.selection.baseline_id;
 const before=JSON.stringify(snapshot),core=legacyCore(snapshot,config),view={...snapshot,...core};
 const nodes=core.execution.workflow.nodes,stage=id=>nodes.find(node=>node.id===id);
 assert.equal(stage('initial-smoke').done,2);
 assert.ok(smokePresentation(snapshot).current.every(row=>row.state==='passed'));
 assert.equal(smokePresentation(snapshot).history[0].task_id,'cancelled-duplicate');
 assert.ok(core.evolution.configured_comparisons.every(row=>row.status==='pending'));
 assert.equal(stage('candidate-smoke').done,4);
 assert.equal(stage('dev').done,6);
 assert.notEqual(stage('hypothesis').state_label,'待首个新版本');
 assert.equal(stage('research').state_label,'已有研究记录');
 assert.ok(core.candidates.every(candidate=>candidate.algorithm_coverage.scopes.length===2));
 assert.ok(!core.execution.workflow.loop_node_ids.includes('selection'));
 assert.equal(stage('selection').planned,0);
 const history=buildBenchmarkHistory(view);
 assert.equal(history.split,'dev');assert.equal(history.summary.measured,2);
 for(const card of history.cards){assert.equal(card.series[0].baseline.metrics.sr,0);assert.equal(card.series[0].best.candidate_id,'C1');}
 assert.equal(history.partial_dev.length,2);assert.ok(history.partial_dev.every(row=>row.candidate_id==='C2'&&row.sr===0));
 const selection=buildBenchmarkHistory(view,{split:'selection'});
 assert.equal(selection.summary.comparable,0);assert.ok(selection.cards.every(card=>card.series[0].observations.length===1));
 const Chart=(await component('benchmark-history')).default;
 const html=renderToStaticMarkup(React.createElement(Chart,{snapshot:view}));
 for(const text of ['完整 DEV','最终 selection','局部 DEV 覆盖','0.0%','C1','C2'])assert.ok(html.includes(text),text);
 assert.equal(JSON.stringify(snapshot),before);
 const sealed=structuredClone(snapshot);
 for(const row of sealed.results.filter(row=>row.split==='selection'))Object.assign(row,{sealed:true,successes:null,sr:null});
 const sealedCore=legacyCore(sealed,config),sealedHistory=buildBenchmarkHistory({...sealed,...sealedCore},{split:'selection'});
 assert.equal(sealedHistory.summary.measured,0);
 assert.ok(sealedCore.suite_metrics.filter(row=>row.split==='selection').every(row=>row.conservative_success_rate===null&&row.success_rate===null));
});

test('backend baseline wait, frozen shortlist and stop drive the UI without changing historical tree facts',async()=>{
 const {snapshot,config}=fixture();
 snapshot.pipeline.status='baseline';snapshot.pipeline.baseline_complete=false;snapshot.pipeline.candidate_measurement_allowed=false;
 let core=legacyCore(snapshot,config),workflow=core.execution.workflow;
 assert.equal(workflow.nodes.find(node=>node.id==='dev').state_label,'等待完整 B0');
 assert.ok(workflow.edges.some(edge=>edge.from==='baseline'&&edge.to==='candidate-smoke'&&edge.kind==='dependency'));
 const initial=structuredClone(snapshot);
 initial.candidates=initial.candidates.filter(candidate=>candidate.id==='B0');
 initial.tasks=initial.tasks.filter(task=>task.candidate_id==='B0');
 initial.controller_research={enabled:true,state:'idle'};
 let initialWorkflow=legacyCore(initial,config).execution.workflow;
 let research=initialWorkflow.nodes.find(node=>node.id==='research');
 assert.equal(research.state,'planned');assert.equal(research.state_label,'待研究派工');assert.equal(research.subtitle,'可与基线并行');
 assert.equal(initialWorkflow.nodes.find(node=>node.id==='dev').state_label,'等待完整 B0');
 assert.ok(!initialWorkflow.current_node_ids.includes('research'));
 initial.tasks.push({id:'research-preparation',kind:'research',state:'running'});
 initialWorkflow=legacyCore(initial,config).execution.workflow;research=initialWorkflow.nodes.find(node=>node.id==='research');
 assert.equal(research.state,'current');assert.equal(research.state_label,'与基线同步研究');
 assert.ok(initialWorkflow.current_node_ids.includes('research'));
 snapshot.pipeline.status='final_selection';snapshot.pipeline.baseline_complete=true;snapshot.pipeline.candidate_measurement_allowed=true;
 snapshot.pipeline.design_open=false;snapshot.pipeline.shortlist={candidate_ids:['C1']};snapshot.pipeline.candidates[0].selection_required=true;
 snapshot.pipeline.comparisons.push({candidate_id:'C1',scope:'r2r_ce/model',model:'model',split:'selection',complete:false,comparable:false,planned_pairs:1,valid_pairs:0});
 core=legacyCore(snapshot,config);assert.equal(core.execution.milestones.find(node=>node.id==='selection').planned,1);
 snapshot.run.status='stopped';snapshot.pipeline.run_status='stopped';snapshot.pipeline.status='stopped';
 core=legacyCore(snapshot,config);assert.deepEqual(core.execution.workflow.current_node_ids,[]);
 assert.equal(treeSearchSummary(core.tree_search).stopped,true);
 assert.equal(lineageView(core.candidates,null,{mode:'all',treeSearch:core.tree_search}).roles.get('C1'),'frontier-history');
 const Tree=(await component('tree-search-pane')).default;
 assert.match(renderToStaticMarkup(React.createElement(Tree,{tree:core.tree_search})),/停止时前沿/);
 const Workflow=(await component('execution-workflow')).default;
 const html=renderToStaticMarkup(React.createElement(Workflow,{workflow:core.execution.workflow}));
 assert.match(html,/本轮已结束/);assert.match(html,/原始结果保留/);assert.match(html,/完整 B0 后才开启候选 GPU 测量/);
 assert.doesNotMatch(html,/待首个新版本|不阻塞候选测试/);
 const runtime=structuredClone(snapshot);
 for(const row of runtime.smoke_checks){row.contract='runtime-runnability-v1';row.checker='native_receipts';row.checks={binding:'pass',native_execution:'pass',evaluator:'pass',release:'pass'};}
 const Smoke=(await component('current-smoke')).default;
 const smokeHtml=renderToStaticMarkup(React.createElement(Smoke,{checks:runtime.smoke_checks,execution:legacyCore(runtime,config).execution}));
 assert.match(smokeHtml,/原生回执检查 · 无模型审阅会话/);
});
