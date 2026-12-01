import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createArenaDshClient } from './dsh-client.mjs';

function fixture(overrides = {}) {
  const requests = [];
  const client = createArenaDshClient({ origin: 'http://127.0.0.1:37915', cookie: 'test-cookie=test-only',
    fetch: async (path, options) => {
      const request = JSON.parse(options.body); requests.push({ path, request });
      const value = request.method === 'agents/list' ? { agents: [{ robotId: 'test-g1', pluginId: 'mission-operator',
        sessionId: 'test-native-operator', idleConversation: 'operator-command', status: 'idle' }] }
        : { accepted: true };
      return Response.json({ type: 'server-response', rpcId: request.rpcId, result: { ok: true, value } });
    }, ...overrides });
  return { client, requests };
}

test('natural-language task enters the public native user prompt API, never a model tool or supervisor', async () => {
  const { client, requests } = fixture();
  const submitted = await client.submitMission('test-g1', 'Move the visible box into the blue bin.', { requestId: 'test-user-request' });
  assert.equal(submitted.submissionMethod, 'native-session-prompt-http');
  assert.equal(submitted.manualBrowserTyping, false);
  assert.deepEqual(requests.map((item) => item.path), ['/clawspine-ui/agents/list', '/api/session/prompt']);
  assert.deepEqual(requests[1].request.payload, { args: { request: {
    requestId: 'test-user-request', sessionId: 'test-native-operator', mode: 'queue',
    content: [{ type: 'text', text: 'Move the visible box into the blue bin.' }], clientTimeZone: 'Asia/Shanghai',
  } } });
  const wire = JSON.stringify(requests);
  for (const forbidden of ['supervisor.dispatch', 'mission_commit', 'execute_manipulation', 'principal']) assert.equal(wire.includes(forbidden), false);
  client.close();
});

test('native cancel does not claim physical stop or manipulate backend owner sequence', async () => {
  const { client, requests } = fixture();
  const cancelled = await client.cancelMission('test-g1');
  assert.equal(cancelled.physicalDrainVerified, false);
  assert.deepEqual(requests.at(-1).request.payload, { args: { request: { sessionId: 'test-native-operator' } } });
  assert.equal(requests.at(-1).path, '/api/session/cancel');
  client.close();
});

test('RPC correlation and remote failures stay strict', async () => {
  const wrong = fixture({ fetch: async () => Response.json({ type: 'server-response', rpcId: 'foreign', result: { ok: true, value: {} } }) });
  await assert.rejects(wrong.client.agents(), /CORRELATION_INVALID/); wrong.client.close();
  const denied = fixture({ fetch: async (_path, options) => {
    const input = JSON.parse(options.body);
    return Response.json({ type: 'server-response', rpcId: input.rpcId, result: { ok: false,
      error: { code: 'session/model-unavailable', message: 'No model route', details: {} } } });
  } });
  await assert.rejects(denied.client.agents(), { code: 'session/model-unavailable' }); denied.client.close();
});

test('native history uses authenticated gateway mux and cancels only its own logical follow', async () => {
  const sent = [];
  class TestSocket extends EventEmitter {
    readyState = 0;
    constructor(url, options) {
      super();
      assert.equal(url.href, 'ws://127.0.0.1:37915/api/remote.mux');
      assert.equal(options.headers.cookie, 'test-cookie=test-only');
      process.nextTick(() => { this.readyState = 1; this.emit('open'); });
    }
    send(text) {
      const value = JSON.parse(text); sent.push(value);
      if (value.type === 'open') process.nextTick(() => this.emit('message', JSON.stringify({
        type: 'item', streamId: value.streamId, value: { type: 'snapshot', cursor: 7,
          header: { id: 'test-session' }, records: [{ type: 'event', event: { seq: 7, type: 'user/message',
            data: { source: { kind: 'user', rpcId: 'test-user-request' } } } }],
        },
      })));
    }
    close() { this.readyState = 3; this.emit('close'); }
    terminate() { this.close(); }
  }
  const { client } = fixture({ WebSocketClass: TestSocket });
  const snapshot = await client.snapshot('test-session');
  assert.equal(snapshot.cursor, 7);
  assert.equal(sent[0].endpoint, 'session/follow');
  assert.deepEqual(sent[0].payload, { args: { request: { address: { kind: 'session', sessionId: 'test-session' }, maxMessages: 200 } } });
  assert.deepEqual(sent[1], { type: 'cancel', streamId: sent[0].streamId });
  const address = { kind: 'subagent', parentSessionId: 'parent-session', childSessionId: 'test-session', mode: 'continuable' };
  await client.snapshot('test-session', { address });
  assert.deepEqual(sent[2].payload.args.request.address, address);
  await assert.rejects(client.snapshot('other-session', { address }), /ADDRESS_MISMATCH/);
  client.close();
});

test('native child discovery and interruption use the public subagents remote with named arguments', async () => {
  const { client, requests } = fixture();
  await client.subagents('parent');
  await client.interruptSubagent({ parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' });
  assert.deepEqual(requests.map(row => [row.path, row.request.payload]), [
    ['/api/subagents/list', { args: { parentSessionId: 'parent' } }],
    ['/api/subagents/interruptByParent', { args: { parentSessionId: 'parent', childSessionId: 'child', mode: 'continuable' } }],
  ]);
  client.close();
});

test('rejects non-loopback or credential-bearing origins and empty prompt before mutation', async () => {
  for (const origin of ['https://example.com', 'http://127.0.0.1/?token=secret', 'http://secret@127.0.0.1']) {
    assert.throws(() => fixture({ origin }), /LOOPBACK/);
  }
  const { client, requests } = fixture();
  await assert.rejects(client.prompt('test-session', '   '), /natural language/);
  assert.equal(requests.length, 0);
  client.close();
  await assert.rejects(client.agents(), /CLOSED/);
});
