import test from 'node:test';
import assert from 'node:assert/strict';
import {legacyCodexIndex,legacyCodexDetail,legacyMedia} from '../src/v2-legacy-aux.mjs';
import {reviewComparisons} from '../src/version-review-data.mjs';

test('original candidate detail uses actual complete controller pairs without an extra review gate',()=>{
  const candidate={candidate_id:'child'},row=(candidate_id,successes)=>({candidate_id,scope:'r/q',model:'q',suite:'R2R',split:'selection',planned:2,valid:2,successes});
  const snapshot={controller_schema:'self-evolution.v2',suite_metrics:[row('seed',0),row('child',1)],comparisons:[{candidate_id:'child',baseline_id:'seed',scope:'r/q',model:'q',complete:true,valid_pairs:2,planned_pairs:2}]};
  assert.equal(reviewComparisons(candidate,snapshot,{})[0].delta,50);
  snapshot.comparisons[0].complete=false;
  assert.equal(reviewComparisons(candidate,snapshot,{})[0].delta,null);
});
test('original video cards preserve honest observation replay provenance',()=>{
  const media=legacyMedia({tasks:[{id:'task',scope:'r/q',candidate_id:'child',model:'q',kind:'evaluate'}],dashboard:{media:[{id:'video',task_id:'task',type:'video',url:'/api/media/video',recording_kind:'observation_frame_timelapse',source_frame_count:3,duration_seconds:2,source_evidence:{receipt_path:'bound'},limitations:['not continuous']}]}});
  assert.equal(media.demos[0].recording_kind,'observation_frame_timelapse');
  assert.equal(media.demos[0].source_frame_count,3);assert.equal(media.demos[0].source_evidence.receipt_path,'bound');
  assert.equal(media.media_status.original_video_count,0);
});
test('original Codex index retains actual effort and active work-item identity',()=>{
  const raw={id:'sid',task_id:'task',provider:'krill',model:'gpt-6-astra',reasoning_effort:'high',status:'running',input_tokens:null,output_tokens:null};
  const index=legacyCodexIndex({dashboard:{sessions:[raw]}});assert.equal(index.sessions[0].reasoning_effort,'high');assert.equal(index.sessions[0].usage.total_tokens,null);
  const detail=legacyCodexDetail({metadata:raw,items:[{role:'assistant',type:'message',text:'Actual reply'}]});assert.equal(detail.messages[0].text,'Actual reply');assert.equal(detail.session_id,'sid');
});
test('Codex compatibility view retains the shared normalized tool and image schema',()=>{
 const value=legacyCodexDetail({metadata:{id:'s'},items:[{id:'tool-record',role:'tool',type:'function_call_output',text:'done',tool_name:'inspect_frame',call_id:'c',output:{status:'ok'},status:'completed',tool_phase:'result',attachments:[{type:'image',id:'i',url:'/api/media/i',name:'frame',status:'available'}]}]});
 assert.equal(value.messages[0].id,'tool-record');assert.equal(value.messages[0].record_type,'function_call_output');assert.equal(value.messages[0].type,'tool');assert.equal(value.messages[0].tool_name,'inspect_frame');assert.equal(value.messages[0].call_id,'c');assert.equal(value.messages[0].status,'completed');assert.equal(value.messages[0].attachments[0].url,'/api/media/i');
});
