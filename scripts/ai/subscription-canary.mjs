import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { connectDshWeb } from '../dsh/web-auth.mjs';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { SUBSCRIPTION_PROVIDER_PIN as pin } from './subscription-provider.mjs';

export const SUBSCRIPTION_CANARY_TEXT = 'Reply exactly CLAWSPINE_GPT6_OK. Do not call tools, inspect files, or perform any other action.';

/** Public native RPC only. Errors intentionally exclude upstream/account text. */
async function rpc(connection, method, payload, signal) {
  const rpcId = randomUUID();
  const response = await connection.fetch(`/api/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: connection.origin },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal,
  });
  if (!response.ok) throw new Error(`SUBSCRIPTION_CANARY_HTTP_${response.status}`);
  const envelope = await response.json();
  if (envelope.type !== 'server-response' || envelope.rpcId !== rpcId || typeof envelope.result?.ok !== 'boolean') {
    throw new Error('SUBSCRIPTION_CANARY_RPC_CORRELATION_INVALID');
  }
  if (!envelope.result.ok) {
    const code = envelope.result.error?.code;
    throw new Error(`SUBSCRIPTION_CANARY_RPC_${typeof code === 'string' && /^[a-zA-Z0-9/_.-]{1,100}$/.test(code) ? code : 'FAILED'}`);
  }
  return envelope.result.value;
}

export function summarizeNativeSubscriptionStatus(status, catalog) {
  const provider = status?.providers?.codex;
  const model = catalog?.groups?.find(group => group.id === pin.provider)?.models?.find(entry => entry.id === pin.model);
  return {
    provider: pin.provider, model: pin.model,
    oauthBusy: provider?.busy === true,
    accountCount: Array.isArray(provider?.accounts) ? provider.accounts.length : 0,
    hasLoginError: typeof provider?.detail === 'string',
    modelInLiveCatalog: model !== undefined,
    catalogChecked: catalog !== undefined,
    reasoningEfforts: (model?.reasoning?.efforts ?? []).map(effort => effort.id),
  };
}

/** No token reads, OAuth mutations, account identifiers, or raw errors. */
export async function getSubscriptionNativeStatus(launchUrl, { catalog = true, timeoutMs = 30000, connection } = {}) {
  const carrier = connection ?? await connectDshWeb(launchUrl);
  await carrier.response?.body?.cancel();
  const signal = AbortSignal.timeout(timeoutMs);
  const status = await rpc(carrier, 'subscriptions-auth.status', {}, signal);
  const summary = summarizeNativeSubscriptionStatus(status);
  const models = catalog && summary.accountCount > 0 && !summary.oauthBusy
    ? await rpc(carrier, 'session/modelCatalog', { args: {} }, signal) : undefined;
  return summarizeNativeSubscriptionStatus(status, models);
}

/**
 * One separate native user session, one low-cost text request, no robot/GPU.
 * The caller provides an empty private workspace, not the source repository.
 * Canaries prove transport/model responses; they do not prove image/tool/body
 * execution. Those remain part of the separately admitted simulation trial.
 */
export async function runSubscriptionCanary({ launchUrl, cwd, timeoutMs = 90000,
  reasoningEffort: requestedReasoningEffort,
  connection, client: providedClient, now = Date.now, pause = delay } = {}) {
  if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new Error('CANARY_PRIVATE_ABSOLUTE_WORKSPACE_REQUIRED');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 180000) throw new Error('CANARY_DEADLINE_MUST_BE_1000_TO_180000_MS');
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  const signal = AbortSignal.timeout(timeoutMs);
  const carrier = connection ?? await connectDshWeb(launchUrl);
  await carrier.response?.body?.cancel();
  const status = await getSubscriptionNativeStatus(launchUrl, { connection: carrier, timeoutMs });
  if (status.oauthBusy || status.accountCount === 0 || !status.modelInLiveCatalog) {
    return { status: 'not-attempted', reason: 'authenticated-gpt6-route-not-ready', nativePromptCount: 0, ...status };
  }
  if (requestedReasoningEffort !== undefined && !status.reasoningEfforts.includes(requestedReasoningEffort)) {
    return { status: 'not-attempted', reason: 'requested-effort-not-in-live-catalog', nativePromptCount: 0,
      requestedReasoningEffort, ...status };
  }
  const client = providedClient ?? await connectArenaDsh(launchUrl);
  let sessionId, submitted = false, ended = false;
  try {
    const created = await rpc(carrier, 'session/create', { args: { request: { cwd, sessionId: randomUUID() } } }, signal);
    sessionId = created.sessionId;
    if (typeof sessionId !== 'string') throw new Error('CANARY_NATIVE_SESSION_NOT_CREATED');
    const reasoningEffort = requestedReasoningEffort ?? (status.reasoningEfforts.includes('low') ? 'low' : undefined);
    const selection = { provider: pin.provider, model: pin.model, ...(reasoningEffort ? { reasoningEffort } : {}) };
    const selected = await rpc(carrier, 'session/selectModel', { args: { request: { sessionId, ...selection } } }, signal);
    if (selected.selected?.provider !== pin.provider || selected.selected?.model !== pin.model) throw new Error('CANARY_MODEL_SELECTION_MISMATCH');
    if (requestedReasoningEffort !== undefined && selected.selected?.reasoningEffort !== requestedReasoningEffort) throw new Error('CANARY_EFFORT_SELECTION_MISMATCH');
    const requestId = randomUUID();
    await client.prompt(sessionId, SUBSCRIPTION_CANARY_TEXT, { requestId, signal });
    submitted = true;
    let firstCompletedAssistantObservedMs;
    while (now() < deadline) {
      signal.throwIfAborted();
      const snapshot = await client.snapshot(sessionId, { signal, maxMessages: 100 });
      const events = snapshot.records.filter(record => record.type === 'event').map(record => record.event);
      const user = events.find(event => event.type === 'user/message' && event.data?.source?.rpcId === requestId);
      const assistants = events.filter(event => event.type === 'assistant/message' && user && event.seq > user.seq);
      const end = events.find(event => event.type === 'turn/end' && user && event.seq > user.seq);
      if (assistants.length && firstCompletedAssistantObservedMs === undefined) firstCompletedAssistantObservedMs = now() - startedAt;
      if (end) {
        ended = true;
        const output = assistants.flatMap(event => event.data?.message?.content ?? [])
          .filter(block => block.type === 'text').map(block => block.text).join('\n').trim();
        const toolCalls = events.filter(event => event.type === 'tool/call' && user && event.seq > user.seq).length;
        const expectedReply = output === 'CLAWSPINE_GPT6_OK';
        return {
          status: assistants.length > 0 && expectedReply && toolCalls === 0 ? 'passed' : 'failed',
          purpose: 'native-provider-text-canary-not-robot-evaluation',
          sessionId, requestId, selection, nativePromptCount: 1,
          nativeAssistantMessages: assistants.length, nativeToolCalls: toolCalls,
          expectedReply, responseCharacters: output.length,
          responseSha256: createHash('sha256').update(output).digest('hex'),
          turnEndReason: end.data?.reason, elapsedMs: now() - startedAt,
          firstCompletedAssistantObservedMs,
          // Follow snapshots only observe completed messages, not upstream TTFT.
          firstTokenLatencyMeasured: false, imageInputTested: false, physicalControlTested: false,
        };
      }
      await pause(Math.min(1000, Math.max(1, deadline - now())), undefined, { signal });
    }
    throw new Error('CANARY_NATIVE_TURN_DEADLINE');
  } finally {
    if (submitted && !ended) await client.cancel(sessionId).catch(() => {});
    if (!providedClient) client.close();
  }
}
