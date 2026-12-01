import {pathToFileURL} from 'node:url';
import {requireRunRoot} from '../../src/run-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {project} from '../../src/projection.mjs';
const root=pathToFileURL(requireRunRoot()+'/');
const run=JSON.parse(fs.readFileSync(new URL('run.json',root)));
const events=fs.readFileSync(new URL('results/events/prompt-development-lineage-v1.jsonl',root),'utf8').trim().split('\n').map(JSON.parse);

test('actual historical lineage retains both rejected/unpromoted branches without scoring or rebilling',()=>{
  const before=project(run,[]),after=project(run,events);
  assert.equal(after.candidates.length,3);
  assert.deepEqual(after.progress,before.progress);
  assert.deepEqual(after.usage,before.usage);
  assert.deepEqual(after.suite_metrics,before.suite_metrics);
  const nodes=Object.fromEntries(after.candidates.map(c=>[c.candidate_id,c]));
  assert.equal(nodes['P1-progress'].parent_candidate_id,'B0');
  assert.equal(nodes['P2-route-recovery'].parent_candidate_id,'B0');
  assert.equal(nodes['P1-progress'].decision,'retain_unpromoted_not_adopted');
  assert.equal(nodes['P2-route-recovery'].decision,'rejected');
  assert.equal(nodes.B0.comparisons.length,2);
  assert.equal(nodes.B0.history.length,2);
  assert.equal(nodes['P1-progress'].history.length,2);
  assert.equal(nodes['P2-route-recovery'].per_model.length,2);
  assert.equal(nodes['P1-progress'].prompt_bytes,3360);
  assert.equal(nodes['P2-route-recovery'].prompt.verified,true);
  assert.equal(project(run,events.slice().reverse()).snapshot_id,after.snapshot_id);
});

test('prospective baseline alias and trial-bound local condition survive reports, never relabeling history',()=>{
  const condition={condition_id:'navigation-local-frozen-v1',claim_scope:'local_vln_ce_like',official_equivalence:false,runtime_version:'0.3.3',geometry_policy:'frozen_local_assets'};
  const localRun={...run,baseline_candidate_id:'B0-local-v1',baseline_candidates_by_suite:{},benchmark_condition:condition};
  const identity={run_id:run.run_id,source_id:'test',candidate_id:'B0-local-v1',model:run.models[0],suite:'R2R-CE',split:'dev',episode_id:'original-dev',attempt_id:'test',occurred_at:'2026-09-18T02:00:00Z'};
  const trial=[{...identity,type:'trial_admitted',event_id:'a',payload:{benchmark_condition:condition}},{...identity,type:'trial_finished',event_id:'b',payload:{scored:true,status:'completed',success:false,metrics:{ndtw:.1}}}];
  const report=project(localRun,[...events,...trial]);
  assert.equal(report.progress.b0.admitted,1);
  assert.equal(report.progress.b0.completed,1);
  assert.equal(report.progress.not_run,227);
  const row=report.suite_metrics.find(r=>r.model===run.models[0]&&r.suite==='R2R-CE'&&r.split==='dev');
  assert.deepEqual(row.benchmark_condition,condition);
  assert.equal(row.official_equivalence,false);
  assert.equal(report.candidates.find(c=>c.candidate_id==='B0').scored,false);
  const unlabelled=project(localRun,trial.map(e=>({...e,payload:{...e.payload,benchmark_condition:undefined}})));
  assert.equal(unlabelled.suite_metrics.find(r=>r.valid).condition_id,null);
});

test('unbound historical attempts prevent an aggregate from inheriting a new local condition',()=>{
  const condition={condition_id:'local-v1',claim_scope:'local_vln_ce_like',official_equivalence:false,runtime_version:'0.3.3',geometry_policy:'frozen_local_assets'};
  const make=(id,benchmark_condition)=>['trial_admitted','trial_finished'].map((type,index)=>({run_id:run.run_id,event_id:id+index,type,candidate_id:'B0',model:run.models[0],suite:'R2R-CE',split:'dev',episode_id:id,attempt_id:id,occurred_at:'2026-09-18T02:00:00Z',payload:{benchmark_condition,scored:true,status:'completed',success:false}}));
  const report=project({...run,baseline_candidate_id:'B0',baseline_candidates_by_suite:{}},[...make('old',undefined),...make('new',condition)]);
  const row=report.suite_metrics.find(r=>r.valid);
  assert.equal(row.valid,2);
  assert.equal(row.condition_id,null);
  assert.equal(row.condition_conflict,true);
  assert.equal(row.unbound_condition_attempts,1);
  assert.equal(row.baseline_delta_pp,null);
});

test('same named condition with different runtime or geometry cannot produce a baseline delta',()=>{
  const base={condition_id:'local-v1',claim_scope:'local_vln_ce_like',official_equivalence:false,runtime_version:'0.3.3',geometry_policy:'frozen_local_assets'};
  const make=(candidate_id,condition)=>['trial_admitted','trial_finished'].map((type,index)=>({run_id:run.run_id,event_id:candidate_id+index,type,candidate_id,model:run.models[0],suite:'R2R-CE',split:'dev',episode_id:'original-dev',attempt_id:candidate_id,occurred_at:'2026-09-18T02:00:00Z',payload:{benchmark_condition:condition,scored:true,status:'completed',success:false}}));
  for(const changed of [{...base,runtime_version:'0.9.0'},{...base,geometry_policy:'different_assets'}]){
    const report=project({...run,baseline_candidate_id:'B0',baseline_candidates_by_suite:{}},[...make('B0',base),...make('candidate',changed)]);
    assert.equal(report.suite_metrics.find(r=>r.candidate_id==='candidate'&&r.valid).baseline_delta_pp,null);
  }
});
