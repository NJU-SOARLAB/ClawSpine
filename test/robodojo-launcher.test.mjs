import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDojoOptions, dojoPatch, evaluateDojo } from '../scripts/launch_dsh_robodojo.mjs';

const require = createRequire(new URL('../packages/dsh-bundle/package.json', import.meta.url));
const { parseDocument } = require('yaml');
const selection = { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' };

test('task selection accepts upstream configuration names without a scene-specific allowlist', () => {
  const cfg = parseDojoOptions(['--task', 'future_upstream_task_randomized', '--seed', '2', '--layout', '49',
    '--record-ui', '--evaluate', '--wall-seconds', '300', '--no-open']);
  assert.equal(cfg.task, 'future_upstream_task_randomized');
  assert.equal(cfg.layout, 49);
  assert.equal(cfg.seed, 2);
  assert.equal(cfg.recordUi, true);
  assert.equal(cfg.evaluate, true);
  assert.equal(cfg.browserOpen, 'never');
  assert.equal(new Set([cfg.port, cfg.backendPort, cfg.policyPort]).size, 3);
  assert.equal(parseDojoOptions(['--task', 'push_T']).task, 'push_T');
  for (const task of ['../stack_bowls', '/tmp/task', 'task.yaml', 'stack_bowls;touch marker']) {
    assert.throws(() => parseDojoOptions(['--task', task]), /official task configuration/);
  }
});

test('launcher rejects colliding/invalid ports and ambiguous or invalid experiment options', () => {
  for (const args of [
    ['--port', '80'], ['--backend-port', '65536'], ['--policy-port', 'NaN'], ['--port', '8891.5'],
    ['--backend-port', '8891'], ['--port', '28582'], ['--port', '8892', '--port', '8893'],
    ['--seed', '3'], ['--layout', '-1'], ['--layout', '0.5'], ['--wall-seconds', '0'],
    ['--open', '--no-open'], ['--task'], ['--unknown', '1'], ['--gpu', '0,1'],
  ]) assert.throws(() => parseDojoOptions(args), args.join(' '));
});

test('native patch carries inherited selection and actor access without judge or provider overrides', () => {
  const patch = dojoPatch({ workspace: '/run/agent-workspace', pluginPath: '/run/integration/dsh-plugin.mjs',
    tokenFile: '/run/actor-auth/token', backendPort: 28581, robotId: 'dual-x5-dojo', sessionId: 'native-session',
    selection, settingsPath: '/run/settings/native.json', adminTokenFile: '/private/judge-secret-token',
    privateGoal: 'unpublished target poses' });
  const doc = parseDocument(patch, { customTags: [] });
  assert.equal(doc.errors.length, 0);
  const rows = doc.toJS();
  assert.deepEqual(rows.find(row => row.id === 'agent-default-model').config, selection);
  assert.equal(rows.some(row => row.id === 'llm-deepseek'), false, 'provider thinking configuration must remain inherited');
  const inserted = rows.flatMap(row => row.insert ?? []);
  assert.deepEqual(inserted.map(row => row.name), [
    '@clawspine/dsh-runtime/native', '/run/integration/dsh-plugin.mjs', '@clawspine/dsh-ui',
  ]);
  assert.equal(inserted[0].config.defaultSessionId, 'native-session');
  assert.equal(inserted[0].config.workspace, '/run/agent-workspace');
  assert.equal(inserted[1].config.tokenFile, '/run/actor-auth/token');
  assert.equal(inserted[1].config.baseURL, 'http://127.0.0.1:28581');
  assert.doesNotMatch(patch, /judge-secret-token|unpublished target poses|adminTokenFile|platform-g1|hr-manipulation/);
});

function evaluationFixture(t, { interrupt = false, verdict = false } = {}) {
  const runDir = mkdtempSync(join(tmpdir(), 'clawspine-dojo-evaluation-'));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const abort = new AbortController(), calls = [], prompts = [];
  let snapshot = { header: { id: 'root' }, cursor: 0, records: [] };
  const event = (seq, type, data) => ({ event: { seq, type, data } });
  const client = {
    async sessions() { return { items: [{ sessionId: 'root', running: false }] }; },
    async subagents() { return { entries: [] }; },
    async snapshot(id) { assert.equal(id, 'root'); return snapshot; },
    async prompt(id, message, options) {
      assert.equal(id, 'root');
      prompts.push({ message, options });
      snapshot = { header: { id }, cursor: 4, records: [
        event(1, 'turn/start', { turn: 1 }),
        event(2, 'user/message', { source: { kind: 'user', rpcId: options.requestId }, content: [{ type: 'text', text: message }] }),
        event(3, 'assistant/message', { turn: 1, step: 1, message: { source: { kind: 'model', ...selection }, content: [{ type: 'text', text: 'Task remains incomplete.' }] } }),
        ...(!interrupt ? [event(4, 'turn/end', { turn: 1 })] : []),
      ] };
      if (interrupt) abort.abort(new Error('Fixture operator stop'));
      return { accepted: true };
    },
    async cancel(id) { calls.push({ method: 'native-cancel', id }); return { accepted: true }; },
  };
  const guardedClient = new Proxy(client, { get(target, property) {
    if (!(property in target)) throw new Error('Outer dispatcher attempted unlisted native method: ' + String(property));
    return target[property];
  } });
  const api = async (path, body, admin = false) => {
    calls.push({ path, body, admin });
    if (path === '/stop' && !admin) return { stopped: true, resourcesReleased: true };
    if (path === '/finish' && admin) {
      mkdirSync(join(runDir, 'physical'), { recursive: true });
      writeFileSync(join(runDir, 'physical/result.json'), JSON.stringify({ finalized: true, taskSuccess: verdict, privateGoal: 'PRIVATE_JUDGE_CANARY' }));
      return { accepted: true, taskSuccess: true }; // An acknowledgement must never override the actual judge.
    }
    throw new Error('Outer dispatcher attempted robot action or private observation: ' + path);
  };
  return { runDir, signal: abort.signal, client: guardedClient, api, calls, prompts };
}

test('evaluation submits one public natural goal and keeps the official judge outside the native model', async t => {
  const fixture = evaluationFixture(t);
  const instruction = 'Stack the bowls on the table.';
  const result = await evaluateDojo({ ...fixture, sessionId: 'root', selection, instruction, wallSeconds: 30 });
  assert.equal(fixture.prompts.length, 1);
  assert.deepEqual(fixture.prompts[0].message.split('\n'), [instruction,
    'The wall-clock budget for this attempt is 30 seconds. Stop at the deadline and report what actually happened.']);
  assert.doesNotMatch(fixture.prompts[0].message, /PRIVATE_JUDGE_CANARY|joint|waypoint|pose|reward|score/);
  assert.deepEqual(fixture.calls.map(call => [call.path, call.admin]), [['/stop', false], ['/finish', true]]);
  assert.equal(result.nativeEvidence.modelConfirmed, true);
  assert.equal(result.nativeEvidence.rootToolCalls, 0);
  assert.equal(result.outerRobotActions, 0);
  assert.equal(result.denominator, 1);
  assert.equal(result.taskSuccess, false, 'a settled native turn is not successful stacking');
  assert.equal(result.timedOut, false);
  const persisted = JSON.parse(readFileSync(join(fixture.runDir, 'trial-result.json'), 'utf8'));
  assert.equal(persisted.requestId, fixture.prompts[0].options.requestId);
  assert.equal(persisted.taskSuccess, false);
  assert.ok(readdirSync(fixture.runDir).includes('native-session-root.json'));
});

test('interrupted evaluation cancels its native session, retains one admission and preserves an unknown verdict', async t => {
  const fixture = evaluationFixture(t, { interrupt: true, verdict: null });
  const result = await evaluateDojo({ ...fixture, sessionId: 'root', selection, instruction: 'Stack the bowls.', wallSeconds: 30 });
  assert.equal(fixture.prompts.length, 1);
  assert.equal(result.interrupted, true);
  assert.equal(result.taskSuccess, null);
  assert.equal(result.outerRobotActions, 0);
  assert.equal(fixture.calls.filter(call => call.method === 'native-cancel').length, 1);
  assert.deepEqual(fixture.calls.filter(call => call.path).map(call => call.path), ['/stop', '/finish']);
});

test('public exploration context is dispatched once and recorded separately from the official task', async t => {
  const taskContext = 'First explore your sensing and control capabilities, then try to complete the task.';
  const cfg = parseDojoOptions(['--evaluate', '--wall-seconds', '1800', '--reasoning-effort', 'xhigh', '--task-context', taskContext]);
  const fixture = evaluationFixture(t);
  const instruction = 'Stack the three bowls together.';
  const result = await evaluateDojo({ ...fixture, sessionId: 'root', selection, instruction,
    taskContext: cfg.taskContext, wallSeconds: cfg.wallSeconds });
  assert.equal(cfg.reasoningEffort, 'xhigh');
  assert.equal(fixture.prompts.length, 1);
  assert.equal(result.taskInstruction, instruction);
  assert.equal(result.taskContext, taskContext);
  assert.equal(result.wallSeconds, 1800);
  assert.equal(result.mission, `${instruction}\n${taskContext}\nThe wall-clock budget for this attempt is 1800 seconds. Stop at the deadline and report what actually happened.`);
  assert.equal(fixture.prompts[0].message, result.mission);
  assert.doesNotMatch(result.mission, /PRIVATE_JUDGE_CANARY/);
  const persisted = JSON.parse(readFileSync(join(fixture.runDir, 'experiment.json'), 'utf8'));
  assert.equal(persisted.taskInstruction, instruction);
  assert.equal(persisted.taskContext, taskContext);
  assert.equal(result.outerRobotActions, 0);
  assert.throws(() => parseDojoOptions(['--task-context', taskContext]), /requires --evaluate/);
  assert.throws(() => parseDojoOptions(['--evaluate', '--task-context', '  ']), /nonempty/);
});
