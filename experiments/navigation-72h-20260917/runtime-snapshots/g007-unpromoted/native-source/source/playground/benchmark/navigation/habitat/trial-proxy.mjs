/** Private, fixed-model generation gateway. No prompt/image contents in ledger. */
import http from 'node:http';
import { checkedBinding, responseEvidence } from './native-wire-evidence.mjs';
import { sha256, EXACT_MODELS } from './native-trial.mjs';
import { TOKEN_PLAN } from '../model-profile.mjs';

export async function createTrialProxy({ model, credential, instructions, upstreamKey,
  fetchImpl = globalThis.fetch, onReceipt = () => {}, onRejection = () => {}, getBinding = null }) {
  if (!EXACT_MODELS.includes(model) || !credential || !upstreamKey) throw new Error('FIXED_MODEL_PROXY_CONFIGURATION_REQUIRED');
  const wire = [], rejections = [], active = new Set();
  const server = http.createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${credential}`) {
      res.writeHead(403).end(); return;
    }
    let body = '';
    for await (const bytes of req) {
      body += bytes;
      if (Buffer.byteLength(body) > 32 * 1024 * 1024) { res.writeHead(413).end(); return; }
    }
    let data;
    try { data = JSON.parse(body); } catch { res.writeHead(400).end(); return; }
    const rejectedFields = [
      ...(data.model !== model ? ['model'] : []),
      ...(data.temperature !== 0 ? ['temperature'] : []),
      ...(data.enable_thinking !== false ? ['enable_thinking'] : []),
      ...((data.max_tokens ?? data.max_completion_tokens) !== 8192 ? ['max_tokens'] : []),
      ...((data.tool_choice !== undefined && data.tool_choice !== 'auto') ? ['tool_choice'] : []),
    ];
    if (rejectedFields.length) {
      // Only allowlisted scalar metadata; no request text, image or credential.
      const number = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
      const rejection = { at: new Date().toISOString(), rejection_index: rejections.length,
        stage: 'LOCAL_FIXED_PARAMETER_GATE', http_status: 400, rejected_fields: rejectedFields,
        expected_model: model, requested_model_allowed: EXACT_MODELS.includes(data.model),
        model_matches: data.model === model, temperature: number(data.temperature),
        enable_thinking: typeof data.enable_thinking === 'boolean' ? data.enable_thinking : null,
        max_tokens: number(data.max_tokens ?? data.max_completion_tokens),
        tool_choice_present: data.tool_choice !== undefined,
        tool_choice_auto: data.tool_choice === undefined || data.tool_choice === 'auto',
        stream: data.stream === true, request_sha256: sha256(body), request_bytes: Buffer.byteLength(body) };
      rejections.push(rejection); onRejection(rejection);
      res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({error:{code:'LOCAL_FIXED_PARAMETER_GATE',message:'Request rejected by local generation policy',fields:rejectedFields}})); return;
    }
    const parts = (data.messages ?? []).flatMap(m => Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]);
    const images = parts.filter(p => p.type === 'image_url');
    let binding = null;
    try { if (getBinding) binding=checkedBinding(getBinding()); } catch { res.writeHead(503).end(); return; }
    const receipt = { binding, provider: TOKEN_PLAN.provider, request_index: wire.length, stream: data.stream === true, response_completed: false, at: new Date().toISOString(), requested_model: model, temperature: data.temperature,
      enable_thinking: data.enable_thinking, tool_choice_effective: data.tool_choice ?? 'auto',
      max_tokens: data.max_tokens ?? data.max_completion_tokens,
      request_sha256: sha256(body), request_bytes: Buffer.byteLength(body),
      message_count: data.messages?.length ?? 0, image_count: images.length,
      image_sha256s: images.map(p => sha256(Buffer.from((p.image_url?.url ?? '').split(',')[1] ?? '', 'base64'))),
      candidate_instructions_present: parts.some(p => p.type === 'text' && typeof p.text === 'string' && p.text.includes(instructions)),
      usage: null };
    wire.push(receipt); onReceipt(receipt);
    const controller = new AbortController(); active.add(controller);
    const timeout = setTimeout(() => controller.abort(), 90000);
    try {
      const response = await fetchImpl(TOKEN_PLAN.baseURL + '/chat/completions', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` }, body, signal: controller.signal });
      receipt.http_status = response.status;
      res.writeHead(response.status, { 'Content-Type': response.headers.get('content-type') ?? 'application/json' });
      const evidence = responseEvidence({ stream: data.stream === true, model });
      for await (const chunk of response.body) {
        evidence.push(chunk);
        res.write(chunk);
      }
      Object.assign(receipt,evidence.finish(response.status));
      receipt.completed_at = new Date().toISOString(); res.end();
    } catch (error) { receipt.error = error.name; res.destroy(); }
    finally { clearTimeout(timeout); active.delete(controller); onReceipt(receipt); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const drain = async ({ timeoutMs = 30000 } = {}) => {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 30000) throw new Error('DRAIN_BOUND_REQUIRED');
    const started = performance.now();
    while (active.size && performance.now() - started < timeoutMs) await new Promise(resolve => setTimeout(resolve, Math.min(20, Math.max(1, timeoutMs - (performance.now() - started)))));
    return { completed: active.size === 0, pending: active.size, timeout_ms: timeoutMs, elapsed_ms: Math.ceil(performance.now() - started) };
  };
  return { wire, rejections, drain, baseURL: `http://127.0.0.1:${server.address().port}/v1`, async close() {
    for (const controller of active) controller.abort();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await drain({ timeoutMs: 1000 });
  } };
}
