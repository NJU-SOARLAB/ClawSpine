/** Bounded, metadata-only stderr capture; diagnostic telemetry is not attestation. */
import { PHASE_PREFIX } from './io-deadline.mjs';
const phaseNames = ['queue','body_rpc','attachment_goal','attachment_rgb','attachment_depth','depth_consumer','memory_ingest'];
export function createPhaseCapture(limit = 2048) {
  const events = []; let tail = '', dropped = 0, malformed = 0;
  return {
    push(chunk) {
      tail += chunk.toString('utf8');
      let end;
      while ((end = tail.indexOf('\n')) >= 0) {
        const line = tail.slice(0, end); tail = tail.slice(end + 1);
        const index = line.indexOf(PHASE_PREFIX); if (index < 0) continue;
        if (line.length > 2048) { malformed++; continue; }
        try {
          const e = JSON.parse(line.slice(index + PHASE_PREFIX.length));
          if (e.version !== 1 || !/^[0-9a-f-]{36}$/.test(e.call_id) ||
            !(e.invocation_sha256 === null || /^[0-9a-f]{64}$/.test(e.invocation_sha256)) ||
            !['observe','status','act','answer','unknown'].includes(e.method) ||
            !phaseNames.includes(e.phase) || !['started','ok','error','cancelled_or_deadline'].includes(e.status) ||
            !['at_ms','duration_ms','remaining_ms'].every(k => Number.isFinite(e[k]) && e[k] >= 0) ||
            typeof e.action_dispatched !== 'boolean') throw new Error();
          if (events.length >= limit) { dropped++; continue; }
          // Reconstruct allowlist: never retain arbitrary extra keys from process output.
          events.push(Object.fromEntries(['version','call_id','invocation_sha256','method','phase','status','at_ms','duration_ms','remaining_ms','action_dispatched'].map(k => [k,e[k]])));
        } catch { malformed++; }
      }
      if (tail.length > 4096) { tail = ''; malformed++; }
    },
    finish() { return { events, dropped, malformed, incomplete_tail: tail.includes(PHASE_PREFIX),
      provenance: 'unvalidated_process_stderr_metadata', health_verdict: 'UNKNOWN' }; },
  };
}
