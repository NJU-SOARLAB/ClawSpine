/** Passive metadata accounting only; never changes provider bytes or settings. */
import { createHash } from 'node:crypto';
export const digest = bytes => createHash('sha256').update(bytes).digest('hex');
export const BINDING_KEYS = ['run_id','attempt_id','trial_id','unit_id','job_id','session_id','runtime_source_sha256'];
export function checkedBinding(value) {
  if (!value || BINDING_KEYS.some(k => typeof value[k] !== 'string' || !value[k])) throw new Error('NATIVE_WIRE_BINDING_REQUIRED');
  if (!/^[0-9a-f]{64}$/.test(value.runtime_source_sha256)) throw new Error('NATIVE_WIRE_SOURCE_HASH_REQUIRED');
  return Object.fromEntries(BINDING_KEYS.map(k => [k,value[k]]));
}
export function responseEvidence({ stream, model }) {
  const hash = createHash('sha256'), decoder = new TextDecoder();
  const facts = { response_bytes: 0, response_sha256: null, stream_done: false, response_parse_error: false,
    provider_error: false, finish_reasons: [], response_model: null, response_id: null, usage: null,
    model_consistent: true, response_id_consistent: true, response_completed: false };
  let pending='', tooLarge=false;
  const record = row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) { facts.response_parse_error=true;return; }
    if (row.error) facts.provider_error=true;
    if (row.model) { facts.model_consistent &&= row.model === model; facts.response_model=row.model; }
    if (row.id) { facts.response_id_consistent &&= !facts.response_id || facts.response_id===row.id;facts.response_id=row.id; }
    if (row.usage) facts.usage=row.usage;
    for (const choice of row.choices ?? []) if (choice.finish_reason != null) facts.finish_reasons.push(choice.finish_reason);
  };
  const line = text => {
    if (!text.startsWith('data:')) return;
    const payload=text.slice(5).trim();
    if (payload==='[DONE]') { facts.stream_done=true;return; }
    if (facts.stream_done) { facts.response_parse_error=true;return; }
    try { record(JSON.parse(payload)); } catch { facts.response_parse_error=true; }
  };
  return { facts,
    push(chunk) {
      const bytes=Buffer.from(chunk);hash.update(bytes);facts.response_bytes+=bytes.length;
      if (tooLarge) return;
      pending+=decoder.decode(bytes,{stream:true});
      if (pending.length>8*1024*1024) { tooLarge=true;facts.response_parse_error=true;pending='';return; }
      if (stream) { let i;while ((i=pending.indexOf('\n'))>=0) { line(pending.slice(0,i).replace(/\r$/,''));pending=pending.slice(i+1); } }
    },
    finish(httpStatus) {
      pending+=decoder.decode();
      if (!tooLarge) {
        if (stream && pending.trim()) line(pending.replace(/\r$/,''));
        else if (!stream) { try { record(JSON.parse(pending)); } catch { facts.response_parse_error=true; } }
      }
      facts.response_sha256=hash.digest('hex');
      facts.response_completed=httpStatus>=200 && httpStatus<300 && (!stream || facts.stream_done) &&
        !facts.provider_error && !facts.response_parse_error && facts.model_consistent && facts.response_id_consistent &&
        facts.response_model===model && Boolean(facts.response_id) && facts.finish_reasons.length>0 &&
        facts.finish_reasons.every(r=>r==='stop'||r==='tool_calls');
      return facts;
    }
  };
}
