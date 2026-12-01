import test from 'node:test';
import assert from 'node:assert/strict';
import {publicMediaFacts} from '../src/v2-media-facts.mjs';
import {legacyMedia} from '../src/v2-legacy-aux.mjs';
const fixture=()=>({media:{attempt_id:'a',episode_id:'e2'},task:{id:'t',kind:'evaluate',model:'configured'},spec:{split:'dev',units:[{episode_id:'e1',instruction:'First instruction',private_goal:'SECRET'},{episode_id:'e2',instruction:'Walk to the open door.',private_goal:'SECRET'}]},attempt:{id:'a',result:{episodes:[{binding:{episode_id:'e2',model:'actual'},outcome:'completed'}]}},evaluations:[{task_id:'other',attempt_id:'wrong',episode_id:'e2',success:1,valid:1},{task_id:'t',attempt_id:'a',episode_id:'e2',success:0,valid:1,metrics:'{"spl":0,"steps_taken":12}'}]});
test('media joins exact task, attempt and episode to original instruction and measured result',()=>{
 const out=publicMediaFacts(fixture());assert.equal(out.task_instruction,'Walk to the open door.');assert.equal(out.model,'actual');assert.equal(out.task_success,false);assert.equal(out.metrics.steps_taken,12);assert.equal(out.scored,true);assert(!JSON.stringify(out).includes('SECRET'));assert.equal(out.task_instruction_source.episode_id,'e2');
});
test('ambiguous or mismatched episodes never borrow another unit instruction',()=>{
 const data=fixture();data.media.episode_id='other';assert.equal(publicMediaFacts(data).task_instruction,null);delete data.media.episode_id;assert.equal(publicMediaFacts(data).task_instruction,null);
 data.spec.units=[{episode_id:'e1',instruction:'Only unit'}];assert.equal(publicMediaFacts(data).task_instruction,'Only unit');
 data.task.kind='proposal';assert.equal(publicMediaFacts(data).task_instruction,null);
});
test('smoke review pass remains distinct from navigation scoring',()=>{
 const data=fixture();data.task.kind='smoke';data.spec.split='smoke';data.attempt.result.smoke_review={verdict:'pass',summary:'Observed turn and release.'};
 const out=publicMediaFacts(data);assert.equal(out.smoke_verdict,'pass');assert.equal(out.task_success,null);assert.equal(out.scored,false);assert.equal(out.smoke_summary,'Observed turn and release.');
});
test('all media paths hide sealed task scope including omitted manifest split',()=>{
 const data=fixture();data.spec.split='holdout';assert.equal(publicMediaFacts(data),null);assert.equal(publicMediaFacts({...data,holdoutRevealed:true}).task_instruction,'Walk to the open door.');
 data.spec.split='dev';data.media.split='holdout';assert.equal(publicMediaFacts(data),null);
});
test('media coverage reports original-task gaps and observation images without inventing continuous video',()=>{
 const result=legacyMedia({dashboard:{media:[{id:'a',type:'video',recording_kind:'observation_frame_timelapse',task_instruction:'Turn left.',source_images:[{id:'i1'},{id:'i2'}],smoke_verdict:'pass',split:'smoke'},{id:'b',type:'image'}]}});
 assert.equal(result.media_status.task_instruction_count,1);assert.equal(result.media_status.image_count,3);assert.equal(result.media_status.continuous_recording_count,0);assert.equal(result.media_status.observation_replay_count,1);assert(result.media_status.gaps.some(g=>g.scope==='task_binding'));assert.equal(result.demos[0].scored,false);
});
