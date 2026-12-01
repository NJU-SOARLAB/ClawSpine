/** Outer native task dispatcher. No navigation action, solution, or model loop. */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const EXACT_MODELS = ['qwen3.8-flash', 'deepseek-v4.1-flash', 'deepseek-flash'];
export const IMMUTABLE_DEADLINE = '2026-09-20T18:30:02.152112+00:00';

/** A whitelist, never JSON.stringify(privateUnit). Original source text is verbatim. */
export function goalMessage(goal) {
  if (!goal || !['instruction', 'object', 'description', 'question', 'image'].includes(goal.kind)) throw new Error('CURRENT_PUBLIC_GOAL_REQUIRED');
  if (goal.kind === 'image') return 'Find the target shown in the current public goal image returned with your onboard observation.';
  const text = goal.kind === 'object' ? goal.category : goal.text;
  if (typeof text !== 'string' || !text.trim()) throw new Error('ORIGINAL_PUBLIC_GOAL_EMPTY');
  return goal.kind === 'object' ? `Find the following object category: ${text}` : text;
}

export function ingressMessage(instructions, goal) {
  if (typeof instructions !== 'string' || !instructions.trim()) throw new Error('CANDIDATE_INSTRUCTIONS_REQUIRED');
  return `${instructions}\n\nCurrent user task:\n${goalMessage(goal)}`;
}

export function validateLaunch(trial, env = process.env, now = Date.now()) {
  if (!env.NAVIGATION_SCHEDULER_JOB_ID) throw new Error('SCHEDULED_WORKER_REQUIRED');
  if (!EXACT_MODELS.includes(trial.model) || !['dev', 'selection'].includes(trial.cohort)) throw new Error('TRIAL_SCOPE_INVALID');
  if (trial.deadline !== IMMUTABLE_DEADLINE || !['scored', 'unscored_authoring'].includes(trial.mode)
      || trial.scored !== (trial.mode === 'scored')) throw new Error('TRIAL_MODE_OR_DEADLINE_INVALID');
  if (!Number.isSafeInteger(trial.wall_seconds) || trial.wall_seconds !== (trial.suite === 'goat_bench' ? 1800 : 600)
      || trial.startup_seconds !== 120 || trial.cleanup_seconds !== 30) throw new Error('FROZEN_WALL_BUDGET_REQUIRED');
  const jobDeadline = Date.parse(env.NAVIGATION_JOB_DEADLINE ?? '');
  const hardEnd = Math.min(jobDeadline, Date.parse(trial.deadline));
  const totalMs = (trial.wall_seconds + trial.startup_seconds + trial.cleanup_seconds) * 1000;
  if (!Number.isFinite(jobDeadline) || jobDeadline > Date.parse(trial.deadline) || now + totalMs > hardEnd) throw new Error('INSUFFICIENT_BOUNDED_JOB_TIME');
  return { hardEnd, totalMs };
}

export function nativeTurnOutcome(snapshot, requestId) {
  const events = (snapshot?.records ?? []).map(r => r.event).filter(Boolean);
  const user = events.find(e => e.type === 'user/message' && e.data?.source?.rpcId === requestId);
  const start = user && events.filter(e => e.type === 'turn/start' && e.seq < user.seq).at(-1);
  const end = user && Number.isSafeInteger(start?.data?.turn) && events.find(e =>
    e.type === 'turn/end' && e.data?.turn === start.data.turn && e.seq > user.seq);
  if (!end) return null;
  const reason = end.data?.reason ?? {};
  const error = reason.error ?? reason.failure;
  // trial-proxy uses this exact sentinel when the frozen call allowance is
  // exhausted. The SDK maps its HTTP 429 to RATE_LIMIT, but no provider call
  // was made. Preserve the task-limit outcome instead of claiming an outage.
  if (error?.message === '429 MODEL_CALL_LIMIT') return {status:'model_incomplete',domain:'task_limit',
    code:'MODEL_CALL_LIMIT',message:error.message,retry_safe:false};
  if (reason.kind === 'error' || error) return {status:'infra_failure',domain:'provider_or_runtime',
    code:error?.code || 'NATIVE_TURN_ERROR',message:error?.message,retry_safe:false};
  if (['cancelled','canceled','abort','aborted'].includes(reason.kind)) return {status:'cancelled',domain:'cancellation',retry_safe:false};
  return {status:'model_incomplete',domain:'actor',code:'ACTOR_ENDED_WITHOUT_STOP',retry_safe:false};
}
export const nativeTurnEnded = (snapshot, requestId) => nativeTurnOutcome(snapshot, requestId) !== null;

/** Dependency seams are transport-only, permitting offline lifecycle tests.
 * The production carriers are DSH create/selectModel/prompt and Habitat sockets.
 * GOAT delivery follows capture/plan.md §9: newly active original goals arrive
 * as subsequent native user messages. Session, memory, wall and primitive clocks
 * are never reset. Image targets stay in the current public observation tool.
 */
export async function dispatchNativeTrial({ trial, instructions, sessionId, client, admin, body,
  initialGoal, now = () => Number(process.hrtime.bigint() / 1000000n), sleep = delay,
  signal, onSnapshot = async () => {}, onIngress = async () => {}, onBeforeCancel = async () => {} }) {
  if (sha256(instructions) !== trial.prompt_sha256) throw new Error('LOADED_PROMPT_HASH_MISMATCH');
  const delivered = [], ingress = []; let snapshot, status, active, terminalReason = 'model_incomplete', terminalEvidence, observedTerminal;
  const started = now();
  await admin.request('admit');
  const admittedAt = now();
  const sendGoal = async (goal, first = false) => {
    const index = trial.suite === 'goat_bench' ? goal.subgoal_index : 0;
    if (!Number.isSafeInteger(index) || index !== delivered.length ||
        (trial.suite === 'goat_bench' && goal.subgoal_count !== trial.subgoal_count)) throw new Error('GOAT_GOAL_ORDER_OR_DENOMINATOR_CHANGED');
    const text = first ? ingressMessage(instructions, goal) : goalMessage(goal);
    const accepted = await client.prompt(sessionId, text, { mode: 'queue', signal });
    active = accepted.requestId;
    delivered.push(index);
    const receipt = { subgoal_index: index, request_id: active, prompt_sha256: sha256(text),
      prompt_bytes: Buffer.byteLength(text), original_goal_sha256: sha256(goalMessage(goal)),
      admitted_elapsed_ms: now() - admittedAt, source: 'native-session-user-prompt' };
    ingress.push(receipt); await onIngress(receipt);
  };
  try {
    let goal = initialGoal;
    if (!goal) goal = (await body.request('observe')).public_goal;
    await sendGoal(goal, true);
    while (now() - admittedAt < trial.wall_seconds * 1000) {
      signal?.throwIfAborted();
      try { status = await body.request('status'); }
      catch (error) {error.navigationFailurePhase='body_status_poll';throw error;}
      snapshot = await client.snapshot(sessionId, { maxMessages: 10000, signal });
      await onSnapshot(snapshot);
      if (status.terminal) {
        // The simulator also sets episode_over at its primitive cap. That is an
        // ordinary incomplete task, not evidence that the carrier skipped a goal.
        const primitiveBudgetExhausted = Number.isSafeInteger(status.max_primitive_steps)
          && status.max_primitive_steps > 0 && status.primitive_steps >= status.max_primitive_steps;
        if (trial.suite === 'goat_bench' && status.terminal === 'environment_terminal'
            && delivered.length !== trial.subgoal_count && !primitiveBudgetExhausted)
          throw new Error('GOAT_SUBGOAL_MESSAGE_DELIVERY_INCOMPLETE');
        terminalReason = status.terminal === 'timeout' ? 'timeout' : 'completed';
        break;
      }
      if (trial.suite === 'goat_bench') {
        const current = (await body.request('observe')).public_goal;
        if (current.kind !== 'complete' && current.subgoal_index >= delivered.length) await sendGoal(current);
      }
      terminalEvidence = nativeTurnOutcome(snapshot, active);
      if (terminalEvidence) { terminalReason = terminalEvidence.status; break; }
      await sleep(500);
    }
    if (now() - admittedAt >= trial.wall_seconds * 1000) terminalReason = 'timeout';
    observedTerminal = {status: terminalReason, domain: terminalEvidence?.domain ?? (terminalReason === 'timeout' ? 'task_limit' : 'body'),
      body_terminal: status?.terminal ?? null, observed_at: new Date().toISOString()};
    return { status: terminalReason, terminal_evidence:terminalEvidence ?? {status:terminalReason,domain:terminalReason==='timeout'?'task_limit':'body',retry_safe:false}, native_snapshot: snapshot, ingress, delivered_subgoals: delivered.length,
      subgoal_denominator: trial.subgoal_count, body_status: status, elapsed_ms: now() - started,
      prompt_sha256: sha256(instructions), session_id: sessionId };
  } finally {
    // Cancellation is independent of whether the model produced text or a STOP.
    // It is not a claim of physical release; the private body receipt is required.
    // Notify the transport before the FIRST cancellation, not merely the
    // worker's later cleanup. Preserve the terminal witness independently of
    // whether the cancelled request had received response headers or bytes.
    try {
      await onBeforeCancel({source: 'native_dispatch_finally', reason: signal?.aborted ? 'outer_stop' : 'trial_cleanup',
        before_cancel_at: new Date().toISOString(), terminal: observedTerminal ?? null});
    } finally {
      await client.cancel(sessionId).catch(() => {});
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Finish evaluating this library before its worker imports these exports.
  // Awaiting the worker import here forms an ESM evaluation deadlock.
  void import('./trial-worker.mjs').then(({ runWorker }) => runWorker(process.argv.slice(2)))
    .catch(error => {
      console.error('NATIVE_TRIAL_ENTRY_FAILED', /^[A-Z_0-9]+$/.test(error.message ?? '') ? error.message : error.name);
      process.exitCode = 1;
    });
}
