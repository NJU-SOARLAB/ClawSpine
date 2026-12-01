import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {readIntegrityMonitor} from '../src/integrity-monitor-view.mjs';

const now=Date.parse('2026-09-26T10:00:00Z');
const projection={schema:'integrity-monitor.v1',enabled:true,status:'SCHEDULED',interval_seconds:1800,profile:'krill',last_task_id:'task-1',last_task_state:'completed',last_check_at:'2026-09-26T09:50:00Z',next_due_at:'2026-09-26T10:20:00Z',last_activity_at:'2026-09-26T09:58:00Z',checked_at:'2026-09-26T09:59:55Z',error:null};
function fixture(t,value) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'integrity-monitor-view-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'reports/integrity-monitor.json');
  if (value !== undefined) {fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,JSON.stringify(value));}
  return {root,file};
}
test('reads public monitor projection without writes, sqlite or copied command/secret fields',t=>{
  const {root,file}=fixture(t,{...projection,argv:['private-command','private-secret'],private_detail:'private-secret'});
  const before=fs.readFileSync(file);
  const view=readIntegrityMonitor(root,{now});
  assert.equal(view.enabled,true);assert.equal(view.status,'SCHEDULED');assert.equal(view.algorithm,'quick');
  assert.equal(view.age_seconds,5);assert.equal(view.last_task_state,'completed');
  assert.equal(view.next_due_at,'2026-09-26T10:20:00.000Z');
  assert.deepEqual(fs.readFileSync(file),before);assert.equal(fs.existsSync(path.join(root,'state.sqlite')),false);
  assert.equal(JSON.stringify(view).includes('private-'),false);
});
test('missing and malformed projection remain unavailable and never create run state',t=>{
  const {root,file}=fixture(t);
  assert.equal(readIntegrityMonitor(root,{now}).error,'INTEGRITY_MONITOR_NOT_PUBLISHED');
  assert.deepEqual(fs.readdirSync(root),[]);
  fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,'not json');
  assert.equal(readIntegrityMonitor(root,{now}).error,'INTEGRITY_MONITOR_UNREADABLE');
  fs.writeFileSync(file,'null');
  assert.equal(readIntegrityMonitor(root,{now}).status,'UNAVAILABLE');
});
test('stale controller observations cannot appear as an active periodic schedule',t=>{
  const {root,file}=fixture(t,{...projection,checked_at:'2026-09-26T09:55:00Z'});
  assert.equal(readIntegrityMonitor(root,{now}).status,'STALE');
  fs.writeFileSync(file,JSON.stringify({...projection,checked_at:null}));
  assert.equal(readIntegrityMonitor(root,{now}).status,'STALE');
  fs.writeFileSync(file,JSON.stringify({...projection,enabled:false,status:'RUNNING',checked_at:null}));
  assert.equal(readIntegrityMonitor(root,{now}).status,'DISABLED');
});
test('projection keeps diagnostic codes and task failure without exposing raw errors',t=>{
  const {root}=fixture(t,{...projection,status:'ERROR',last_task_state:'failed',error:{code:'CONTROLLER_COMMAND_FAILED',message:'private-secret'},last_check_at:'invalid'});
  const view=readIntegrityMonitor(root,{now});
  assert.equal(view.error,'CONTROLLER_COMMAND_FAILED');assert.equal(view.last_task_state,'failed');assert.equal(view.last_check_at,null);
  assert.equal(JSON.stringify(view).includes('private-secret'),false);
});
