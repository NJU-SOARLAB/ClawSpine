import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {HabitatClient,HabitatTools} from './plugin.mjs';
import {ToolBudget,PHASE_PREFIX} from './io-deadline.mjs';
import {createPhaseCapture} from './io-phase-capture.mjs';
const observation = () => ({unit_id:'u',elapsed_seconds:1,observation_sequence:1,
  frames:{rgb:{media_type:'image/png',data_base64:'eA=='}}});
const config = extra => ({unitId:'u',actions:['MOVE_FORWARD','STOP'],timeoutMs:100,onIoPhase:()=>{},...extra});
const context = () => ({attachments:{saveImage:async()=>({id:'fixture'})}});
async function unix(t,handler) {
  const dir=await mkdtemp(join(tmpdir(),'nav-deadline-')),path=join(dir,'socket');
  const sockets=new Set();
  const server=net.createServer(socket=>{sockets.add(socket);socket.on('error',()=>{});socket.on('close',()=>sockets.delete(socket));socket.on('data',b=>handler(socket,JSON.parse(b.toString())));});
  await new Promise(r=>server.listen(path,r));
  t.after(async()=>{for(const s of sockets)s.destroy();await new Promise(r=>server.close(r));await rm(dir,{recursive:true});});
  return path;
}

test('memory RPC honors caller timeout below its 180-second configured default, once',async t=>{
  let count=0;const path=await unix(t,()=>count++);
  const client=new HabitatClient({socketPath:path,timeoutMs:180000});
  const start=performance.now();
  await assert.rejects(client.request('ingest',{}, {timeoutMs:25}),/RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED/);
  assert.equal(count,1);assert.ok(performance.now()-start<500);
});
test('expired absolute deadline and invalid timeout reject before any connection',async t=>{
  let count=0;const path=await unix(t,()=>count++);const c=new HabitatClient({socketPath:path});
  assert.throws(()=>c.request('act',{}, {deadlineAt:performance.now()-1}),/BEFORE_DISPATCH/);
  for(const timeoutMs of [0,-1,NaN,Infinity])assert.throws(()=>c.request('act',{}, {timeoutMs}),/INVALID_TIMEOUT/);
  await delay(10);assert.equal(count,0);
});
test('absolute deadline dominates a longer caller timeout',async t=>{
  let count=0;const path=await unix(t,()=>count++);const c=new HabitatClient({socketPath:path,timeoutMs:1000});
  await assert.rejects(c.request('status',{}, {timeoutMs:900,deadlineAt:performance.now()+25}),/RPC_TIMEOUT/);
  assert.equal(count,1);
});
test('queue deadline rejects promptly and never dispatches the expired motion',async()=>{
  let release;const calls=[];const tools=new HabitatTools(context(),config({timeoutMs:200}),{request:async method=>{
    calls.push(method);if(method==='observe')await new Promise(r=>release=r);return {unit_id:'u'};
  }});
  const first=tools.serialized('observe',{});await delay(5);
  const expired=tools.serialized('act',{action:'MOVE_FORWARD',invocation_id:'x'},{timeoutMs:30});
  await assert.rejects(expired,/TOOL_DEADLINE_BEFORE_OR_WITHOUT_ACTION/);
  assert.deepEqual(calls,['observe']);release();await first;
  await tools.serialized('status',{});assert.deepEqual(calls,['observe','status']);
});
test('external abort while queued never dispatches and preserves predecessor ordering',async()=>{
  let release;const calls=[];const tools=new HabitatTools(context(),config({timeoutMs:300}),{request:async method=>{
    calls.push(method);if(method==='observe')await new Promise(r=>release=r);return {unit_id:'u'};
  }});
  const first=tools.serialized('observe',{});await delay(2);const c=new AbortController();
  const second=tools.serialized('act',{}, {signal:c.signal});c.abort();
  await assert.rejects(second,/CANCELLED/);
  const third=tools.serialized('status',{});await delay(5);assert.deepEqual(calls,['observe']);
  release();await Promise.all([first,third]);assert.deepEqual(calls,['observe','status']);
});
test('uncancellable late attachment does not start memory or report late success',async()=>{
  let complete,memoryCalls=0;const events=[];const ctx=context();
  ctx.attachments.saveImage=()=>new Promise(r=>complete=r);
  ctx.clawspineNavigationMemory={ingestHabitatObservation:async()=>memoryCalls++};
  const tools=new HabitatTools(ctx,config({timeoutMs:40,enableMemoryIngest:true,onIoPhase:e=>events.push(e)}),{request:async()=>observation()});
  await assert.rejects(tools.result('act',{}),/TOOL_DEADLINE_ACTION_MAY_HAVE_EXECUTED/);
  complete({id:'late'});await delay(10);assert.equal(memoryCalls,0);
  assert.equal(events.at(-1).phase,'attachment_rgb');assert.equal(events.at(-1).status,'cancelled_or_deadline');
});
test('body and attachment elapsed time reduce memory budget instead of resetting it',async()=>{
  let options;const ctx=context();ctx.attachments.saveImage=async()=>{await delay(25);return{id:'fixture'};};
  ctx.clawspineNavigationMemory={ingestHabitatObservation:async(_r,o)=>{options=o;return{admitted:true};}};
  const tools=new HabitatTools(ctx,config({timeoutMs:200,enableMemoryIngest:true}),{request:async()=>{await delay(25);return observation();}});
  const r=await tools.result('observe',{});assert.equal(r.canonical.memory_ingest.admitted,true);
  assert.ok(options.timeoutMs<140 && options.timeoutMs>0);assert.ok(options.deadlineAt>performance.now());
});
test('hung memory aborts shared signal and retains executed-action uncertainty',async()=>{
  let signal;const ctx=context();ctx.clawspineNavigationMemory={ingestHabitatObservation:(_r,o)=>{signal=o.signal;return new Promise(()=>{});}};
  const tools=new HabitatTools(ctx,config({timeoutMs:40,enableMemoryIngest:true}),{request:async()=>observation()});
  await assert.rejects(tools.result('act',{}),/TOOL_DEADLINE_ACTION_MAY_HAVE_EXECUTED/);assert.equal(signal.aborted,true);
});
test('wall time exhaustion prevents memory dispatch and is not converted to positive time',async()=>{
  let count=0;const ctx=context();ctx.clawspineNavigationMemory={ingestHabitatObservation:async()=>count++};
  const tools=new HabitatTools(ctx,config({enableMemoryIngest:true,wallSeconds:1}),{request:async()=>observation()});
  await assert.rejects(tools.result('observe',{}),/MEMORY_WALL_DEADLINE/);assert.equal(count,0);
});
test('native tool cap remains configured; caller cancellation reaches memory',async()=>{
  let enter;const entered=new Promise(r=>enter=r);const c=new AbortController();let signal;
  const ctx=context();ctx.clawspineNavigationMemory={ingestHabitatObservation:(_r,o)=>{signal=o.signal;enter();return new Promise(()=>{});}};
  const tools=new HabitatTools(ctx,config({timeoutMs:30000,enableMemoryIngest:true}),{request:async()=>observation()});
  assert.ok(tools.definitions().every(t=>t.timeoutMs===30000));
  const run=tools.result('act',{}, {signal:c.signal});await entered;c.abort();
  await assert.rejects(run,/CANCELLED_ACTION_MAY_HAVE_EXECUTED/);assert.equal(signal.aborted,true);
});
test('phase telemetry contains no args, bytes, raw errors or evaluator values',async()=>{
  const events=[];const b=new ToolBudget('act',{},100,e=>events.push(e));
  await assert.rejects(b.phase('body_rpc',()=>{throw Error('SECRET_ERROR');}),/SECRET_ERROR/);b.close();
  assert.equal(JSON.stringify(events).includes('SECRET'),false);
  assert.deepEqual(Object.keys(events[0]).sort(),['version','call_id','invocation_sha256','method','phase','status','at_ms','duration_ms','remaining_ms','action_dispatched'].sort());
});
test('phase capture spans chunks, strips untrusted keys and records truncation/caps',()=>{
  const event={version:1,call_id:'12345678-1234-1234-1234-123456789abc',invocation_sha256:null,method:'act',phase:'body_rpc',status:'ok',at_ms:1,duration_ms:2,remaining_ms:3,action_dispatched:true,secret:'SECRET'};
  const c=createPhaseCapture(1);const line=PHASE_PREFIX+JSON.stringify(event)+'\n';
  c.push(line.slice(0,20));c.push(line.slice(20));c.push(line);c.push(PHASE_PREFIX+'invalid\n');c.push(PHASE_PREFIX+'partial');
  const r=c.finish();assert.equal(r.events.length,1);assert.equal(r.dropped,1);assert.equal(r.malformed,1);assert.equal(r.incomplete_tail,true);
  assert.equal(JSON.stringify(r).includes('SECRET'),false);assert.equal(r.health_verdict,'UNKNOWN');
});
