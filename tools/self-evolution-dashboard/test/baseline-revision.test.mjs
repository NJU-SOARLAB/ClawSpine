import test from 'node:test';
import assert from 'node:assert/strict';
import {baselineRevisions} from '../src/v2-baseline.mjs';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
import {legacyCore} from '../src/v2-legacy-core.mjs';

function fixture(){
 const config={id:'repair-test',search:{scopes:{'rxr/q':{model:'q',episodes:[{episode_id:'d'}],selection:{
  baseline_id:'repaired',episodes:[{episode_id:'s'}],baseline_revision:{original_id:'original',current_id:'repaired',superseded_ids:['original','failed-repair'],reason:'Gateway integration repaired; actor unchanged'}}}}}};
 const row=(candidate_id,split,valid)=>({candidate_id,scope:'rxr/q',model:'q',split,planned:1,valid,terminal:1,unmeasured_terminal:1-valid,pending:0,complete:valid===1,successes:0,sr:valid?0:null});
 const snapshot={run:{id:'repair-test',status:'ready',limits:{}},tasks:[{id:'bad',kind:'evaluate',candidate_id:'original',state:'unavailable'}],
  candidates:[{id:'original',status:'retired'},{id:'failed-repair',parent_id:'original',status:'retired'},{id:'repaired',parent_id:'failed-repair',status:'active'},{id:'child',parent_id:'repaired',status:'active'}],
  results:[row('original','dev',0),row('failed-repair','dev',0),row('repaired','dev',1),row('repaired','selection',1)],comparisons:[],events:[],dashboard:{}};
 return {config,snapshot};
}
test('explicit repaired control completes baseline without erasing failed records or counting repairs as hypotheses',()=>{
 const {config,snapshot}=fixture(),before=JSON.stringify(snapshot);
 const view=legacyCore(snapshot,config),base=view.execution.milestones.find(m=>m.id==='baseline');
 assert.equal(base.done,2);assert.equal(base.planned,2);assert.equal(base.state,'completed');
 assert.match(base.detail,/修复版基线/);assert.equal(view.evolution.hypothesis_count,1);
 assert.equal(view.candidates.find(c=>c.candidate_id==='failed-repair').cohort,'historical_baseline');
 assert.equal(view.suite_metrics.find(r=>r.candidate_id==='original').valid,0);
 assert.equal(JSON.stringify(snapshot),before);
});
test('names, scores or a stale declaration cannot silently change the selected control',()=>{
 const {config,snapshot}=fixture();config.search.scopes['rxr/q'].selection.baseline_id='original';
 assert.deepEqual(baselineRevisions(config),[]);
 const base=v2ExecutionProgress(snapshot,config).milestones.find(m=>m.id==='baseline');
 assert.equal(base.done,0);assert.equal(base.planned,2);
});
