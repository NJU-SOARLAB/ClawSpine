import test from 'node:test';
import assert from 'node:assert/strict';
import {project} from '../src/projection.mjs';
const run={run_id:'t',models:['deepseek-v4.1-flash']};
const event=(id,media,at,extra={})=>({run_id:run.run_id,event_id:id,type:'demo',occurred_at:at,model:run.models[0],candidate_id:'P3',attempt_id:'trial',suite:'R2R-CE',split:'dev',payload:{media_id:media,recording_kind:'observation_frame_timelapse',task_success:true,scored:false,...extra}});
test('append-only correction replaces same-trial media and retains provenance',()=>{
 const old=event('old','old-asset','2026-09-18T00:00:00Z');const correction=event('correction','new-asset','2026-09-18T01:00:00Z',{supersedes_media_id:'old-asset'});
 const s=project(run,[correction,old]);assert.equal(s.demos.length,1);assert.equal(s.demos[0].media_id,'new-asset');assert.equal(s.demos[0].supersedes_media_id,'old-asset');assert.equal(s.demos[0].trial_id,'trial');assert.equal(s.demos[0].scored,false);assert.equal(s.progress.valid,0);
});
test('correction cannot supersede another trial or expose hiddenholdout',()=>{
 const old=event('old','old-asset','2026-09-18T00:00:00Z');const wrong={...event('wrong','new-asset','2026-09-18T01:00:00Z',{supersedes_media_id:'old-asset'}),attempt_id:'other'};const hidden={...event('hidden','secret-asset','2026-09-18T02:00:00Z',{supersedes_media_id:'old-asset'}),split:'holdout'};
 const s=project(run,[old,wrong,hidden]);assert.deepEqual(s.demos.map(x=>x.media_id),['old-asset']);assert.equal(JSON.stringify(s).includes('secret-asset'),false);
});
