import {pathToFileURL} from 'node:url';
import {requireRunRoot} from '../../src/run-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {project} from '../../src/projection.mjs';
const root=pathToFileURL(requireRunRoot()+'/');
const run=JSON.parse(fs.readFileSync(new URL('run.json',root)));
const events=name=>fs.readFileSync(new URL('results/events/'+name+'.jsonl',root),'utf8').trim().split('\n').map(JSON.parse);

test('module provenance enriches actual nodes without changing historical decisions, prompts or scoring',()=>{
  const history=[...events('prompt-development-lineage-v1'),...events('baseline-candidates')];
  const bindings=events('candidate-module-bindings-v1'),boundIds=new Set(bindings.map(e=>e.candidate_id));
  const before=project(run,history),after=project(run,[...history,...bindings]);
  // The live baseline family can grow. A provenance-only update must preserve
  // that family, rather than forcing it back to the four historical nodes.
  assert.deepEqual(after.candidates.map(c=>c.candidate_id).sort(),before.candidates.map(c=>c.candidate_id).sort());
  for(const candidate of after.candidates){
    const prior=before.candidates.find(c=>c.candidate_id===candidate.candidate_id);
    for(const key of ['decision','parent_candidate_id','prompt_hash','hypothesis','scored','formal_promotion'])assert.deepEqual(candidate[key],prior[key]);
    if(!boundIds.has(candidate.candidate_id)){assert.deepEqual(candidate.module_bindings,prior.module_bindings);continue;}
    assert.equal(candidate.module_bindings.length,candidate.candidate_id==='B0'?16:8);
    assert.ok(candidate.module_bindings.every(m=>/^[a-f0-9]{64}$/.test(m.sha256)));
  }
  assert.deepEqual(after.progress,before.progress);
  assert.deepEqual(after.usage,before.usage);
  const rootModules=after.candidates.find(c=>c.candidate_id==='B0').module_bindings;
  const nativeTrials=rootModules.filter(m=>m.module==='habitat/native-trial.mjs');
  assert.equal(new Set(nativeTrials.map(m=>m.sha256)).size,2);
  assert.equal(new Set(nativeTrials.map(m=>m.archive_path)).size,2);
});

test('admission observation timelapse is explicitly unscored with unknown task success and cannot affect denominators',()=>{
  const base=project(run,[]),after=project(run,events('admission-observation-media-v1'));
  assert.deepEqual(after.progress,base.progress);
  assert.deepEqual(after.usage,base.usage);
  assert.equal(after.demos.length,1);
  const demo=after.demos[0];
  assert.equal(demo.scored,false);
  assert.equal(demo.task_success,null);
  assert.equal(demo.candidate_id,null);
  assert.equal(demo.source_frame_count,3);
  assert.equal(demo.original_duration_seconds,null);
  assert.equal(demo.playback_speed,null);
  assert.equal(demo.recording_kind,'observation_frame_timelapse');
  assert.equal(demo.source_evidence.frame_sha256.length,3);
  assert.ok(demo.limitations.some(x=>x.includes('不是连续视频')));
});

test('the same media facts are removed in entirety when classified holdout until explicit reveal',()=>{
  const hidden=events('admission-observation-media-v1').map(e=>({...e,split:'holdout'}));
  const report=project({...run,holdout_revealed:false},hidden);
  assert.equal(report.demos.length,0);
  assert.ok(!JSON.stringify(report).includes('admission-observation-05b2'));
  assert.equal(project({...run,holdout_revealed:true},hidden).demos.length,1);
});
