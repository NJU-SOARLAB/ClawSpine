import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchNativeTrial, goalMessage, ingressMessage, nativeTurnEnded, sha256, validateLaunch, IMMUTABLE_DEADLINE } from './native-trial.mjs';
import { createTrialProxy } from './trial-proxy.mjs';

const instructions = 'Frozen instructions with no task answer.';
const base = { model: 'qwen3.8-flash', cohort: 'dev', suite: 'r2r_ce', mode: 'unscored_authoring', scored: false,
  deadline: IMMUTABLE_DEADLINE, wall_seconds: 600, startup_seconds: 120, cleanup_seconds: 30,
  subgoal_count: 1, prompt_sha256: sha256(instructions) };
const snap = (requestId, ended = false) => ({ records: [
  { event: { type: 'turn/start', seq: 1, data: { turn: 5 } } },
  { event: { type: 'user/message', seq: 2, data: { source: { rpcId: requestId } } } },
  ...(ended ? [{ event: { type: 'turn/end', seq: 3, data: { turn: 5 } } }] : []),
] });

test('only the original current goal is projected, never hidden coordinates or answers', () => {
  const goal = { kind: 'instruction', text: '沿走廊到厨房。', answer: 'hidden', position: [1, 2, 3], future: 'secret' };
  assert.equal(goalMessage(goal), goal.text);
  const text = ingressMessage(instructions, goal);
  assert.ok(text.endsWith(goal.text)); assert.ok(!text.includes('secret')); assert.ok(!text.includes('hidden'));
  assert.throws(() => goalMessage({ kind: 'oracle', text: 'x' }), /CURRENT_PUBLIC_GOAL_REQUIRED/);
});

test('scheduler, immutable deadline and full suite budgets fail closed', () => {
  const now = Date.parse('2026-09-18T00:00:00Z');
  const env = { NAVIGATION_SCHEDULER_JOB_ID: 'synthetic-job', NAVIGATION_JOB_DEADLINE: '2026-09-18T02:00:00Z' };
  assert.equal(validateLaunch(base, env, now).totalMs, 750000);
  assert.throws(() => validateLaunch(base, {}, now), /SCHEDULED_WORKER_REQUIRED/);
  assert.throws(() => validateLaunch({ ...base, wall_seconds: 10 }, env, now), /FROZEN_WALL/);
  assert.throws(() => validateLaunch(base, { ...env, NAVIGATION_JOB_DEADLINE: '2026-09-18T00:05:00Z' }, now), /INSUFFICIENT/);
  assert.throws(() => validateLaunch({ ...base, cohort: 'holdout' }, env, now), /TRIAL_SCOPE/);
  assert.throws(() => validateLaunch({ ...base, scored: true }, env, now), /TRIAL_MODE/);
});

test('turn completion matches the actual native containing turn', () => {
  assert.equal(nativeTurnEnded(snap('r', true), 'r'), true);
  const wrong = snap('r', true); wrong.records.at(-1).event.data.turn = 4;
  assert.equal(nativeTurnEnded(wrong, 'r'), false);
  assert.equal(nativeTurnEnded(snap('other', true), 'r'), false);
});

function carriers({ statuses, goals = [], ended = false }) {
  const calls = [], prompts = []; let statusIndex = 0, goalIndex = 0, requestId;
  const admin = { request: async method => { calls.push(['admin', method]); return {}; } };
  const body = { request: async method => {
    calls.push(['body', method]);
    if (method === 'status') return statuses[Math.min(statusIndex++, statuses.length - 1)];
    if (method === 'observe') return { public_goal: goals[Math.min(goalIndex++, goals.length - 1)] };
    throw new Error('OUTER_DISPATCH_MUST_NOT_ACT');
  } };
  const client = { prompt: async (session, text) => { prompts.push({ session, text }); requestId = 'r' + prompts.length; return { requestId }; },
    snapshot: async () => snap(requestId, ended), cancel: async () => { calls.push(['native', 'cancel']); } };
  return { admin, body, client, calls, prompts };
}

test('ordinary native original-goal ingress completes only on factual body terminal', async () => {
  const c = carriers({ statuses: [{ terminal: 'stopped' }] });
  let cleanup;
  const result = await dispatchNativeTrial({ trial: base, instructions, sessionId: 'same-session', ...c,
    initialGoal: { kind: 'instruction', text: 'Original route.' }, onBeforeCancel: async entry => {
      cleanup = entry;c.calls.push(['transport', 'beginCleanup']);
      assert.equal(c.calls.some(([, method]) => method === 'cancel'), false);
    } });
  assert.equal(result.status, 'completed');
  assert.equal(c.prompts.length, 1); assert.ok(c.prompts[0].text.endsWith('Original route.'));
  assert.equal(c.calls.filter(([kind, method]) => kind === 'admin' && method === 'admit').length, 1);
  assert.ok(c.calls.every(([, method]) => !['act', 'answer', 'reset'].includes(method)));
  assert.equal(c.calls.at(-1)[1], 'cancel');
  assert.equal(c.calls.at(-2)[1], 'beginCleanup');
  assert.equal(cleanup.reason, 'trial_cleanup');
  assert.equal(cleanup.terminal.status, 'completed');
  assert.equal(cleanup.terminal.body_terminal, 'stopped');
});

test('a failed status poll cancels without inventing a terminal witness', async () => {
  const c = carriers({statuses: []});let cleanup;
  c.body.request = async () => { throw new Error('HABITAT_INCOMPLETE_RESPONSE'); };
  await assert.rejects(dispatchNativeTrial({trial: base, instructions, sessionId: 's', ...c,
    initialGoal: {kind: 'instruction', text: 'Original route.'},
    onBeforeCancel: async entry => {cleanup = entry;c.calls.push(['transport', 'beginCleanup']);}}), /HABITAT_INCOMPLETE_RESPONSE/);
  assert.equal(cleanup.terminal, null);
  assert.deepEqual(c.calls.slice(-2), [['transport','beginCleanup'], ['native','cancel']]);
});

test('native text completion without terminal is retained as model incomplete', async () => {
  const c = carriers({ statuses: [{ terminal: null }], ended: true });
  const result = await dispatchNativeTrial({ trial: base, instructions, sessionId: 's', ...c,
    initialGoal: { kind: 'instruction', text: 'Original task.' } });
  assert.equal(result.status, 'model_incomplete');
});

test('GOAT sends only newly current original goals in the SAME native session', async () => {
  const goal = i => ({ kind: 'description', text: `Original goal ${i}`, subgoal_index: i, subgoal_count: 2 });
  const c = carriers({ statuses: [{ terminal: null }, { terminal: 'environment_terminal' }], goals: [goal(0), goal(1)] });
  const result = await dispatchNativeTrial({ trial: { ...base, suite: 'goat_bench', wall_seconds: 1800, subgoal_count: 2 },
    instructions, sessionId: 'persistent-goat', ...c, sleep: async () => {} });
  assert.equal(result.delivered_subgoals, 2); assert.equal(result.subgoal_denominator, 2);
  assert.equal(c.prompts.length, 2); assert.equal(c.prompts[1].text, 'Original goal 1');
  assert.ok(!c.prompts[0].text.includes('Original goal 1'));
  assert.ok(c.prompts.every(p => p.session === 'persistent-goat'));
  assert.equal(c.calls.filter(([kind, method]) => kind === 'admin' && method === 'admit').length, 1);
});

test('GOAT skipped message and modified prompt are integrity failures, never shortened successes', async () => {
  const c = carriers({ statuses: [{ terminal: 'environment_terminal' }], goals: [{ kind: 'object', category: 'chair', subgoal_index: 0, subgoal_count: 2 }] });
  await assert.rejects(dispatchNativeTrial({ trial: { ...base, suite: 'goat_bench', subgoal_count: 2 },
    instructions, sessionId: 's', ...c }), /GOAT_SUBGOAL_MESSAGE_DELIVERY_INCOMPLETE/);
  await assert.rejects(dispatchNativeTrial({ trial: base, instructions: 'Changed', sessionId: 's', ...c }), /LOADED_PROMPT_HASH_MISMATCH/);
});

test('GOAT primitive exhaustion retains incomplete sequence without a false transport failure', async () => {
  const c = carriers({ statuses: [{ terminal: 'environment_terminal', primitive_steps: 5000, max_primitive_steps: 5000 }],
    goals: [{ kind: 'object', category: 'chair', subgoal_index: 0, subgoal_count: 3 }] });
  const result = await dispatchNativeTrial({ trial: { ...base, suite: 'goat_bench', wall_seconds: 1800, subgoal_count: 3 },
    instructions, sessionId: 's', ...c });
  assert.equal(result.status, 'completed'); // Dispatch lifecycle only; private success remains separate.
  assert.equal(result.delivered_subgoals, 1);
  assert.equal(result.subgoal_denominator, 3);
  assert.equal(c.prompts.length, 1);
  assert.equal(c.calls.at(-1)[1], 'cancel');
});

test('wall time cancels without reset or action and keeps all subgoals', async () => {
  const c = carriers({ statuses: [{ terminal: null }] }); let time = 0;
  const result = await dispatchNativeTrial({ trial: base, instructions, sessionId: 's', ...c,
    initialGoal: { kind: 'instruction', text: 'Original task.' }, now: () => time, sleep: async () => { time += 600000; } });
  assert.equal(result.status, 'timeout'); assert.equal(result.subgoal_denominator, 1);
  assert.equal(c.calls.at(-1)[1], 'cancel');
});

test('fixed-model proxy rejects helper generation before upstream and preserves unknown usage', async () => {
  let upstream = 0;
  const gateway = await createTrialProxy({ model: base.model, credential: 'test-local', instructions, upstreamKey: 'test-only',
    fetchImpl: async () => { upstream++; return new Response('data: {"id":"fixture","model":"qwen3.8-flash"}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }); } });
  try {
    const request = async model => fetch(gateway.baseURL + '/chat/completions', { method: 'POST',
      headers: { authorization: 'Bearer test-local' }, body: JSON.stringify({ model, temperature: 0, enable_thinking: false, max_tokens: 8192,
        stream: true, messages: [{ role: 'user', content: instructions + '\nOriginal task' }] }) });
    const rejected = await request('deepseek-v4.1-flash'); assert.equal(rejected.status, 400); await rejected.text();
    assert.equal(upstream, 0);
    const accepted = await request(base.model); assert.equal(accepted.status, 200); await accepted.text();
    assert.equal(upstream, 1); assert.equal(gateway.wire[0].usage, null);
    assert.equal(gateway.wire[0].candidate_instructions_present, true);
    assert.equal(gateway.wire[0].response_model, base.model);
    assert.ok(!JSON.stringify(gateway.wire).includes('Original task'));
  } finally { await gateway.close(); }
});

test('CLI import graph reaches argument validation without circular-await exit13', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./native-trial.mjs', import.meta.url))], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NATIVE_TRIAL_ENTRY_FAILED/);
  assert.doesNotMatch(result.stderr, /unsettled top-level await/);
});

test('official DeepSeek route preserves actual model and translates thinking without leaking credentials', async () => {
  let sent;
  const gateway = await createTrialProxy({ model: 'deepseek-flash', credential: 'fixture-local', instructions, upstreamKey: 'fixture-upstream',
    fetchImpl: async (url, options) => { sent = { url, body: JSON.parse(options.body) }; return Response.json({id:'fixture',model:'deepseek-flash',usage:{prompt_tokens:12,completion_tokens:3}}); } });
  try {
    const response = await fetch(gateway.baseURL + '/chat/completions', {method:'POST',headers:{authorization:'Bearer fixture-local'},
      body:JSON.stringify({model:'deepseek-flash',temperature:0,enable_thinking:false,max_tokens:8192,messages:[{role:'user',content:instructions}]})});
    assert.equal(response.status,200);await response.json();
    assert.equal(sent.url,'https://api.deepseek.com/v1/chat/completions');
    assert.deepEqual(sent.body.thinking,{type:'disabled'});assert.equal(sent.body.enable_thinking,undefined);
    assert.equal(gateway.wire[0].provider,'deepseek-direct');assert.equal(gateway.wire[0].response_model,'deepseek-flash');
    assert(!JSON.stringify(gateway.wire).includes('fixture-upstream'));
  } finally {await gateway.close();}
});
