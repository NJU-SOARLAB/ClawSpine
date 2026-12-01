/** Read-only token telemetry. Usage counters are observations, never model-identity
 * verdicts or inferred API request counts. Only explicitly bound sessions are read. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const finite = n => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const stamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const count = value => finite(value) ? value : null;
const sum = (rows, key) => rows.some(r => finite(r[key])) ? rows.reduce((n, r) => n + (finite(r[key]) ? r[key] : 0), 0) : null;
const terminal = new Set(['completed', 'done', 'failed', 'cancelled', 'unavailable', 'stopped']);
const tailCache = new Map();

function sessionPath(home, session) {
  if (!/^[a-f0-9-]{36}$/i.test(session.id) || !stamp(session.started_at)) return null;
  for (const shift of [-1, 0, 1]) {
    const day = new Date(Date.parse(session.started_at) + shift * 86400000).toISOString().slice(0, 10).replaceAll('-', '/');
    const directory = path.join(home, 'sessions', day);
    let files; try { files = fs.readdirSync(directory, {withFileTypes: true}); } catch { continue; }
    const entry = files.find(e => e.isFile() && e.name.endsWith(`-${session.id}.jsonl`));
    if (!entry) continue;
    try {
      const file = fs.realpathSync(path.join(directory, entry.name));
      if (file.startsWith(fs.realpathSync(path.join(home, 'sessions')) + path.sep)) return file;
    } catch {}
  }
  return null;
}

function tokenTail(file, maxBytes) {
  const stat = fs.statSync(file), key = `${stat.size}:${stat.mtimeMs}:${maxBytes}`;
  const cached = tailCache.get(file); if (cached?.key === key) return cached.value;
  const offset = Math.max(0, stat.size - maxBytes), buffer = Buffer.alloc(stat.size - offset), fd = fs.openSync(file, 'r');
  try { fs.readSync(fd, buffer, 0, buffer.length, offset); } finally { fs.closeSync(fd); }
  const lines = buffer.toString('utf8').split('\n'); if (offset) lines.shift();
  const rows = [], seen = new Set(); let checkpoint = null, contextCheckpoints = 0;
  for (const line of lines) {
    let row; try { row = JSON.parse(line); } catch { continue; }
    if (row.type !== 'event_msg' || row.payload?.type !== 'token_count' || !stamp(row.timestamp)) continue;
    const info = row.payload.info, usage = info?.last_token_usage;
    if (info?.total_token_usage && typeof info.total_token_usage === 'object') {
      const totals = info.total_token_usage;
      checkpoint = {at: row.timestamp, total_token_usage: Object.fromEntries(['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'].map(field => [field, count(totals[field])]))};
    }
    if (!usage || typeof usage !== 'object') continue;
    // Codex context-size checkpoints report last.total_tokens with zero request
    // counters, including after compaction. A bounded tail may omit the preceding
    // compacted record, so keep these as checkpoints, never response samples.
    if (usage.input_tokens === 0 && usage.output_tokens === 0 && usage.total_tokens > 0 && !usage.cached_input_tokens && !usage.reasoning_output_tokens) { contextCheckpoints++; continue; }
    // Codex also repeats token_count for rate-limit updates without new output.
    const identity = info.total_token_usage ? JSON.stringify([info.total_token_usage, usage]) : JSON.stringify([row.timestamp, usage]);
    if (seen.has(identity)) continue; seen.add(identity);
    rows.push({at: row.timestamp, input_tokens: usage.input_tokens ?? null, cached_input_tokens: usage.cached_input_tokens ?? null,
      output_tokens: usage.output_tokens ?? null, reasoning_tokens: usage.reasoning_output_tokens ?? null,
      total_tokens: usage.total_tokens ?? null, context_window: count(info.model_context_window)});
  }
  const value = {rows, checkpoint, contextCheckpoints, truncated: offset > 0};
  tailCache.set(file, {key, value}); if (tailCache.size > 48) tailCache.delete(tailCache.keys().next().value);
  return value;
}

export function tokenIssues(row) {
  const issues = [];
  for (const field of ['input_tokens', 'output_tokens', 'cached_input_tokens', 'reasoning_tokens', 'total_tokens']) {
    if (row[field] != null && !finite(row[field])) issues.push({code: 'INVALID_COUNTER', field, severity: 'warning'});
  }
  if (finite(row.cached_input_tokens) && finite(row.input_tokens) && row.cached_input_tokens > row.input_tokens) issues.push({code: 'CACHE_EXCEEDS_INPUT', severity: 'warning'});
  if (finite(row.reasoning_tokens) && finite(row.output_tokens) && row.reasoning_tokens > row.output_tokens) issues.push({code: 'REASONING_EXCEEDS_OUTPUT', severity: 'warning'});
  if (finite(row.total_tokens) && finite(row.input_tokens) && finite(row.output_tokens) && row.total_tokens !== row.input_tokens + row.output_tokens) issues.push({code: 'TOTAL_MISMATCH', severity: 'warning'});
  return issues;
}

export function passiveTokenIntegrity(snapshot = {}, {codexHome = path.join(os.homedir(), '.codex'), now = Date.now(), maxBytes = 2 * 1024 * 1024} = {}) {
  const receipts = (snapshot.dashboard?.usage_timeline || []).filter(r => r.role !== 'integrity_probe' && r.request_purpose !== 'integrity_probe');
  const boundSessions = (snapshot.dashboard?.sessions || []).filter(s => s.id && s.model);
  const bySession = new Map();
  for (const session of boundSessions) if (!bySession.has(session.id) || !session.ended_at) bySession.set(session.id, session);
  const sessions = [...bySession.values()].sort((a,b)=>Number(Boolean(a.ended_at))-Number(Boolean(b.ended_at))).slice(0, 16);
  const since = Date.parse(snapshot.run?.t0 || snapshot.run?.started_at || ''), observations = [], sources = [];
  for (const session of sessions) {
    try {
      const file = sessionPath(codexHome, session);
      if (!file) { sources.push({session_id: session.id, status: 'UNAVAILABLE', model: session.model}); continue; }
      const tail = tokenTail(file, maxBytes);
      const rows = tail.rows.filter(r => !Number.isFinite(since) || Date.parse(r.at) >= since);
      observations.push(...rows.map(r => ({...r, session_id: session.id, model: session.model, provider: session.provider || 'unknown'})));
      const checkpoint = tail.checkpoint && (!Number.isFinite(since) || Date.parse(tail.checkpoint.at) >= since) ? tail.checkpoint : null;
      sources.push({session_id: session.id, model: session.model, provider: session.provider || 'unknown', status: rows.length || checkpoint ? 'CONNECTED' : 'NO_COUNTERS', observations: rows.length, truncated: tail.truncated, active: !terminal.has(session.status) && !session.ended_at,
        latest_checkpoint_at: checkpoint?.at || null, total_token_usage: checkpoint?.total_token_usage || null, context_only_checkpoints: tail.contextCheckpoints,
        checkpoint_scope: 'bound_session_cumulative_counter_not_added_to_receipts'});
    } catch { sources.push({session_id: session.id, model: session.model, status: 'UNAVAILABLE'}); }
  }
  observations.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const recent = observations.filter(r => Date.parse(r.at) >= now - 60 * 60000);
  const checks = [...receipts.map(r => ({...r, source: 'settled_receipt'})), ...observations.map(r => ({...r, source: 'session_telemetry'}))];
  const anomalies = checks.flatMap(r => tokenIssues(r).map(issue => ({...issue, source: r.source, at: r.at, model: r.model, session_id: r.session_id || null, receipt_id: r.id || null})));
  const complete = receipts.filter(r => finite(r.input_tokens) && finite(r.output_tokens));
  const models = new Map();
  for (const row of receipts) {
    const key = JSON.stringify([row.provider, row.model]);
    if (!models.has(key)) models.set(key, {provider: row.provider || 'unknown', model: row.model || 'unknown', rows: []});
    models.get(key).rows.push(row);
  }
  const grouped = [...models.values()].map(({rows, ...model}) => ({...model, receipts: rows.length,
    complete_receipts: rows.filter(r => finite(r.input_tokens) && finite(r.output_tokens)).length,
    known_requests: rows.some(r => r.request_count_known && finite(r.actual_calls_known)) ? rows.reduce((n, r) => n + (r.request_count_known && finite(r.actual_calls_known) ? r.actual_calls_known : 0), 0) : null,
    input_tokens: sum(rows, 'input_tokens'), output_tokens: sum(rows, 'output_tokens'), cached_input_tokens: sum(rows, 'cached_input_tokens'),
    anomalies: rows.reduce((n, r) => n + tokenIssues(r).length, 0), last_observed_at: rows.map(r => stamp(r.at)).filter(Boolean).sort().at(-1) || null}));
  const last = [observations.at(-1)?.at, ...sources.map(source => source.latest_checkpoint_at)].filter(Boolean).sort().at(-1) || null;
  const buckets = Array.from({length: 12}, (_, i) => ({at: new Date(Math.floor(now / 300000) * 300000 - (11 - i) * 300000).toISOString(), observations: 0, output_tokens: 0, reasoning_tokens: 0}));
  for (const row of recent) {
    const bucket = buckets.find(b => Math.floor(Date.parse(b.at) / 300000) === Math.floor(Date.parse(row.at) / 300000));
    if (bucket) { bucket.observations++; bucket.output_tokens += count(row.output_tokens) || 0; bucket.reasoning_tokens += count(row.reasoning_tokens) || 0; }
  }
  return {schema: 'passive-token-integrity.v1', checked_at: new Date(now).toISOString(), model_calls: 0,
    status: anomalies.length ? 'WARNING' : observations.length || receipts.length || sources.some(s => s.status === 'CONNECTED') ? 'OBSERVING' : 'WAITING',
    settled: {receipts: receipts.length, complete_receipts: complete.length, missing_receipts: receipts.length - complete.length, coverage: receipts.length ? complete.length / receipts.length : null, models: grouped,
      correction: snapshot.dashboard?.usage_correction ? {version:snapshot.dashboard.usage_correction.version,corrected_receipts:snapshot.dashboard.usage_correction.corrected_receipts,removed_duplicate_tokens:snapshot.dashboard.usage_correction.removed_duplicate_tokens,ledger_unchanged:true} : null},
    live: {sources, connected_sessions: sources.filter(s => s.status === 'CONNECTED').length, active_sessions: sources.filter(s => s.active).length,
      sampled_observations: observations.length, recent_observations: recent.length, last_observed_at: last, age_seconds: last ? Math.max(0, Math.floor((now - Date.parse(last)) / 1000)) : null,
      output_tokens: sum(recent, 'output_tokens'), reasoning_tokens: sum(recent, 'reasoning_tokens'), buckets,
      observations: observations.slice(-40).reverse().map(r => ({...r, issues: tokenIssues(r)})), truncated: sources.some(s => s.truncated)},
    anomalies: anomalies.slice(-30), anomaly_count: anomalies.length,
    semantics: 'Bound session token events and settled usage receipts are displayed separately. Tail samples are not API request counts, billed totals, or proof of model quality. Missing fields remain unknown; token ratios do not prove degradation.'};
}
