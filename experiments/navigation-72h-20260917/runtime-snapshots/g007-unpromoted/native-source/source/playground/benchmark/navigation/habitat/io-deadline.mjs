/** Local monotonic tool budget. No retries, observations, model or evaluator data. */
import { randomUUID, createHash } from 'node:crypto';
export const PHASE_PREFIX = 'NAVIGATION_IO_PHASE ';
const phases = new Set(['queue', 'body_rpc', 'attachment_goal', 'attachment_rgb', 'attachment_depth', 'depth_consumer', 'memory_ingest']);
export function positiveTimeout(value) {
  if (!Number.isFinite(value) || value <= 0 || value > 2147483647) throw new Error('HABITAT_INVALID_TIMEOUT');
  return value;
}
export function rpcTimeout(configured, { timeoutMs, deadlineAt } = {}) {
  let remaining = positiveTimeout(configured);
  if (timeoutMs !== undefined) remaining = Math.min(remaining, positiveTimeout(timeoutMs));
  if (deadlineAt !== undefined) {
    if (!Number.isFinite(deadlineAt)) throw new Error('HABITAT_INVALID_DEADLINE');
    remaining = Math.min(remaining, deadlineAt - performance.now());
  }
  if (remaining <= 0) throw new Error('HABITAT_DEADLINE_BEFORE_DISPATCH');
  return remaining;
}
export class ToolBudget {
  constructor(method, exec = {}, configured = 30000, emit = event => process.stderr.write(PHASE_PREFIX + JSON.stringify(event) + '\n'), invocationId = null) {
    this.method = ['observe', 'status', 'act', 'answer'].includes(method) ? method : 'unknown';
    const cap = rpcTimeout(configured, exec);
    // Leave serialization/error-delivery time inside the unchanged native cap.
    this.deadlineAt = performance.now() + cap - Math.min(250, cap * .1);
    this.id = randomUUID();
    this.invocationHash = typeof invocationId === 'string' && invocationId.length <= 128
      ? createHash('sha256').update(invocationId).digest('hex') : null;
    this.emit = emit; this.dispatched = false;
    this.controller = new AbortController(); this.signal = this.controller.signal;
    this.external = exec.signal;
    this.abort = () => this.controller.abort(this.error('CANCELLED'));
    this.external?.addEventListener('abort', this.abort, { once: true });
    if (this.external?.aborted) this.abort();
  }
  error(reason) {
    return new Error(`HABITAT_${reason}_${this.dispatched && ['act','answer'].includes(this.method) ? 'ACTION_MAY_HAVE_EXECUTED' : 'BEFORE_OR_WITHOUT_ACTION'}`);
  }
  check() {
    if (!this.signal.aborted && performance.now() >= this.deadlineAt) this.controller.abort(this.error('TOOL_DEADLINE'));
    this.signal.throwIfAborted();
  }
  options(timeoutMs) {
    this.check();
    return { signal: this.signal, deadlineAt: this.deadlineAt,
      timeoutMs: Math.min(this.deadlineAt - performance.now(), timeoutMs ?? Infinity) };
  }
  async phase(phase, operation, timeoutMs) {
    if (!phases.has(phase)) throw new Error('HABITAT_INVALID_PHASE');
    const started = performance.now(); let status = 'error', timer, onAbort;
    this.record(phase, 'started', started);
    try {
      this.check();
      if (timeoutMs !== undefined) positiveTimeout(timeoutMs);
      const remaining = Math.min(this.deadlineAt - performance.now(), timeoutMs ?? Infinity);
      const cancelled = new Promise((_, reject) => {
        onAbort = () => reject(this.signal.reason);
        this.signal.addEventListener('abort', onAbort, { once: true });
        timer = setTimeout(() => this.controller.abort(this.error('TOOL_DEADLINE')), remaining);
      });
      const work = Promise.resolve().then(() => { this.check(); return operation(); });
      const value = await Promise.race([work, cancelled]);
      this.check(); status = 'ok'; return value;
    } catch (error) {
      status = this.signal.aborted ? 'cancelled_or_deadline' : 'error'; throw error;
    } finally {
      clearTimeout(timer); if (onAbort) this.signal.removeEventListener('abort', onAbort);
      this.record(phase, status, started);
    }
  }
  record(phase, status, started) {
    // Telemetry must never change tool behavior; never serialize errors or payloads.
    try { this.emit({ version: 1, call_id: this.id, invocation_sha256: this.invocationHash, method: this.method,
      phase, status, at_ms: Date.now(), duration_ms: Math.max(0, performance.now() - started),
      remaining_ms: Math.max(0, this.deadlineAt - performance.now()), action_dispatched: this.dispatched }); } catch {}
  }
  close() { this.external?.removeEventListener('abort', this.abort); }
}
