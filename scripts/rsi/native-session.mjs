import { randomUUID } from 'node:crypto';
import { connectDshWeb } from '../dsh/web-auth.mjs';
import { nativeModelSelection } from './model-selection.mjs';

export async function nativeRpc(connection, method, payload, signal) {
  const rpcId = randomUUID();
  const response = await connection.fetch('/api/' + method, { method: 'POST',
    headers: { 'content-type': 'application/json', origin: connection.origin },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload }), signal });
  if (!response.ok) throw new Error('Native RPC ' + method + ': HTTP ' + response.status);
  const envelope = await response.json();
  if (envelope.rpcId !== rpcId || !envelope.result?.ok) throw new Error('Native RPC ' + method + ': ' + (envelope.result?.error?.code ?? 'invalid response'));
  return envelope.result.value;
}

export async function createNativeRobotSession({ launchUrl, workspace, sessionId = randomUUID(), selection: requestedSelection, reasoningEffort }) {
  const connection = await connectDshWeb(launchUrl); await connection.response.body?.cancel();
  const signal = AbortSignal.timeout(60000);
  const created = await nativeRpc(connection, 'session/create', { args: { request: { cwd: workspace, sessionId, agentPreset: 'standard' } } }, signal);
  const selection = requestedSelection ?? nativeModelSelection({ reasoningEffort });
  const selected = await nativeRpc(connection, 'session/selectModel', { args: { request: { sessionId: created.sessionId, ...selection } } }, signal);
  return { sessionId: created.sessionId, selection: selected.selected, requestedSelection: selection, nativeIngress: true };
}
