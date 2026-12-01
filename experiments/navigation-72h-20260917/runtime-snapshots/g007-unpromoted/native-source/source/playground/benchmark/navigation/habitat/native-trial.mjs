/** Outer native task dispatcher. No navigation action, solution, or model loop. */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
export const EXACT_MODELS = ['qwen3.8-flash', 'deepseek-v4.1-flash'];
export const CONTINUATION_LIMIT = 2;
export const CONTINUATION_MESSAGE = 'Continue the same navigation task using your native tools and current observations. A progress statement does not execute an action. Choose your own next action, or use native STOP if you judge the task complete. The existing time and action budgets still apply.';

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

export function nativeTurnEnd(snapshot, requestId) {
  const events = (snapshot?.records ?? []).map(r => r.event).filter(Boolean);
  const user = events.find(e => e.type === 'user/message' && e.data?.source?.rpcId === requestId);
  let start = user && events.filter(e => e.type === 'turn/start' && e.seq < user.seq).at(-1);
  let consumedSeq = user?.seq;
  // Pre-step failures may consume inbox input before appending user/message.
  // Replay the native queue splice to bind removal to this exact RPC, rather
  // than accepting an unrelated historical turn/end.
  if (!user) {
    const pending = []; let currentStart;
    for (const event of events) {
      if (event.type === 'turn/start') currentStart = event;
      if (event.type === 'turn/end') currentStart = undefined;
      const d = event.data;
      if (event.type !== 'agent/inbox/spliced' || d?.target !== 'next-turn') continue;
      if (!Number.isSafeInteger(d.start) || d.start < 0 || d.start > pending.length ||
          !Number.isSafeInteger(d.removedCount ?? 0) || (d.removedCount ?? 0) < 0 ||
          d.start + (d.removedCount ?? 0) > pending.length || !Array.isArray(d.inserted)) return undefined;
      const removed = pending.splice(d.start, d.removedCount ?? 0, ...d.inserted);
      if (removed.some(message => message.source?.rpcId === requestId) && currentStart) {
        start = currentStart; consumedSeq = event.seq; break;
      }
    }
  }
  if (!Number.isSafeInteger(start?.data?.turn) || !Number.isSafeInteger(consumedSeq)) return undefined;
  return events.find(e => e.type === 'turn/end' && e.data?.turn === start.data.turn && e.seq > consumedSeq);
}
export function nativeTurnEnded(snapshot, requestId) { return Boolean(nativeTurnEnd(snapshot, requestId)); }

/** Dependency seams are transport-only, permitting offline lifecycle tests.
 * The production carriers are DSH create/selectModel/prompt and Habitat sockets.
 * GOAT delivery follows capture/plan.md §9: newly active original goals arrive
 * as subsequent native user messages. Session, memory, wall and primitive clocks
 * are never reset. Image targets stay in the current public observation tool.
 */
export async function dispatchNativeTrial({ trial, instructions, sessionId, client, admin, body,
  initialGoal, now = () => Number(process.hrtime.bigint() / 1000000n), sleep = delay,
  signal, onSnapshot = async () => {}, onIngress = async () => {} }) {
  if (sha256(instructions) !== trial.prompt_sha256) throw new Error('LOADED_PROMPT_HASH_MISMATCH');
  const delivered = [], ingress = []; let snapshot, status, active, terminalReason = 'model_incomplete';
  let continuations = 0;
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
      status = await body.request('status');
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
      if (nativeTurnEnded(snapshot, active)) {
        // Continue only a normally completed native turn in this R2R DEV policy.
        // No restart on cancellation, errors, missing reasons, or exhausted caps.
        const end = nativeTurnEnd(snapshot, active);
        const capped = Number.isSafeInteger(status.max_primitive_steps) && status.max_primitive_steps > 0
          && status.primitive_steps >= status.max_primitive_steps;
        if (trial.suite !== 'r2r_ce' || trial.cohort !== 'dev' || end?.data?.reason?.kind !== 'completed'
            || continuations >= CONTINUATION_LIMIT || capped
            || now() - admittedAt >= trial.wall_seconds * 1000) { terminalReason = 'model_incomplete'; break; }
        signal?.throwIfAborted();
        const previousRequest = active;
        const accepted = await client.prompt(sessionId, CONTINUATION_MESSAGE, { mode: 'queue', signal });
        if (!accepted.requestId || accepted.requestId === previousRequest) throw new Error('CONTINUATION_REQUEST_ID_INVALID');
        active = accepted.requestId; continuations++;
        const receipt = { source: 'bounded-native-turn-continuation', continuation_index: continuations,
          previous_request_id: previousRequest, request_id: active, prompt_sha256: sha256(CONTINUATION_MESSAGE),
          prompt_bytes: Buffer.byteLength(CONTINUATION_MESSAGE), admitted_elapsed_ms: now() - admittedAt };
        ingress.push(receipt); await onIngress(receipt);
      }
      await sleep(500);
    }
    if (now() - admittedAt >= trial.wall_seconds * 1000) terminalReason = 'timeout';
    return { status: terminalReason, native_snapshot: snapshot, ingress, delivered_subgoals: delivered.length,
      continuation_count: continuations, continuation_limit: CONTINUATION_LIMIT, subgoal_denominator: trial.subgoal_count, body_status: status, elapsed_ms: now() - started,
      prompt_sha256: sha256(instructions), session_id: sessionId };
  } finally {
    // Cancellation is independent of whether the model produced text or a STOP.
    // It is not a claim of physical release; the private body receipt is required.
    await client.cancel(sessionId).catch(() => {});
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
