import test from 'node:test';import assert from 'node:assert/strict';
import {legacyMonitoring} from '../src/v2-monitoring.mjs';
test('experiment work remains primary instead of a later user conversation',()=>{
 const snapshot={tasks:[{id:'proposal',kind:'proposal',state:'done'},{id:'chat',kind:'conversation',state:'running'}],conversation:{service_connected:true}};
 const index={sessions:[{task_id:'chat',session_id:'chat-sid',status:'running'},{task_id:'proposal',session_id:'proposal-sid',status:'completed'}]};
 const m=legacyMonitoring(snapshot,index,'selection');
 assert.equal(m.primary_review.session_id,'proposal-sid');assert.equal(m.conversation_review.session_id,'chat-sid');
 assert.equal(m.stage_matches_run,null);assert.equal(m.status,'controller-connected');
 snapshot.tasks[0].state='running';index.sessions[1].status='running';
 const active=legacyMonitoring(snapshot,index,'evolution');assert.equal(active.status,'outer-codex-working');assert.equal(active.stage_matches_run,true);
});
test('starting engineering task is visible even before real session ID arrives',()=>{
 const m=legacyMonitoring({tasks:[{id:'new',kind:'proposal',state:'running',candidate_id:'seed'}]},{sessions:[]},'evolution');
 assert.equal(m.status,'outer-codex-working');assert.equal(m.primary_review,null);
 assert.equal(m.active_work_items[0].id,'new');assert.equal(m.automatic_monitoring,false);
});
test('automatic monitoring requires a fresh deterministic observer receipt',()=>{
 const observer={enabled:true,kind:'deterministic',next_check_at:new Date(Date.now()+300000).toISOString()};
 const snapshot={tasks:[],dashboard:{observer}};
 const active=legacyMonitoring(snapshot,{sessions:[]},'evolution');
 assert.equal(active.automatic_monitoring,true);assert.equal(active.next_review_at,observer.next_check_at);
 observer.next_check_at=new Date(Date.now()-600000).toISOString();
 const stale=legacyMonitoring(snapshot,{sessions:[]},'evolution');
 assert.equal(stale.automatic_monitoring,false);assert.equal(stale.monitoring_stale,true);
 observer.enabled=false;assert.equal(legacyMonitoring(snapshot,{sessions:[]},'evolution').automatic_monitoring,false);
});
