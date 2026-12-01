/** Outer receipt classification only. Never changes actions, metrics or trial limits. */
/** An unconsumed request cancelled after an observed terminal is not a response
 * from an unverified model. This exception needs positive lifecycle evidence;
 * missing model fields, generic disconnects and actual mismatches still fail.
 */
export function verifyModelBinding(receipt, {hardAborted = false} = {}) {
  const wire = receipt.wire ?? [], cancellation = receipt.native_cancellation;
  const terminalAt = Date.parse(cancellation?.terminal?.observed_at ?? '');
  const beforeCancelAt = Date.parse(cancellation?.before_cancel_at ?? '');
  const body = receipt.body_receipt;
  const controlledTerminal = !hardAborted && cancellation?.source === 'native_dispatch_finally'
    && cancellation.reason === 'trial_cleanup' && ['completed', 'model_incomplete', 'timeout'].includes(cancellation.terminal?.status)
    && cancellation.terminal.status === receipt.status
    && receipt.admitted === true && receipt.released === true && body?.admitted === true && body.released === true
    && body.unit_id === receipt.unit_id && body.suite === receipt.suite && !body.metric_error
    && ['stopped', 'answered', 'environment_terminal', 'step_limit', 'timeout', 'native_trial_end'].includes(body.status)
    && Number.isFinite(terminalAt) && Number.isFinite(beforeCancelAt) && beforeCancelAt >= terminalAt;
  const unobserved = [], mismatches = [], missing = [];
  let observedResponses = 0;
  for (const [index, row] of wire.entries()) {
    if (row.requested_model !== receipt.model || row.response_model != null && row.response_model !== receipt.model) {
      mismatches.push(index);continue;
    }
    if (row.http_status === 200 && row.response_model === receipt.model) { observedResponses++;continue; }
    if (row.http_status !== 200) continue; // Transport errors remain classified by the trial outcome.
    const cleanupAt = Date.parse(row.cleanup_started_at ?? ''), cancelledAt = Date.parse(row.cancelled_at ?? '');
    if (controlledTerminal && row.response_model == null && row.response_bytes === 0 && !row.completed_at
        && row.error === 'AbortError' && row.cancellation_reason === 'trial_cleanup'
        && Number.isFinite(cleanupAt) && Number.isFinite(cancelledAt)
        && cleanupAt >= beforeCancelAt && cancelledAt >= cleanupAt) unobserved.push(index);
    else missing.push(index);
  }
  return {version: 'terminal-cleanup-model-binding-v1',
    verified: observedResponses > 0 && mismatches.length === 0 && missing.length === 0,
    observed_response_count: observedResponses, controlled_unobserved_request_indices: unobserved,
    mismatched_request_indices: mismatches, missing_response_model_indices: missing,
    accounting: 'Unobserved cancelled responses retain their original unknown usage and raw cancellation cause'};
}

export function cleanWireCompletion(w) {
  if (w.cancellation_reason === 'upstream_timeout') return false;
  if (w.http_status === 200 && !w.error) return true;
  return (w.http_status === undefined || w.http_status === null || w.http_status === 200)
    && w.error === 'AbortError' && w.cancellation_reason === 'trial_cleanup'
    && typeof w.cancelled_at === 'string' && Number.isFinite(Date.parse(w.cancelled_at));
}
export function recoverFinalizedTimeout(receipt, {hardAborted = false} = {}) {
  const body = receipt.body_receipt;
  if (hardAborted || receipt.status !== 'infra_failure' || receipt.failure_phase !== 'body_status_poll'
      || receipt.error !== 'HABITAT_INCOMPLETE_RESPONSE'
      || body?.event !== 'final' || body.unit_id !== receipt.unit_id || body.suite !== receipt.suite
      || body.status !== 'timeout' || body.admitted !== true || body.released !== true
      || receipt.admitted !== true || receipt.released !== true
      || receipt.model_binding_verified !== true || receipt.prompt_wire_verified !== true
      || receipt.inputs_unchanged !== true || body.metric_error
      || !receipt.wire?.length || receipt.wire.some(w => !cleanWireCompletion(w))) return false;
  receipt.finalization_recovery = {
    version: 'body-timeout-race-v2', prior_status: receipt.status, prior_error: receipt.error,
    phase: receipt.failure_phase, evidence: 'matching_released_backend_timeout_final',
  };
  // Preserve error and release_error as diagnostic facts. Do not synthesize metrics.
  receipt.status = 'timeout';
  return true;
}
