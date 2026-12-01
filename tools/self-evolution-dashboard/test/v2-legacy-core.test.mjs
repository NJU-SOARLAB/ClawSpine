import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {legacyCore} from '../src/v2-legacy-core.mjs';
import {buildBenchmarkHistory} from '../src/benchmark-history.mjs';
import {buildForest} from '../src/lineage-tree.mjs';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function fixture(){
 const config={id:'fresh',started_at:'2026-09-21T00:00:00Z',deadline:'2026-09-22T00:00:00Z',search:{scopes:{'r2r_ce/model':{model:'model',episodes:[{episode_id:'d'}],selection:{baseline_id:'base',episodes:[{episode_id:'a'},{episode_id:'b'}]}}}}};
 const row=(id,split,planned,valid)=>({candidate_id:id,scope:'r2r_ce/model',model:'model',split,planned,valid,successes:0,sr:valid?0:null,infra_failures:0,complete:valid===planned,unrun:planned-valid,pending:0});
 const evaluation=(id,candidate,split,episode,at)=>({id,candidate_id:candidate,scope:'r2r_ce/model',model:'model',split,episode_id:episode,valid:true,success:false,metrics:{spl:0,distance_to_goal:4,ndtw:.1},created_at:at});
 const s={schema:'self-evolution.v2',snapshot_id:'new',generated_at:'2026-09-21T12:00:00Z',run:{id:'fresh',status:'ready',limits:{}},candidates:[{id:'base',parent_id:null,status:'active',scope:'r2r_ce/model',created_at:1790000000,proposal:'base'},{id:'child',parent_id:'base',status:'active',scope:'r2r_ce/model',created_at:1790000100,proposal:'measured change'}],tasks:[{id:'old',kind:'smoke',candidate_id:'retired',state:'unavailable'},{id:'new',kind:'evaluate',candidate_id:'child',scope:'r2r_ce/model',state:'running'}],results:[row('base','selection',2,2),row('child','selection',2,1),row('child','dev',1,1)],events:[],usage:[],comparisons:[{scope:'r2r_ce/model',model:'model',candidate_id:'child',baseline_id:'base',complete:false,promotion:false}],dashboard:{evaluations:[evaluation(1,'base','selection','a','2026-09-21T01:00:00Z'),evaluation(2,'base','selection','b','2026-09-21T02:00:00Z'),evaluation(3,'child','selection','a','2026-09-21T03:00:00Z'),evaluation(4,'child','dev','d','2026-09-21T04:00:00Z')],workers:[],metrics:[],media:[],usage_timeline:[]}};
 return {s,config};
}
test('original benchmark graph uses current fixed selection, actual times, and excludes partial candidate',()=>{
 const {s,config}=fixture(),core=legacyCore(s,config),history=buildBenchmarkHistory({...s,...core});
 assert.equal(core.run.stage_id,core.execution.stage_id);
 assert.equal(core.evolution.phase_source,core.execution.source);
 assert.equal(history.summary.measured,1);assert.equal(history.summary.improved,0);
 assert.equal(history.cards[0].series[0].baseline.at,'2026-09-21T02:00:00Z');
 assert.equal(history.cards[0].series[0].observations.length,1);
 assert.equal(core.evolution.adopted_count,0);
 assert.equal(core.development.counts.terminal_task_trials,1);
 assert.equal(buildForest(core.candidates).edges.length,1);
});
test('missing receipt times and mismatched tasks cannot fabricate comparable curves',()=>{
 const {s,config}=fixture();s.dashboard.evaluations[1].episode_id='foreign';
 let core=legacyCore(s,config);assert.equal(buildBenchmarkHistory({...s,...core}).summary.measured,0);
 s.dashboard.evaluations=[];core=legacyCore(s,config);
 assert.equal(buildBenchmarkHistory({...s,...core}).summary.measured,0);
 assert.ok(core.evolution.points.every(p=>p.at===null));
});
test('original metric, lineage, development, progress and operations panes render adapter facts',async()=>{
 const {s,config}=fixture(),snapshot={...s,...legacyCore(s,config)},temp=fs.mkdtempSync(path.join(root,'.v2-core-render-'));
 try {
  // No bound baseline pass or task with a known running split: show waiting without inventing a phase.
  assert.equal(snapshot.execution.stage_id,'waiting');
  for(const [name,props,expect] of [
   ['metrics-pane',{snapshot},'Benchmark 最佳成绩随时间'],
   ['lineage-pane',{snapshot,candidates:snapshot.candidates,demos:[]},'家族树与版本审阅'],
   ['development-pane',{development:snapshot.development},'开发任务对照'],
   ['evolution-progress',{snapshot},'等待任务'],
   ['operations-pane',{operations:snapshot.operations,now:Date.parse(s.generated_at)},'当前运行'],
   ['execution-pane',{execution:snapshot.execution,monitoring:snapshot.run.monitoring,elapsed:12},'实际执行进度'],
   ['codex-pane',{monitoring:{primary_review:{review_id:'finished-fixture',status:'completed'}}},'最近工程 CLI'],
   ['evolution-trends',{data:snapshot.evolution},'分别显示全部模型'],
  ]) {
   const file=path.join(temp,name+'.mjs');
   buildSync({entryPoints:[path.join(root,'src',name+'.jsx')],bundle:true,platform:'node',format:'esm',external:['react','react-dom','zustand','use-sync-external-store'],loader:{'.css':'empty'},outfile:file});
   const {default:Pane}=await import(pathToFileURL(file));
   const html=renderToStaticMarkup(React.createElement(Pane,props));assert.ok(html.includes(expect),name);
  }
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});

test('baseline starts before its first result and every headline uses the seven-stage projection',()=>{
 const {s,config}=fixture();
 s.candidates=s.candidates.filter(c=>c.id==='base');s.results=[];s.dashboard.evaluations=[];s.comparisons=[];
 s.stage={id:'baseline',label:'固定基线测评'};
 s.smoke_checks=[{scope:'r2r_ce/model',state:'passed',verdict:'pass'}];
 s.tasks=[{id:'baseline-first',kind:'evaluate',candidate_id:'base',state:'running'}];
 const core=legacyCore(s,config);
 assert.equal(core.execution.stage_id,'baseline');
 assert.equal(core.run.stage_id,'baseline');
 assert.equal(core.evolution.phase,'baseline');
 assert.equal(core.evolution.phase_label,core.execution.stage_label);
 assert.ok(core.operations.summary.headline.startsWith(core.execution.stage_label));
 assert.equal(core.evolution.hypothesis_count,0);
 assert.deepEqual(core.evolution.hypotheses,[]);
 assert.equal(core.candidates.length,1);
 assert.equal(core.candidates[0].cohort,'local_frozen_baseline');
});
test('seed roots are retained as candidates but only derived candidates count as hypotheses',()=>{
 const {s,config}=fixture();s.candidates.push({id:'independent-seed',parent_id:null,status:'active',scope:'r2r_ce/model',proposal:'ordinary seed'});
 const core=legacyCore(s,config);
 assert.equal(core.candidates.length,3);
 assert.equal(core.evolution.hypothesis_count,1);
 assert.deepEqual(core.evolution.hypotheses.map(h=>h.id),['child']);
 for(const status of ['ready','paused','finished']){
  s.run.status=status;const view=legacyCore(s,config);
  assert.equal(view.run.stage_id,view.execution.stage_id);
  assert.equal(view.evolution.phase,view.execution.stage_id);
  assert.equal(view.evolution.phase_label,view.execution.stage_label);
 }
});
test('rolling event window cannot move phase start past a completed baseline',()=>{
 const {s,config}=fixture();delete config.started_at;
 config.experiment_phase={started_at:'2026-09-21T00:00:00Z'};
 s.events=[{at:'2026-09-21T11:00:00Z',type:'recent'}];
 const core=legacyCore(s,config);
 assert.equal(core.run.t0,config.experiment_phase.started_at);
 assert.equal(buildBenchmarkHistory({...s,...core}).summary.measured,1);
});

test('configured baseline denominator includes selection never dispatched after smoke failure',()=>{
 const {s,config}=fixture();config.search.scopes['rxr_ce/model']={model:'model',episodes:[{episode_id:'rxr-d'}],selection:{baseline_id:'rxr-base',episodes:[{episode_id:'rxr-s'}]}};
 s.candidates.push({id:'rxr-base',parent_id:null,status:'active',scope:'rxr_ce/model'});
 s.smoke_checks=[{scope:'rxr_ce/model',model:'model',state:'failed',summary:'missing stop'}];
 const core=legacyCore(s,config);
 assert.equal(core.progress.planned_b0,5);
 const missing=core.baseline_family.rows.find(r=>r.scope==='rxr_ce/model'&&r.split==='selection');
 assert.equal(missing.planned,1);assert.equal(missing.valid,0);assert.equal(missing.status,'blocked_pending');
 assert.equal(core.execution.milestones.find(m=>m.id==='baseline').planned,5);
});
test('development uses actual artifact, release and attempt usage evidence',()=>{
 const {s,config}=fixture();const row=s.dashboard.evaluations.find(e=>e.split==='dev');row.attempt_id='attempt';
 s.dashboard.candidate_artifacts=[{candidate_id:'child',prompt_hash:'actual-hash'}];
 s.dashboard.workers=[{id:'attempt',reported_task_release:true}];
 s.dashboard.usage_timeline=[{attempt_id:'attempt',input_tokens:100,output_tokens:10}];
 const core=legacyCore(s,config),observed=core.development.groups[0].rows[0];
 assert.equal(observed.prompt.sha256,'actual-hash');assert.equal(observed.released,true);
 assert.equal(observed.usage.known_tokens,110);assert.equal(observed.usage.basis,'attempt_total');
 assert.equal(observed.usage.requests,null);assert.equal(core.development.scoring_basis,'controller_dev');
});
test('current iteration uses known invalid and skip counts while blocked baseline is not called skipped',()=>{
 const {s,config}=fixture();s.conversation={service_connected:true};
 config.search.scopes['rxr_ce/model']={model:'model',episodes:[{episode_id:'d'}],selection:{baseline_id:'rxr',episodes:[{episode_id:'s'}]}};
 s.smoke_checks=[{scope:'rxr_ce/model',model:'model',state:'failed'}];
 const core=legacyCore(s,config);
 assert.equal(core.evolution.cohorts.find(c=>c.candidate_id==='child').invalid,0);
 assert.equal(core.evolution.cohorts.find(c=>c.candidate_id==='child').skipped,0);
 assert.equal(core.baseline_family.blocked_unrun,2);
 assert.equal(core.baseline_family.explicitly_skipped,0);
 assert.equal(core.baseline_family.failed_before_admission,null);
 assert.equal(core.operations.summary.primary_cli_state,'idle');
});
