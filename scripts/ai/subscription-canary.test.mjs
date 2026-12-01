import assert from 'node:assert/strict';
import test from 'node:test';
import { runSubscriptionCanary, summarizeNativeSubscriptionStatus } from './subscription-canary.mjs';

function fixture({ loggedIn = true, selectedModel = 'gpt-6-astra', snapshotFailure = false, efforts = ['low'], selectedEffort } = {}) {
  const methods = []; let requestId, cancellations = 0;
  const connection = { origin: 'http://127.0.0.1:37928', fetch: async (_path, init) => {
    const input = JSON.parse(init.body); methods.push(input.method);
    const value = {
      'subscriptions-auth.status': { providers: { codex: { busy: false, accounts: loggedIn ? [{ account: 'not-exportable-identity' }] : [] } } },
      'session/modelCatalog': { groups: [{ id: 'codex', models: [{ id: 'gpt-6-astra', reasoning: { efforts: efforts.map(id => ({ id })) } }] }] },
      'session/create': { sessionId: 'synthetic-canary-session' },
      'session/selectModel': { selected: { provider: 'codex', model: selectedModel, reasoningEffort: selectedEffort } },
    }[input.method];
    return Response.json({ type: 'server-response', rpcId: input.rpcId, result: { ok: true, value } });
  } };
  const client = {
    async prompt(_sessionId, _text, options) { requestId = options.requestId; },
    async cancel() { cancellations++; },
    async snapshot() {
      if (snapshotFailure) throw new Error('synthetic transport failure');
      return { records: [
        { seq: 1, type: 'user/message', data: { source: { rpcId: requestId } } },
        { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'CLAWSPINE_GPT6_OK' }] } } },
        { seq: 3, type: 'turn/end', data: { reason: 'completed' } },
      ].map(event => ({ type: 'event', event })) };
    },
  };
  return { connection, client, methods, cancellations: () => cancellations };
}

test('native status excludes all account details and distinguishes catalog checks', () => {
  const value = summarizeNativeSubscriptionStatus({ providers: { codex: { busy: false, accounts: [{ account: 'private-email', key: 'private-account' }] } } });
  assert.equal(value.accountCount, 1);
  assert.equal(value.catalogChecked, false);
  assert.equal(value.modelInLiveCatalog, false);
  assert.equal(JSON.stringify(value).includes('private'), false);
});

test('missing OAuth produces no native user prompt or session mutation', async () => {
  const f = fixture({ loggedIn: false });
  const result = await runSubscriptionCanary({ ...f, cwd: '/test/private-empty-workspace' });
  assert.equal(result.status, 'not-attempted');
  assert.equal(result.nativePromptCount, 0);
  assert.deepEqual(f.methods, ['subscriptions-auth.status']);
});

test('native canary uses selected exact model and does not mislabel images/tools/TTFT', async () => {
  const f = fixture();
  const result = await runSubscriptionCanary({ ...f, cwd: '/test/private-empty-workspace' });
  assert.equal(result.status, 'passed');
  assert.equal(result.nativePromptCount, 1);
  assert.equal(result.nativeAssistantMessages, 1);
  assert.equal(result.nativeToolCalls, 0);
  assert.equal(result.imageInputTested, false);
  assert.equal(result.firstTokenLatencyMeasured, false);
  assert.deepEqual(result.selection, { provider: 'codex', model: 'gpt-6-astra', reasoningEffort: 'low' });
  assert.equal(f.cancellations(), 0);
});

test('wrong selected model is not silently used as a fallback', async () => {
  const f = fixture({ selectedModel: 'different-model' });
  await assert.rejects(runSubscriptionCanary({ ...f, cwd: '/test/private-empty-workspace' }), /MODEL_SELECTION_MISMATCH/);
  assert.equal(f.cancellations(), 0);
});

test('follow failure cancels only the admitted native canary session', async () => {
  const f = fixture({ snapshotFailure: true });
  await assert.rejects(runSubscriptionCanary({ ...f, cwd: '/test/private-empty-workspace' }), /transport failure/);
  assert.equal(f.cancellations(), 1);
});

test('explicit effort canary neither silently downgrades nor invents catalog access', async () => {
  const missing = fixture();
  const skipped = await runSubscriptionCanary({ ...missing, cwd: '/test/private-empty-workspace', reasoningEffort: 'ultra' });
  assert.equal(skipped.status, 'not-attempted');
  assert.equal(skipped.nativePromptCount, 0);
  const mismatch = fixture({ efforts: ['ultra'], selectedEffort: 'max' });
  await assert.rejects(runSubscriptionCanary({ ...mismatch, cwd: '/test/private-empty-workspace', reasoningEffort: 'ultra' }), /EFFORT_SELECTION_MISMATCH/);
  const exact = fixture({ efforts: ['ultra'], selectedEffort: 'ultra' });
  assert.equal((await runSubscriptionCanary({ ...exact, cwd: '/test/private-empty-workspace', reasoningEffort: 'ultra' })).selection.reasoningEffort, 'ultra');
});
