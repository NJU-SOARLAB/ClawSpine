/** Private, fixed-model generation gateway. No prompt/image contents in ledger. */
import http from 'node:http';
import { sha256, EXACT_MODELS } from './native-trial.mjs';
import { navigationRoute } from '../model-profile.mjs';

export async function createTrialProxy({ model, credential, instructions, upstreamKey, providerRoute,
  fetchImpl = globalThis.fetch, onReceipt = () => {}, onInputError = () => {}, onRejection = () => {},
  compaction, maxRequests = Infinity }) {
  if (!EXACT_MODELS.includes(model) || !credential || !upstreamKey) throw new Error('FIXED_MODEL_PROXY_CONFIGURATION_REQUIRED');
  if (!(maxRequests === Infinity || Number.isSafeInteger(maxRequests) && maxRequests > 0)) throw new Error('INVALID_MODEL_CALL_LIMIT');
  if (compaction && (!Number.isSafeInteger(compaction.maxTokens) || compaction.maxTokens < 1)) throw new Error('INVALID_COMPACTION_TOKEN_LIMIT');
  const route = navigationRoute(model, providerRoute);
  const wire = [], inputErrors = [], rejections = [], active = new Map();
  let cleanupReason = null;
  function beginCleanup(reason = 'trial_cleanup') {
    if (typeof reason !== 'string' || !reason) throw new TypeError('A cleanup reason is required');
    cleanupReason ??= reason;
    const at = new Date().toISOString();
    for (const [controller, {receipt}] of active) {
      // Keep a real provider timeout or earlier accidental disconnect intact.
      if (!controller.signal.aborted && !receipt.completed_at) {
        receipt.cancellation_reason = cleanupReason;
        receipt.cleanup_started_at = at;
        controller.abort();
      }
    }
  }
  const server = http.createServer(async (req, res) => {
    const purpose = req.url === '/compaction/v1/chat/completions' ? 'compaction' : 'native_navigation';
    if (req.method !== 'POST' || !['/v1/chat/completions','/compaction/v1/chat/completions'].includes(req.url) || req.headers.authorization !== `Bearer ${credential}`) {
      res.writeHead(403).end(); return;
    }
    const reject = (status, code, fields = [], tokenLimits) => {
      const entry = {at: new Date().toISOString(), source: 'local_trial_proxy', purpose,
        code, http_status: status, fields, upstream_started: false,
        ...(tokenLimits ? {token_limits: tokenLimits} : {})};
      rejections.push(entry);
      try { onRejection(entry); } catch (error) { entry.audit_error = error.code ?? error.name; }
      res.writeHead(status, {'Content-Type':'application/json'}).end(JSON.stringify({error: {
        type:'local_request_error', code, message: code + ': local gateway validation rejected ' + (fields.join(', ') || 'this request'),
        source:'local_trial_proxy', upstream_started:false}}));
    };
    if (purpose === 'compaction' && !compaction) { reject(400,'COMPACTION_ROUTE_NOT_CONFIGURED'); return; }
    if (cleanupReason) { reject(503,'TRIAL_CLEANUP'); return; }
    const chunks=[];let size=0;
    try {
      for await (const bytes of req) {
        size+=bytes.length;
        if (size > 32 * 1024 * 1024) { reject(413,'LOCAL_REQUEST_BODY_TOO_LARGE'); return; }
        chunks.push(Buffer.from(bytes));
      }
    } catch (error) {
      const entry={at:new Date().toISOString(),phase:'request_body',error:error.name,code:error.code??null,received_bytes:size,upstream_started:false};
      if (cleanupReason) entry.cancellation_reason = cleanupReason;
      inputErrors.push(entry);try{onInputError(entry);}catch(auditError){entry.audit_error=auditError.code??auditError.name;}
      res.destroy();return;
    }
    // Upload completion can race the worker starting cleanup. No new request
    // should enter the provider after the native trial has begun stopping.
    if (cleanupReason) { reject(503,'TRIAL_CLEANUP'); return; }
    const body=Buffer.concat(chunks,size).toString('utf8');
    let data;
    try { data = JSON.parse(body); } catch { reject(400,'LOCAL_REQUEST_JSON_INVALID'); return; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { reject(400,'LOCAL_REQUEST_JSON_INVALID'); return; }
    // Compaction is routed explicitly by the configured provider alias. The
    // DSH summarizer bypasses agent/request, so only its absent generation
    // defaults are supplied here; contradictory values are still rejected.
    const effective = {...data};
    if (purpose === 'compaction') {
      effective.temperature ??= 0;
      effective.enable_thinking ??= false;
    }
    const fields = [];
    if (effective.model !== model) fields.push('model');
    if (effective.temperature !== 0) fields.push('temperature');
    if (effective.enable_thinking !== false) fields.push('enable_thinking');
    // The native pi-ai adapter may reduce the requested ceiling as context grows.
    // Preserve that smaller limit; never replace it or permit a larger budget.
    const maxTokensCap = purpose === 'compaction' ? compaction.maxTokens : 8192;
    const hasMaxTokens = Object.hasOwn(effective, 'max_tokens');
    const hasCompletionTokens = Object.hasOwn(effective, 'max_completion_tokens');
    const maxTokens = hasMaxTokens ? effective.max_tokens : effective.max_completion_tokens;
    if (hasMaxTokens === hasCompletionTokens || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > maxTokensCap) fields.push('max_tokens');
    if (effective.tool_choice !== undefined && effective.tool_choice !== 'auto') fields.push('tool_choice');
    if (fields.length) {
      // Numeric metadata only: malformed strings/objects can contain private data.
      const numeric = value => typeof value === 'number' && Number.isFinite(value) ? value : null;
      reject(400,'LOCAL_GENERATION_CONFIGURATION_REQUIRED',fields,{
        max_tokens: numeric(data.max_tokens), max_completion_tokens: numeric(data.max_completion_tokens), cap: maxTokensCap});
      return;
    }
    if (wire.length >= maxRequests) { res.writeHead(429).end('MODEL_CALL_LIMIT'); return; }
    const parts = (data.messages ?? []).flatMap(m => Array.isArray(m.content) ? m.content : [{ type: 'text', text: m.content }]);
    const images = parts.filter(p => p.type === 'image_url');
    const receipt = { at: new Date().toISOString(), provider: route.provider, purpose, requested_model: model, temperature: effective.temperature,
      enable_thinking: effective.enable_thinking, tool_choice_effective: effective.tool_choice ?? 'auto',
      received_parameters: {temperature: data.temperature ?? null, enable_thinking: data.enable_thinking ?? null,
        reasoning_effort: data.reasoning_effort === undefined ? null :
          ['none','off','low','medium','high','xhigh','max'].includes(data.reasoning_effort) ? data.reasoning_effort : 'unrecognized',
        max_tokens: data.max_tokens ?? data.max_completion_tokens ?? null},
      max_tokens: maxTokens, max_tokens_cap: maxTokensCap,
      request_sha256: sha256(body), request_bytes: Buffer.byteLength(body),
      message_count: data.messages?.length ?? 0, image_count: images.length,
      image_sha256s: images.map(p => sha256(Buffer.from((p.image_url?.url ?? '').split(',')[1] ?? '', 'base64'))),
      candidate_instructions_present: parts.some(p => p.type === 'text' && typeof p.text === 'string' && p.text.includes(instructions)),
      usage: null, response_bytes: 0 };
    wire.push(receipt); onReceipt(receipt);
    const controller = new AbortController();
    let settle;const settled=new Promise(resolve=>{settle=resolve;});active.set(controller,{receipt,settled});
    const timeout = setTimeout(() => {if(!controller.signal.aborted){receipt.cancellation_reason='upstream_timeout';controller.abort();}}, 90000);
    const permit = new AbortController(); let permitReader;
    const abort = () => { if(!receipt.completed_at && !controller.signal.aborted){receipt.cancellation_reason='client_disconnected';controller.abort();} permit.abort(); };
    res.on('close', abort);
    try {
      if (process.env.RSI_INFRA_PROVIDER_GATE_URL) {
        const gate = await fetch(process.env.RSI_INFRA_PROVIDER_GATE_URL + '/permit', {
          headers: { Authorization: `Bearer ${process.env.RSI_INFRA_PROVIDER_GATE_TOKEN}`, 'x-infra-task-id': process.env.RSI_INFRA_TASK_ID },
          signal: AbortSignal.any([controller.signal, permit.signal]),
        });
        if (!gate.ok) throw new Error('INFRA_PROVIDER_ADMISSION_FAILED');
        permitReader = gate.body.getReader();
        const first = await permitReader.read();
        if (first.done) throw new Error('INFRA_PROVIDER_ADMISSION_CLOSED');
        receipt.provider_admitted_at = new Date().toISOString();
      }
      const outgoing = { ...effective };
      if (route.provider === 'deepseek-direct') {
        delete outgoing.enable_thinking;
        delete outgoing.reasoning_effort;
        outgoing.thinking = { type: 'disabled' };
      }
      receipt.upstream_parameters = {model: outgoing.model, temperature: outgoing.temperature,
        max_tokens: outgoing.max_tokens ?? outgoing.max_completion_tokens,
        ...(outgoing.thinking ? {thinking: outgoing.thinking} : {enable_thinking: outgoing.enable_thinking}),
        tool_choice: outgoing.tool_choice ?? 'auto'};
      receipt.upstream_request_sha256 = sha256(JSON.stringify(outgoing));
      receipt.body_sent_at = new Date().toISOString();
      const response = await fetchImpl(route.baseURL + '/chat/completions', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${upstreamKey}` }, body: JSON.stringify(outgoing), signal: controller.signal });
      receipt.http_status = response.status;
      res.writeHead(response.status, { 'Content-Type': response.headers.get('content-type') ?? 'application/json' });
      let pending = '', nonstream = '';
      const record = row => {
        if (row.model) receipt.response_model = row.model;
        if (row.id) receipt.response_id = row.id;
        if (row.usage) receipt.usage = row.usage;
      };
      for await (const chunk of response.body) {
        receipt.response_bytes += chunk.byteLength;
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
    } catch (error) { receipt.error = error.name;if(controller.signal.aborted)receipt.cancelled_at=new Date().toISOString();res.destroy(); }
    finally { clearTimeout(timeout); permit.abort(); await permitReader?.cancel().catch(() => {}); res.removeListener('close', abort); active.delete(controller);try{onReceipt(receipt);}finally{settle();} }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { wire, inputErrors, rejections, beginCleanup, baseURL: `http://127.0.0.1:${server.address().port}/v1`,
    compactionBaseURL: compaction ? `http://127.0.0.1:${server.address().port}/compaction/v1` : undefined, async close() {
    const pending=[...active.entries()];
    beginCleanup();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    let timer;await Promise.race([Promise.allSettled(pending.map(([,entry])=>entry.settled)),new Promise(resolve=>{timer=setTimeout(resolve,3000);})]);clearTimeout(timer);
  } };
}
