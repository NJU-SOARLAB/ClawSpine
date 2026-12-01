/** Private, fixed-model generation gateway. No prompt/image contents in ledger. */
import http from 'node:http';
import { sha256, EXACT_MODELS } from './native-trial.mjs';
import { TOKEN_PLAN } from '../model-profile.mjs';

export async function createTrialProxy({ model, credential, instructions, upstreamKey,
  fetchImpl = globalThis.fetch, onReceipt = () => {} }) {
  if (!EXACT_MODELS.includes(model) || !credential || !upstreamKey) throw new Error('FIXED_MODEL_PROXY_CONFIGURATION_REQUIRED');
  const wire = [], active = new Set();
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
    if (data.model !== model || data.temperature !== 0 || data.enable_thinking !== false ||
        (data.max_tokens ?? data.max_completion_tokens) !== 8192 ||
        (data.tool_choice !== undefined && data.tool_choice !== 'auto')) { res.writeHead(400).end(); return; }
    const parts = (data.messages ?? []).flatMap(m => Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]);
    const images = parts.filter(p => p.type === 'image_url');
    const receipt = { at: new Date().toISOString(), requested_model: model, temperature: data.temperature,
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
      let pending = '', nonstream = '';
      const record = row => {
        if (row.model) receipt.response_model = row.model;
        if (row.id) receipt.response_id = row.id;
        if (row.usage) receipt.usage = row.usage;
      };
      for await (const chunk of response.body) {
        res.write(chunk);
        pending += Buffer.from(chunk).toString('utf8');
        if (!data.stream && nonstream.length < 8 * 1024 * 1024) nonstream += Buffer.from(chunk).toString('utf8');
        let index;
        while ((index = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, index); pending = pending.slice(index + 1);
          if (line.startsWith('data:')) try { record(JSON.parse(line.slice(5).trim())); } catch {}
        }
      }
      if (!data.stream) try { record(JSON.parse(nonstream)); } catch {}
      receipt.completed_at = new Date().toISOString(); res.end();
    } catch (error) { receipt.error = error.name; res.destroy(); }
    finally { clearTimeout(timeout); active.delete(controller); onReceipt(receipt); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { wire, baseURL: `http://127.0.0.1:${server.address().port}/v1`, async close() {
    for (const controller of active) controller.abort();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  } };
}
