import test from 'node:test';
import assert from 'node:assert/strict';
import {recoverFinalizedTimeout, verifyModelBinding} from './timeout-finalization.mjs';
import {createTrialProxy} from './trial-proxy.mjs';
import {dispatchNativeTrial, sha256} from './native-trial.mjs';

function timedOut() {
  return {status: 'infra_failure', failure_phase: 'body_status_poll', error: 'HABITAT_INCOMPLETE_RESPONSE',
    unit_id: 'one', suite: 'test', admitted: true, released: true, model_binding_verified: true,
    prompt_wire_verified: true, inputs_unchanged: true,
    body_receipt: {event: 'final', unit_id: 'one', suite: 'test', status: 'timeout', admitted: true, released: true},
    wire: [{http_status: 200, error: 'AbortError', cancellation_reason: 'trial_cleanup',
      cancelled_at: '2026-09-29T00:00:00Z'}]};
}

test('released backend timeout survives its status socket closing before poll', () => {
  const receipt = timedOut();
  assert.equal(recoverFinalizedTimeout(receipt), true);
  assert.equal(receipt.status, 'timeout');
  assert.equal(receipt.error, 'HABITAT_INCOMPLETE_RESPONSE');
  assert.equal(receipt.finalization_recovery.prior_status, 'infra_failure');
  assert.equal(receipt.body_receipt.status, 'timeout');
});

test('a provider timeout, other episode, or explicit outer stop cannot become a scored timeout', () => {
  const provider = timedOut(); provider.wire[0].cancellation_reason = 'upstream_timeout';
  const other = timedOut(); other.body_receipt.unit_id = 'another';
  const interrupted = timedOut();
  for (const receipt of [provider, other]) {
    assert.equal(recoverFinalizedTimeout(receipt), false);
    assert.equal(receipt.status, 'infra_failure');
  }
  assert.equal(recoverFinalizedTimeout(interrupted, {hardAborted: true}), false);
  assert.equal(interrupted.status, 'infra_failure');
});

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('local proxy did not settle')), 3000);
    })]);
  } finally { clearTimeout(timer); }
}

async function openPendingProxy() {
  let onStarted, onFinished;
  const started = new Promise(resolve => { onStarted = resolve; });
  const finished = new Promise(resolve => { onFinished = resolve; });
  let calls = 0;
  const proxy = await createTrialProxy({model: 'qwen3.8-flash', credential: 'test-local',
    upstreamKey: 'fake-only', instructions: 'public',
    onReceipt: row => { if (row.error) onFinished(row); },
    fetchImpl: async (_url, {signal}) => {
      calls++;
      onStarted();
      return await new Promise((_, reject) => {
        const abort = () => reject(new DOMException('aborted in fixture', 'AbortError'));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, {once: true});
      });
    }});
  const request = {method: 'POST', headers: {authorization: 'Bearer test-local'},
    body: JSON.stringify({model: 'qwen3.8-flash', temperature: 0, enable_thinking: false,
      max_tokens: 8192, messages: [{role: 'user', content: 'public'}]})};
  const client = new AbortController();
  // Observe the rejection immediately, including when cleanup precedes a reply.
  const response = fetch(proxy.baseURL + '/chat/completions', {...request, signal: client.signal})
    .then(value => value.text(), error => error.name);
  await bounded(started);
  return {proxy, client, response, finished, request, calls: () => calls};
}

test('worker cleanup before DSH disconnect produces a real cleanup wire and permits timeout finalization', async () => {
  const pending = await openPendingProxy();
  try {
    pending.proxy.beginCleanup();
    pending.client.abort();
    const wire = await bounded(pending.finished);
    await bounded(pending.response);
    assert.equal(wire.error, 'AbortError');
    assert.equal(wire.cancellation_reason, 'trial_cleanup');
    assert.ok(Number.isFinite(Date.parse(wire.cleanup_started_at)));
    assert.ok(Number.isFinite(Date.parse(wire.cancelled_at)));
    assert.equal(wire.usage, null);
    const receipt = timedOut(); receipt.wire = pending.proxy.wire;
    const metrics = {success: false, steps: 11}; receipt.body_receipt.metrics = metrics;
    assert.equal(recoverFinalizedTimeout(receipt), true);
    assert.equal(receipt.status, 'timeout');
    assert.equal(receipt.body_receipt.metrics, metrics);
    assert.equal(receipt.body_receipt.metrics.success, false);
    const refused = await fetch(pending.proxy.baseURL + '/chat/completions', pending.request);
    assert.equal(refused.status, 503); await refused.text();
    assert.equal(pending.calls(), 1);
    assert.equal(pending.proxy.wire.length, 1);
  } finally { pending.client.abort(); await pending.proxy.close(); }
});

test('a real accidental disconnect stays accidental when later cleanup begins', async () => {
  const pending = await openPendingProxy();
  try {
    pending.client.abort();
    const wire = await bounded(pending.finished);
    await bounded(pending.response);
    assert.equal(wire.cancellation_reason, 'client_disconnected');
    pending.proxy.beginCleanup();
    assert.equal(wire.cancellation_reason, 'client_disconnected');
    const receipt = timedOut(); receipt.wire = pending.proxy.wire;
    assert.equal(recoverFinalizedTimeout(receipt), false);
    assert.equal(receipt.status, 'infra_failure');
  } finally { pending.client.abort(); await pending.proxy.close(); }
});

test('explicit outer-stop abort cannot be relabelled by the later generic close', async () => {
  const pending = await openPendingProxy();
  try {
    pending.proxy.beginCleanup('outer_stop');
    const wire = await bounded(pending.finished);
    await bounded(pending.response);
    await pending.proxy.close();
    assert.equal(wire.cancellation_reason, 'outer_stop');
    const receipt = timedOut(); receipt.wire = pending.proxy.wire;
    assert.equal(recoverFinalizedTimeout(receipt, {hardAborted: true}), false);
    assert.equal(receipt.status, 'infra_failure');
  } finally { pending.client.abort(); await pending.proxy.close(); }
});

test('actual dispatch cleanup after STOP preserves a 200 response cancelled before any output', async () => {
  const model = 'deepseek-flash', instructions = 'Fixture public instructions';
  let started, finished, calls = 0, cancellation;
  const pendingStarted = new Promise(resolve => {started = resolve;});
  const pendingFinished = new Promise(resolve => {finished = resolve;});
  const proxy = await createTrialProxy({model, credential:'fixture', upstreamKey:'fake-only', instructions,
    onReceipt: row => {if (row.error) finished(row);},
    fetchImpl: async (_url, {signal}) => {
      if (++calls === 1)return new Response('data: '+JSON.stringify({model,id:'verified-first-response'})+'\n\n',
        {headers:{'content-type':'text/event-stream'}});
      const stream = new ReadableStream({start(controller) {
        signal.addEventListener('abort', () => controller.error(new DOMException('Fixture cleanup', 'AbortError')), {once:true});
      }});
      started();return new Response(stream, {headers:{'content-type':'text/event-stream'}});
    }});
  const request = {method:'POST', headers:{authorization:'Bearer fixture'}, body:JSON.stringify({model,
    temperature:0, enable_thinking:false, max_tokens:8192, stream:true, messages:[{role:'user',content:instructions}]})};
  const clientAbort = new AbortController();
  try {
    // A real model-bound response precedes the final STOP tool call.
    await (await fetch(proxy.baseURL+'/chat/completions', request)).text();
    const pending = fetch(proxy.baseURL+'/chat/completions', {...request,signal:clientAbort.signal})
      .then(r => r.text(), e => e.name);
    await bounded(pendingStarted);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(proxy.wire[1].http_status, 200);
    assert.equal(proxy.wire[1].response_bytes, 0);
    const result = await dispatchNativeTrial({trial:{suite:'r2r_ce',wall_seconds:300,subgoal_count:1,prompt_sha256:sha256(instructions)},
      instructions, sessionId:'fixture-session', initialGoal:{kind:'instruction',text:'Fixture goal'},
      admin:{request:async () => ({})}, body:{request:async () => ({terminal:'stopped'})},
      client:{prompt:async () => ({requestId:'fixture'}), snapshot:async () => ({records:[]}), cancel:async () => {clientAbort.abort();}},
      onBeforeCancel: async entry => {cancellation=entry;proxy.beginCleanup(entry.reason);}});
    const wire = await bounded(pendingFinished);await bounded(pending);
    const receipt = {model, status:result.status, unit_id:'one', suite:'r2r_ce', admitted:true, released:true,
      body_receipt:{unit_id:'one',suite:'r2r_ce',admitted:true,released:true,status:'stopped',metrics:{success:0}},
      native_cancellation:cancellation, wire:proxy.wire};
    const verified = verifyModelBinding(receipt);
    assert.equal(verified.verified,true);
    assert.equal(verified.observed_response_count,1);
    assert.deepEqual(verified.controlled_unobserved_request_indices,[1]);
    assert.equal(wire.response_model,undefined);assert.equal(wire.response_bytes,0);
    assert.equal(wire.usage,null);assert.equal(wire.error,'AbortError');
    assert.equal(wire.cancellation_reason,'trial_cleanup');
    assert.equal(receipt.body_receipt.metrics.success,0);

    // Change one causal fact at a time: none may inherit the exception.
    for (const mutate of [
      r => {r.wire[1].response_model='another-model';},
      r => {r.wire[1].response_bytes=1;},
      r => {delete r.wire[1].response_bytes;},
      r => {r.wire[1].cancellation_reason='client_disconnected';},
      r => {r.wire[1].cleanup_started_at='2000-01-01T00:00:00Z';},
      r => {r.native_cancellation.terminal=null;},
      r => {r.native_cancellation.reason='outer_stop';},
      r => {r.body_receipt.status='input_acquisition_unrecoverable';},
      r => {r.body_receipt.unit_id='another-episode';},
      r => {r.wire=r.wire.slice(1);},
    ]) {
      const other=structuredClone(receipt);mutate(other);
      assert.equal(verifyModelBinding(other).verified,false);
    }
    assert.equal(verifyModelBinding(receipt,{hardAborted:true}).verified,false);
  } finally {clientAbort.abort();await proxy.close();}
});
