import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { dispatchExperimentalTask, observeNativeUserTurn, parseSceneExperimentOptions, runSceneExperiment, sceneOnlyConfiguration, verifyExperimentInputs } from '../scripts/scene-bench/run-scene-experiment.mjs';

const goal = { id: 'door', mode: 'occurred', publicAnchor: '打开冰箱', predicate: { op: 'joint-range', jointPath: '/world/door', unit: 'rad', minimum: 0.5, maximum: 1.6 } };
const task = { id: 'case-01', missionText: '打开冰箱。', budget: { wallSeconds: 2, simulationSeconds: 2 }, initialConditions: { seed: 1101 } };
const state = { runId: 'backend-1', robotId: 'g1-sim', scene: { id: 'kitchen' } };
function snapshot(requestId, text, { user = true, ended = true } = {}) {
  return { header: { id: 'operator-session' }, records: user ? [
    { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
    { event: { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text }] } } },
    ...(ended ? [{ event: { type: 'turn/end', seq: 3, data: { turn: 1 } } }] : []),
  ] : [] };
}
function fakeTransport({ neverEnds = false, simBudget = false } = {}) {
  let time = 10000, submitted, count = 0, cancelled = false;
  const writes = new Map();
  const client = {
    agent: async () => ({ sessionId: 'operator-session', idleConversation: 'operator-command' }),
    prompt: async (_id, text, options) => { assert.equal(submitted, undefined, 'one native input only'); submitted = { text, requestId: options.requestId }; return { accepted: true, requestId: options.requestId }; },
    snapshot: async () => { count++; return snapshot(submitted.requestId, submitted.text, { user: count > 1, ended: !neverEnds || cancelled }); },
    agents: async () => ({ agents: [{ robotId: 'g1-sim', status: neverEnds && !cancelled ? 'running' : 'idle', activeRunId: neverEnds && !cancelled ? 'run' : null }] }),
    cancel: async () => { cancelled = true; return { accepted: true }; }, close() {},
  };
  return { client, readAudit: async () => ({ ...state, sceneId: 'kitchen', clock: { kind: 'linux-monotonic', clockId: 'clock-1', capturedMonotonicMs: time }, simTimeS: simBudget ? (time - 10000) / 100 : 0, execution: { status: 'idle' } }),
    persist: async (name, value) => { assert.equal(writes.has(name), false); writes.set(name, structuredClone(value)); },
    now: () => time, sleep: async ms => { time += ms; }, pollMs: 500, writes, calls: () => ({ count, submitted, cancelled }) };
}

test('prequeue idle cannot finish a task before its real native user turn appears', async () => {
  const mock = fakeTransport();
  const result = await dispatchExperimentalTask({ ...mock, task, state });
  assert.equal(mock.calls().count, 2);
  assert.equal(result.actualUserObserved, true); assert.equal(result.actualTurnSettled, true);
  assert.equal(result.endReason, 'actual-native-turn-settled-and-body-quiescent');
  assert.equal(result.cancellationRequested, false);
  assert.equal(mock.writes.get('trial-boundary.json').endMonotonicMs, result.endMonotonicMs);
  assert.equal(mock.calls().submitted.text, task.missionText);
});

test('a bounded never-ending native turn is cancelled exactly once, never retried', async () => {
  const mock = fakeTransport({ neverEnds: true });
  const result = await dispatchExperimentalTask({ ...mock, task, state });
  assert.equal(result.timedOut, true); assert.equal(result.endReason, 'task-wall-budget-exhausted');
  assert.equal(result.cancellationRequested, true); assert.equal(mock.calls().cancelled, true);
  assert.equal(result.postBoundaryDrainObserved, true);
  assert.equal(mock.writes.get('dispatch-start.json').requestId, mock.calls().submitted.requestId);
});

test('actual simulation budget also bounds a task even with wall time remaining', async () => {
  const mock = fakeTransport({ neverEnds: true, simBudget: true });
  const result = await dispatchExperimentalTask({ ...mock, task: { ...task, budget: { wallSeconds: 10, simulationSeconds: 1 } }, state });
  assert.equal(result.endReason, 'task-simulation-budget-exhausted');
  assert.equal(result.timedOut, true);
});

test('native correlation rejects wrong user text and does not dispatch a repair message', async () => {
  const mock = fakeTransport(); mock.client.snapshot = async () => snapshot(mock.calls().submitted.requestId, 'different user text');
  const result = await dispatchExperimentalTask({ ...mock, task, state });
  assert.equal(result.endReason, 'dispatch-or-observation-error');
  assert.match(result.error, /frozen task/); assert.equal(mock.calls().cancelled, true);
});

test('explicit native turn/end is required and extra user intervention is rejected', () => {
  assert.equal(observeNativeUserTurn(snapshot('rpc', 'task', { ended: false }), 'rpc').settled, false);
  const value = snapshot('rpc', 'task'); value.records.splice(2, 0, { event: { type: 'user/message', seq: 2.5, data: { source: { kind: 'user', rpcId: 'other' } } } });
  assert.throws(() => observeNativeUserTurn(value, 'rpc'), /Unlisted user/);
});

const options = { sceneUsd: '/tmp/local-scene/scene.usd', spawn: '2.5,-2,0,1.57', observerEye: '2,-5,3', observerTarget: '2,0,1', port: 37916, backendPort: 28561, policyPort: 28557, gpuWaitSeconds: 0 };
test('launcher receives only scene setup, including actual per-task spawn, not private goals', () => {
  const cfg = sceneOnlyConfiguration(options, { sceneId: 'kitchen', privateSecret: 'oracle' }, { ...task, goals: [goal], initialConditions: { seed: 1105, robotSpawn: [0.9, -2, 0, Math.PI / 2] } }, '/tmp/new-run');
  assert.equal(cfg.spawn, [0.9, -2, 0, Math.PI / 2].join(','));
  assert.equal(cfg.seed, 1105); assert.equal(cfg.skipBuild, true);
  assert.equal(JSON.stringify(cfg).includes('oracle'), false);
  assert.equal(JSON.stringify(cfg).includes('打开冰箱'), false);
  assert.equal(JSON.stringify(cfg).includes('joint-range'), false);
});

test('fixed input verification catches edits, additions and deletions', async () => {
  const frozen = { hashes: { one: { sha256: 'a' }, two: { sha256: 'b' } } };
  assert.equal((await verifyExperimentInputs(frozen, async () => structuredClone(frozen))).valid, true);
  const changed = await verifyExperimentInputs(frozen, async () => ({ hashes: { one: { sha256: 'c' }, three: { sha256: 'd' } } }));
  assert.deepEqual(changed.changed, ['one', 'two', 'three']);
});

test('CLI preserves exact ten-case workflow and rejects evaluator/model data as simulator options', () => {
  const parsed = parseSceneExperimentOptions(['--manifest', '/tmp/private.json', '--scene-usd', options.sceneUsd, '--spawn', options.spawn, '--observer-eye', options.observerEye, '--observer-target', options.observerTarget, '--output-dir', '/tmp/new-output', '--skip-build']);
  assert.equal(parsed.manifestPath, '/tmp/private.json');
  assert.throws(() => parseSceneExperimentOptions(['--task-id', 'easy-only']), /Invalid experiment/);
});

test('full offline orchestration launches ten fresh instances, audits only after cleanup and retains denominator', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'clawspine-runner-unit-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const sceneUsd = join(temporary, 'scene.usd'); await writeFile(sceneUsd, 'synthetic unit fixture, no USD loaded');
  const sceneSourceSha256 = createHash('sha256').update(await readFile(sceneUsd)).digest('hex');
  const manifest = { schemaVersion: 'clawspine.scene-runtime-suite.v1', sceneId: 'kitchen', robotId: 'g1-sim', sceneSourceSha256, status: 'experimental-unverified-world-feasibility', tasks: Array.from({ length: 10 }, (_, index) => ({ ...task, id: `case-${index}`, goals: [goal], initialConditions: { seed: 1101 + index } })) };
  const manifestPath = join(temporary, 'manifest.json'); await writeFile(manifestPath, JSON.stringify(manifest));
  let launches = 0, cleaned = 0; const seen = new Set(); let current;
  const result = await runSceneExperiment({ ...options, sceneUsd, manifestPath, outputDir: join(temporary, 'result') }, {
    captureInputs: async () => ({ hashes: { runtime: { path: '/unit', sha256: 'immutable' } } }), progress() {},
    launchSim: async (cfg, hooks) => { assert.equal(seen.has(cfg.runDir), false); seen.add(cfg.runDir); launches++; current = fakeTransport();
      const live = { ...state, runDir: cfg.runDir, dshHome: join(cfg.runDir, 'dsh-home'), webUrl: 'http://127.0.0.1:37916/private', cleanup: { ownedContainersCleaned: true, dshStopped: true, dshForced: false, noExecutionToDrain: true }, backendPort: cfg.backendPort };
      await hooks.onReady({ state: live, signal: new AbortController().signal }); cleaned++; return live; },
    connectDsh: async () => current.client, readAudit: async () => current.readAudit(),
    dispatchOptions: { now: () => 10000, sleep: async () => {}, pollMs: 1 },
    collectNative: async ({ outputDir }) => { assert.equal(cleaned, launches, 'cleanup before collector'); return { evidencePath: join(outputDir, 'native-evidence.json'), modelRequestCount: 1, physicalHostReceipts: 0, coveredAgentPlugins: ['mission-operator'] }; },
    loadTrial: async args => { assert.ok(args.trialBoundaryPath.endsWith('trial-boundary.json')); return {}; },
    auditTrial: async ({ taskId }) => ({ taskId, missionText: task.missionText, status: 'not-executed', errors: [], physicalTrial: false, goalAchieved: false, robotExecutionCompleted: false, fullChainPassed: false }),
  });
  assert.equal(launches, 10); assert.equal(cleaned, 10); assert.equal(result.plannedTasks, 10);
  assert.equal(result.completedReports, 10); assert.equal(result.successes, 0); assert.equal(result.benchmarkAdmissionCertified, false);
  assert.equal((await readFile(join(temporary, 'result/public-missions.json'), 'utf8')).includes('joint-range'), false);
  assert.equal((await readFile(join(temporary, 'result/REPORT.md'), 'utf8')).includes('0/10'), true);
});
