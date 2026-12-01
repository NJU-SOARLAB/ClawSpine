import test from 'node:test';
import assert from 'node:assert/strict';
import {controllerWaitState} from '../src/controller-wait.mjs';
import {controllerConversation} from '../src/controller-actions.mjs';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';

function idleFixture(){
 const config={search:{scopes:{r:{model:'q',selection:{baseline_id:'base'}}}}};
 const snapshot={run:{status:'ready'},native_controller:{status:'waiting',wait:{task_ids:[],reason:'准备等待后续安排。'}},candidates:[{id:'base'},{id:'child',parent_id:'base',status:'active'}],tasks:[],smoke_checks:[{scope:'r',model:'q',candidate_id:'base',state:'passed',verdict:'pass'}],results:[{candidate_id:'base',split:'dev',planned:1,valid:1},{candidate_id:'base',split:'selection',planned:1,valid:1}]};
 return {config,snapshot};
}
test('owner empty wait with no work does not fabricate an active hypothesis or report',()=>{
 const {snapshot,config}=idleFixture(),p=v2ExecutionProgress(snapshot,config);
 assert.equal(p.stage_id,'waiting');assert.equal(p.stage_label,'需要继续规划');
 assert.deepEqual(p.workflow.current_node_ids,[]);assert.deepEqual(p.workflow.pending_node_ids,[]);
 assert.equal(p.workflow.state,'needs_planning');assert.equal(p.workflow.nodes.find(n=>n.id==='hypothesis').state,'planned');
 assert.equal(p.workflow.nodes.find(n=>n.id==='initial-smoke').state,'completed');
 assert.equal(p.workflow.nodes.find(n=>n.id==='baseline').state,'completed');
 const api=controllerConversation(snapshot,'csrf',true);assert.equal(api.status,'needs_planning');assert.equal(api.wait_status.kind,'needs_planning');
});
test('external dependency and timer have concrete wait labels without making a stage current',()=>{
 const {snapshot,config}=idleFixture();
 snapshot.native_controller.wait.external_dependency={kind:'external',scope:'数据同步',needed_action:'等待场景文件到齐'};
 let p=v2ExecutionProgress(snapshot,config);assert.equal(p.stage_label,'等待外部条件');assert.equal(p.workflow.wait_status.summary,'数据同步：等待场景文件到齐');assert.deepEqual(p.workflow.current_node_ids,[]);
 snapshot.native_controller.wait={wake_at:1800000000,reason:'定时读取同步回执'};
 p=v2ExecutionProgress(snapshot,config);assert.equal(p.stage_label,'等待定时唤醒');assert.equal(p.workflow.wait_status.wake_at,'2027-01-15T08:00:00.000Z');
});
test('owner waits for live task while actual worker activity remains current',()=>{
 const {snapshot,config}=idleFixture();snapshot.tasks=[{id:'dev',kind:'evaluate',candidate_id:'child',scope:'r',state:'running'}];snapshot.task_specs=[{id:'dev',split:'dev'}];
 snapshot.native_controller.wait.task_ids=['dev'];
 let p=v2ExecutionProgress(snapshot,config);assert.deepEqual(p.workflow.current_node_ids,['dev']);assert.equal(p.workflow.state,'active');assert.equal(p.workflow.wait_status.kind,'tasks');
 snapshot.tasks[0].state='ready';p=v2ExecutionProgress(snapshot,config);
 assert.deepEqual(p.workflow.current_node_ids,[]);assert.deepEqual(p.workflow.pending_node_ids,['dev']);assert.equal(p.workflow.state,'waiting');assert.equal(p.workflow.nodes.find(n=>n.id==='dev').state,'waiting');
 snapshot.tasks[0].state='done';assert.equal(controllerWaitState(snapshot.native_controller,snapshot.tasks).kind,'needs_planning');
});
test('liveness needs-attention and provider blocks remain visible even with a stale active-turn id',()=>{
 const {snapshot,config}=idleFixture();snapshot.native_controller={status:'blocked',active_turn_task_id:'old-turn',liveness:{status:'needs_attention',code:'NATIVE_WAIT_NEEDS_ATTENTION',message:'未绑定后续工作。'}};
 const api=controllerConversation(snapshot,'csrf',true);assert.equal(api.status,'needs_attention');assert.equal(api.wait_status.detail,'未绑定后续工作。');
 let p=v2ExecutionProgress(snapshot,config);assert.equal(p.stage_label,'需要处理');assert.deepEqual(p.workflow.current_node_ids,[]);
 snapshot.native_controller={status:'blocked',active_turn_task_id:'old-turn',last_error:{code:'PROVIDER_BLOCK'}};
 assert.equal(controllerConversation(snapshot,'csrf',true).status,'blocked');
 snapshot.native_controller={status:'waiting',liveness:{status:'recovery_pending',message:'正在重建下一步计划'}};
 p=v2ExecutionProgress(snapshot,config);assert.equal(p.workflow.wait_status.kind,'needs_planning');assert.equal(controllerConversation(snapshot,'csrf',true).status,'needs_planning');
});
test('absent owner and completed campaign do not infer autonomous activity',()=>{
 const {snapshot,config}=idleFixture();delete snapshot.native_controller;
 let p=v2ExecutionProgress(snapshot,config);assert.equal(p.stage_label,'等待任务');assert.deepEqual(p.workflow.current_node_ids,[]);
 snapshot.run.status='finished';p=v2ExecutionProgress(snapshot,config);assert.equal(p.stage_id,'final-report');assert.equal(p.workflow.state,'ended');assert.deepEqual(p.workflow.current_node_ids,[]);
});
