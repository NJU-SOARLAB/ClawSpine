import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { connectDshWeb } from '../dsh/web-auth.mjs';

/**
 * DSH 0.2.2-rc.5 public transport client. Sources verified locally:
 * dsh-client-connection/lib/index.js: client-request/server-response envelope;
 * dsh-api-gateway: payload.args named arguments and /api/remote.mux;
 * dsh-api-session-controller: generated session prompt/cancel/list/follow APIs.
 * Inputs are native user messages via HTTP, not manual browser keystrokes.
 * No supervisor dispatch, model tool invocation or terminal-result injection.
 */
export async function connectArenaDsh(launchUrl, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let cookie;
  const connection = await connectDshWeb(launchUrl, { fetchImpl: (input, init) => {
    const value = new Headers(init?.headers).get('cookie');
    if (value) cookie = value;
    return fetchImpl(input, init);
  } });
  await connection.response.body?.cancel();
  if (!cookie) throw new Error('DSH_AUTH_COOKIE_UNAVAILABLE');
  return createArenaDshClient({ ...connection, cookie, ...options });
}

/** Test seam accepts an authenticated Fetch carrier, not a fake Agent executor. */
export function createArenaDshClient({ origin, fetch: authenticatedFetch, cookie, WebSocketClass, timeoutMs = 10_000 }) {
  const base = new URL(origin);
  if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password
    || base.search || base.hash || base.pathname !== '/') throw new Error('DSH_CLIENT_LOOPBACK_ORIGIN_REQUIRED');
  const sockets = new Set();
  let closed = false;
  const controller = new AbortController();
  const checked = (value, label) => {
    if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`Invalid ${label}`);
    return value;
  };
  async function rpc(channel, endpoint, payload, signal) {
    if (closed) throw new Error('DSH_CLIENT_CLOSED');
    const rpcId = randomUUID();
    const response = await authenticatedFetch(`${channel}/${endpoint}`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base.origin },
      body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload }),
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) throw new DshRemoteError(`http/${response.status}`, `Native DSH ${endpoint} returned HTTP ${response.status}`);
    const text = await response.text();
    if (text.length > 33_554_432) throw new Error('DSH_RPC_RESPONSE_TOO_LARGE');
    const envelope = JSON.parse(text);
    if (envelope.type !== 'server-response' || envelope.rpcId !== rpcId || typeof envelope.result?.ok !== 'boolean') throw new Error('DSH_RPC_CORRELATION_INVALID');
    if (!envelope.result.ok) throw new DshRemoteError(envelope.result.error?.code ?? 'unknown', envelope.result.error?.message ?? 'Native DSH failed');
    return envelope.result.value;
  }
  const native = (endpoint, request, signal) => rpc('/api', `session/${endpoint}`, { args: { request } }, signal);
  async function agents(signal) { return rpc('/clawspine-ui', 'agents/list', {}, signal); }
  async function agent(robotId, pluginId, signal) {
    const directory = await agents(signal);
    const result = directory.agents.find((item) => item.robotId === robotId && item.pluginId === pluginId);
    if (!result) throw new Error(`DSH_AGENT_NOT_AVAILABLE:${pluginId}`);
    return result;
  }
  async function prompt(sessionId, text, options = {}) {
    checked(sessionId, 'session ID');
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > 32_768) throw new Error('Invalid natural language prompt');
    const requestId = checked(options.requestId ?? randomUUID(), 'native prompt request ID');
    const mode = options.mode ?? 'queue';
    if (!['queue', 'steer'].includes(mode)) throw new Error('Invalid native prompt mode');
    const accepted = await native('prompt', { requestId, sessionId, mode,
      content: [{ type: 'text', text }], clientTimeZone: 'Asia/Shanghai' }, options.signal);
    if (accepted?.accepted !== true) throw new Error('DSH_PROMPT_NOT_ACCEPTED');
    return { accepted: true, requestId, sessionId, submittedAtMs: Date.now(),
      submissionMethod: 'native-session-prompt-http', manualBrowserTyping: false };
  }
  async function cancel(sessionId, signal) {
    const result = await native('cancel', { sessionId: checked(sessionId, 'session ID') }, signal);
    if (result?.accepted !== true) throw new Error('DSH_CANCEL_NOT_ACCEPTED');
    return { accepted: true, sessionId, physicalDrainVerified: false };
  }
  async function snapshot(sessionId, options = {}) {
    checked(sessionId, 'session ID');
    const address = options.address ?? { kind: 'session', sessionId };
    if ((address.kind === 'subagent' ? address.childSessionId : address.sessionId) !== sessionId) throw new Error('DSH_HISTORY_ADDRESS_MISMATCH');
    if (closed) throw new Error('DSH_CLIENT_CLOSED');
    if (!cookie) throw new Error('DSH_AUTH_COOKIE_UNAVAILABLE');
    const Ws = WebSocketClass ?? loadWebSocket();
    const url = new URL('/api/remote.mux', base); url.protocol = 'ws:';
    const socket = new Ws(url, { headers: { cookie, origin: base.origin }, maxPayload: 33_554_432 });
    sockets.add(socket);
    const streamId = randomUUID();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(options.timeoutMs ?? timeoutMs), ...(options.signal ? [options.signal] : [])]);
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (error, value) => {
        if (done) return; done = true;
        signal.removeEventListener('abort', aborted);
        sockets.delete(socket);
        if (socket.readyState === 1) { socket.send(JSON.stringify({ type: 'cancel', streamId })); socket.close(); }
        else socket.terminate?.();
        error ? reject(error) : resolve(value);
      };
      const aborted = () => finish(signal.reason ?? new Error('DSH_SESSION_FOLLOW_ABORTED'));
      signal.addEventListener('abort', aborted, { once: true });
      socket.once('open', () => {
        if (signal.aborted) return aborted();
        socket.send(JSON.stringify({ type: 'open', streamId, endpoint: 'session/follow', payload: { args: { request: {
          address, maxMessages: options.maxMessages ?? 200,
        } } } }));
      });
      socket.on('message', (raw) => {
        try {
          const message = JSON.parse(String(raw));
          if (message.streamId !== streamId) return;
          if (message.type === 'error') return finish(new DshRemoteError(message.error.code, message.error.message));
          if (message.type === 'end') return finish(new Error('DSH_HISTORY_ENDED_BEFORE_SNAPSHOT'));
          if (message.type !== 'item' || message.value?.type !== 'snapshot'
            || message.value.header?.id !== sessionId || !Array.isArray(message.value.records)) {
            return finish(new Error('DSH_HISTORY_SNAPSHOT_INVALID'));
          }
          finish(undefined, message.value);
        } catch (error) { finish(error); }
      });
      socket.once('error', () => finish(new Error('DSH_HISTORY_CARRIER_FAILED')));
      socket.once('close', () => finish(new Error('DSH_HISTORY_CARRIER_CLOSED')));
      if (signal.aborted) aborted();
    });
  }
  return Object.freeze({
    origin: base.origin, agents, agent, prompt, cancel, snapshot,
    sessions: (signal) => rpc('/api', 'session/list', { args: { _request: {} } }, signal),
    subagents: (parentSessionId, signal) => rpc('/api', 'subagents/list', { args: { parentSessionId: checked(parentSessionId, 'parent session ID') } }, signal),
    interruptSubagent: (address, signal) => rpc('/api', 'subagents/interruptByParent', { args: {
      childSessionId: checked(address.childSessionId, 'child session ID'), parentSessionId: checked(address.parentSessionId, 'parent session ID'), mode: address.mode,
    } }, signal),
    telemetry: (robotId, signal) => rpc('/clawspine-ui', 'robot/get', { robotId: checked(robotId, 'robot ID') }, signal),
    async submitMission(robotId, text, options = {}) {
      const operator = await agent(robotId, 'mission-operator', options.signal);
      if (operator.idleConversation !== 'operator-command') throw new Error('DSH_NATIVE_OPERATOR_INGRESS_UNAVAILABLE');
      return prompt(operator.sessionId, text, options);
    },
    async waitForIdle(robotId, { deadlineMs = Date.now() + 900_000, signal, onUpdate } = {}) {
      // This is transport/runtime idleness only, never task success evidence.
      while (Date.now() < deadlineMs) {
        signal?.throwIfAborted();
        const directory = await agents(signal);
        const relevant = directory.agents.filter((item) => item.robotId === robotId);
        await onUpdate?.(directory);
        if (relevant.length && relevant.every((item) => item.status === 'idle' && !item.activeRunId)) return directory;
        await delay(500, undefined, { signal: AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]) });
      }
      throw new Error('DSH_WAIT_IDLE_DEADLINE');
    },
    async cancelMission(robotId, signal) {
      const operator = await agent(robotId, 'mission-operator', signal);
      return cancel(operator.sessionId, signal);
    },
    close() { closed = true; controller.abort(); for (const socket of sockets) socket.terminate?.(); sockets.clear(); cookie = undefined; },
  });
}

function loadWebSocket() {
  // Use the transport library already installed by the pinned native gateway;
  // no private service API or upstream implementation is imported.
  const runtimeRequire = createRequire(new URL('../../packages/dsh-runtime/package.json', import.meta.url));
  const gatewayRequire = createRequire(runtimeRequire.resolve('@deepseek-ai/dsh-api-gateway'));
  return gatewayRequire('ws');
}
export class DshRemoteError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
