import test from 'node:test';
import assert from 'node:assert/strict';
import {project} from '../src/projection.mjs';
import {baselineCandidateForSuite} from '../src/baseline-family.mjs';
const run={run_id:'t',models:['qwen3.8-flash','deepseek-v4.1-flash'],baseline_candidate_id:'B0-local-v1',baseline_candidates_by_suite:{'HM3D ObjectNav':'B0-objectnav-v2'}};
const condition={condition_id:'navigation-local-frozen-v1',claim_scope:'local_vln_ce_like',official_equivalence:false};
let seq=0;
function trial(candidate,suite,success,extra={}){const attempt=candidate+'-'+suite;return ['trial_admitted','trial_finished'].map(type=>({event_id:String(++seq),source_id:'t',source_seq:seq,run_id:'t',occurred_at:'2026-09-18T00:00:00Z',type,model:run.models[0],candidate_id:candidate,suite,split:'dev',episode_id:'original1',attempt_id:attempt,payload:{benchmark_condition:condition,...(type==='trial_finished'?{scored:true,status:'completed',success}:{})},...extra}));}
test('per-suite baselines fill fixed228 without aliasing old candidate attempts',()=>{
 const s=project(run,[...trial('B0-local-v1','R2R-CE',false),...trial('B0-local-v1','HM3D ObjectNav',true),...trial('B0-objectnav-v2','HM3D ObjectNav',false)]);
 assert.equal(s.progress.planned_b0,228);assert.equal(s.progress.b0.admitted,2);assert.equal(s.progress.b0.completed,2);assert.equal(s.progress.not_run,226);
 assert.equal(s.progress.valid,3);assert.deepEqual(s.run.baseline_candidates_by_suite,run.baseline_candidates_by_suite);
 assert.ok(s.suite_metrics.some(r=>r.candidate_id==='B0-local-v1'&&r.suite==='HM3D ObjectNav'&&r.valid===1));
});
test('delta uses mapped control; incompatible conditions still suppress delta',()=>{
 const events=[...trial('B0-objectnav-v2','HM3D ObjectNav',false),...trial('P4','HM3D ObjectNav',true)];let s=project(run,events);
 const metric=s=>s.suite_metrics.find(r=>r.candidate_id==='P4'&&r.suite==='HM3D ObjectNav'&&r.split==='dev'&&r.model===run.models[0]);
 assert.equal(metric(s).baseline_candidate_id,'B0-objectnav-v2');assert.equal(metric(s).baseline_delta_pp,100);
 for(const e of events.filter(e=>e.candidate_id==='P4'))e.payload.benchmark_condition={...condition,condition_id:'different'};
 assert.equal(metric(project(run,events)).baseline_delta_pp,null);
});
test('mapping fallback, pending mapped controls and hiddenholdout preserve behavior',()=>{
 assert.equal(baselineCandidateForSuite(run,'hm3d_objectnav'),'B0-objectnav-v2');assert.equal(baselineCandidateForSuite(run,'RxR-CE'),'B0-local-v1');
 assert.equal(baselineCandidateForSuite({...run,baseline_candidates_by_suite:{'HM3D ObjectNav':null}},'HM3D ObjectNav'),'B0-local-v1');
 const s=project(run,trial('B0-objectnav-v2','HM3D ObjectNav',true,{split:'holdout'}));assert.equal(s.progress.b0.completed,0);assert.equal(s.progress.valid,0);assert.equal(s.suite_metrics.some(r=>r.split==='holdout'),false);
 assert.ok(project(run,[]).suite_metrics.some(r=>r.candidate_id==='B0-objectnav-v2'&&r.valid===0));
});
