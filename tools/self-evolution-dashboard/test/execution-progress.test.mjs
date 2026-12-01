import test from 'node:test';
import assert from 'node:assert/strict';
import {buildExecutionProgress,buildParallelTracks,plannedTimetable} from '../src/execution-progress.mjs';
const run={stage_id:'baseline',phase:'本地冻结基线：OVON 实测与 P3 跨套件验证',tracks:{navigation_development:'P3_mixed_unpromoted_RxR_selection_running',baseline_freeze:'OVON_frozen_prior96_baseline_trials_run',g1_integration:'in_progress'}};
const progress={b0:{planned:228,admitted:143,completed:138},not_run:85,holdout:{planned:456,admitted:0,completed:0}};
test('10.7 hours remains in the planned admission window while actual baseline is running',()=>{
  const actual=buildExecutionProgress(run,progress),planned=plannedTimetable(10.7);
  assert.equal(actual.stage_id,'baseline');assert.equal(actual.milestones.find(s=>s.state==='current').id,'baseline');
  assert.equal(planned.find(s=>s.planned_window_now).id,'preflight');assert.equal(actual.clock_advances_stage,false);
  assert.deepEqual(actual.baseline,{planned:228,admitted:143,completed:138,not_run:85});
  assert.equal(actual.milestones[0].state,'observed');assert.match(actual.milestones[0].detail,/不代表所有基础设施或 G1 已就绪/);
  assert.match(actual.milestones[1].detail,/基线尚未全部完成/);
  assert.deepEqual(actual.milestones.slice(2).map(s=>s.state),['planned','planned','planned','planned']);
});
test('planned clock passing holdout or deadline never advances actual baseline or completes any milestone',()=>{
  for(const elapsed of [0,10.7,25,50,71,73]){
    const actual=buildExecutionProgress({...run,elapsed_hours:elapsed},progress);
    assert.equal(actual.stage_id,'baseline');assert.equal(actual.milestones.filter(s=>s.state==='current').length,1);
    assert(!actual.milestones.some(s=>s.state==='completed'));assert.equal(actual.milestones.find(s=>s.id==='holdout').state,'planned');
  }
  assert.equal(plannedTimetable(50).find(s=>s.planned_window_now).id,'holdout');
  assert.equal(plannedTimetable(73).some(s=>s.planned_window_now),false);
});
test('explicit early stage transition is honored without silently completing partial baseline',()=>{
  const actual=buildExecutionProgress({...run,stage_id:'evolution'},progress);
  assert.equal(actual.milestones.find(s=>s.state==='current').id,'evolution');
  assert.equal(actual.milestones.find(s=>s.id==='baseline').state,'observed');
  assert.match(actual.milestones.find(s=>s.id==='baseline').detail,/138 \/ 228.*尚未全部完成/);
  assert.equal(actual.milestones.find(s=>s.id==='compression').state,'planned');
});
test('unknown stage, full counts, and development candidate work do not fabricate stage or promotion',()=>{
  const unknown=buildExecutionProgress({...run,stage_id:'unregistered',status:'completed'},{...progress,b0:{planned:228,admitted:228,completed:228},not_run:0});
  assert.equal(unknown.stage_id,null);assert(!unknown.milestones.some(s=>s.state==='current'||s.state==='completed'));
  assert.equal(unknown.milestones.find(s=>s.id==='evolution').state,'planned');
  const tracks=buildParallelTracks(run,18);
  assert.equal(tracks.find(t=>t.id==='development').status,run.tracks.navigation_development);
  assert.equal(tracks.find(t=>t.id==='g1').status,'in_progress');
  assert.equal(tracks.find(t=>t.id==='formal').status,run.tracks.baseline_freeze);
  assert.equal(buildParallelTracks({})[2].status,'unknown');
});
