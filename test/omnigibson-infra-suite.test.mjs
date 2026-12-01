import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { INFRA_BRIEF_SCHEMA, INFRA_BRIEF_STATUS, validateInfraBriefs, parseInfraOptions,
  infraLaunchConfiguration, cleanupVerified, collectOgBodyCounters, runOmniGibsonInfraSuite,
  captureOgInfraInputs, infraModelExpectations, loadInfraContinuation } from '../scripts/scene-bench/run-omnigibson-infra-suite.mjs';
import { ogRuntimeFiles } from '../scripts/launch_dsh_omnigibson.mjs';
import { verifyExperimentInputs } from '../scripts/scene-bench/run-scene-experiment.mjs';

const options = { port: 37918, backendPort: 28565, policyPort: 28557, gpuWaitSeconds: 0 };
function briefs(sourceSha256 = 'a'.repeat(64)) {
  return { schemaVersion: INFRA_BRIEF_SCHEMA, status: INFRA_BRIEF_STATUS, sceneId: 'Rs_int', robotId: 'g1-sim', sceneSourceSha256: sourceSha256,
    authoringNotes: { privateOracle: 'not sent to the tested model' },
    tasks: Array.from({ length: 10 }, (_, i) => ({ id: 'case-' + String(i + 1).padStart(2, '0'),
      missionText: `请检查一下房间里的柜子，第${i + 1}条单元测试。`, budget: { wallSeconds: 30, simulationSeconds: 10 },
      initialConditions: { seed: 42 + i, robotSpawn: [-1.5, .7, 0, 0] }, authoringNotes: { hidden: 'private task notes' } })) };
}
const goodCleanup = () => ({ ownedContainersCleaned: true, snapshotsUnchanged: true, physicalDrainObserved: true, noExecutionToDrain: false,
  dsh: { gone: true, forced: false }, body: { gone: true, forced: false }, auxiliaryGroups: [] });

test('candidate schema requires exactly ten bounded briefs and never guesses formal predicates', () => {
  assert.equal(validateInfraBriefs(briefs()).tasks.length, 10);
  for (const mutate of [value => value.tasks.pop(), value => value.tasks[1].id = value.tasks[0].id,
    value => value.tasks[0].budget.wallSeconds = 9999, value => value.tasks[0].initialConditions.robotSpawn[3] = 90,
    value => value.tasks[0].goals = [{ predicate: 'not supported as a formal judge' }], value => value.status = 'formal-ready']) {
    const value = briefs(); mutate(value); assert.throws(() => validateInfraBriefs(value));
  }
});

test('launcher projection contains only scene data, no task/notes/oracle/credentials', () => {
  const value = briefs(), cfg = infraLaunchConfiguration(options, value, value.tasks[0], '/tmp/fresh-runtime');
  assert.equal(cfg.scene, 'Rs_int'); assert.equal(cfg.spawn, '-1.5,0.7,0,0'); assert.equal(cfg.skipBuild, true);
  const wire = JSON.stringify(cfg);
  assert.ok(!wire.includes('private')); assert.ok(!wire.includes('missionText')); assert.ok(!wire.includes('budget'));
  const parsed = parseInfraOptions(['--briefs', '/tmp/briefs.json', '--output-dir', '/tmp/new-suite']);
  assert.equal(parsed.briefsPath, '/tmp/briefs.json');
  assert.throws(() => parseInfraOptions(['--briefs', '/tmp/x', '--output-dir', '/tmp/y', '--task-id', 'easy-case']));
  assert.throws(() => parseInfraOptions(['--briefs', '/tmp/x', '--output-dir', '/tmp/y', '--retry', '3']));
});

test('cleanup requires genuine drain/release and all owned groups, not stopped web alone', () => {
  const state = { bodyPid: 123, webUrl: 'http://127.0.0.1', cleanup: goodCleanup() };
  assert.equal(cleanupVerified(state), true);
  for (const mutate of [v => v.dsh.forced = true, v => v.body.gone = false,
    v => v.physicalDrainObserved = false, v => v.snapshotsUnchanged = false,
    v => v.auxiliaryGroups.push({ gone: false, forced: false })]) {
    const copy = structuredClone(state); mutate(copy.cleanup); assert.equal(cleanupVerified(copy), false);
  }
});

test('raw counters retain failed physical actions and post-boundary drain separately from task success', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'og-raw-counter-test-'));
  const identity = { robotId: 'g1-sim', ownerId: 'owner', runId: 'hr-run', sourceSessionId: 'session', physicalInvocationId: 'native-call', episodeId: 'native-episode' };
  const e = { executionId: 'abcd', identity, skill: 'manipulate', status: 'failed', reason: 'native-query-budget-exhausted',
    controllerQuiescent: true, resourcesReleased: false, navigationControlSteps: 0, nativeControlSteps: 2, holdControlSteps: 26,
    physicsSteps: 112, policyQueriesAttempted: 1, policyQueriesCompleted: 1 };
  const events = [{ event: 'execution-admitted', execution: { ...e, status: 'active', physicsSteps: 0 } },
    { event: 'robot-control', executionId: 'abcd', identity, controlSource: 'native-gr00t-50d', nextPhysicsSequence: 1, action50d: Array(50).fill(0) },
    { event: 'controller-measured-quiescent', execution: e },
    { event: 'core-release-acknowledged', identity: Object.fromEntries(Object.entries(identity).reverse()), capturedAtMs: 2000, clock: { capturedMonotonicMs: 1000 } }];
  await writeFile(join(dir, 'events.jsonl'), events.map(row => JSON.stringify(row)).join('\n') + '\n');
  await writeFile(join(dir, 'execution-abcd.json'), JSON.stringify(e));
  await writeFile(join(dir, 'backend-final.json'), JSON.stringify({ execution: { ...e, resourcesReleased: true } }));
  await mkdir(join(dir, 'scene'));
  await writeFile(join(dir, 'scene/physics.jsonl'), Array.from({ length: 4 }, (_, i) => JSON.stringify({ sequence: i + 1, effortApplications: i + 1, controlSource: 'native-gr00t-50d' })).join('\n') + '\n');
  const result = await collectOgBodyCounters(dir);
  assert.equal(result.totals.physicsSteps, 112); assert.equal(result.totals.nativeControlSteps, 2);
  assert.equal(result.executions[0].resourcesReleased, true); assert.equal(result.executions[0].status, 'failed');
  assert.equal(result.semanticGoalJudgment, null); assert.equal(result.includesPostBoundaryStopping, true);
  assert.equal(result.controlEventsAreSubmissionsNotProofOfAppliedEffort, true);
  assert.equal(result.executions[0].nativeAppliedPhysicsSteps, 4);
  assert.equal(result.executions[0].coreReleaseAckObserved, true);
  assert.equal(result.executions[0].resourcesReleasedValueSource, 'backend-final.json');
  // Earlier measured-stop files can truthfully remain false after a later
  // identity-correlated acknowledgment; don't rewrite the historical value.
  await writeFile(join(dir, 'backend-final.json'), JSON.stringify({ execution: null }));
  const historical = await collectOgBodyCounters(dir);
  assert.equal(historical.executions[0].resourcesReleased, false);
  assert.equal(historical.executions[0].resourcesReleasedValueSource, 'execution-abcd.json');
  assert.equal(historical.executions[0].coreReleaseAckObserved, true);
  const wrongIdentity = { ...identity, ownerId: 'different-owner' };
  events.at(-1).identity = wrongIdentity;
  await writeFile(join(dir, 'events.jsonl'), events.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal((await collectOgBodyCounters(dir)).executions[0].coreReleaseAckObserved, false);
});

async function mockedRound({ unsafeCleanup = false, changeInputs = false, missingEvidence = false, continueFrom } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'og-infra-suite-unit-'));
  const sceneJson = join(temporary, 'scene.json'); await writeFile(sceneJson, '{"unit-test":"no simulator loaded"}');
  const hash = createHash('sha256').update(await readFile(sceneJson)).digest('hex');
  const value = briefs(hash), briefsPath = join(temporary, 'briefs.json'); await writeFile(briefsPath, JSON.stringify(value));
  let launches = 0, cleaned = 0, prompts = 0, captures = 0, live, submitted;
  const seen = new Set();
  const client = {
    agent: async () => ({ sessionId: 'native-operator', idleConversation: 'operator-command' }),
    prompt: async (session, text, opts) => { prompts++; submitted = { text, requestId: opts.requestId }; return { accepted: true, requestId: opts.requestId }; },
    snapshot: async () => ({ header: { id: 'native-operator' }, records: [
      { event: { type: 'turn/start', seq: 1, data: { turn: 1 } } },
      { event: { type: 'user/message', seq: 2, data: { source: { kind: 'user', rpcId: submitted.requestId }, content: [{ type: 'text', text: submitted.text }] } } },
      { event: { type: 'turn/end', seq: 3, data: { turn: 1 } } },
    ] }),
    agents: async () => ({ agents: [{ robotId: 'g1-sim', status: 'idle', activeRunId: null }] }),
    cancel: async () => ({ accepted: true }), close() {},
  };
  const result = await runOmniGibsonInfraSuite({ ...options, briefsPath, outputDir: join(temporary, 'report'), continueFrom }, {
    sceneJson, progress() {},
    captureInputs: async () => { captures++; return { hashes: { code: { path: '/unit', sha256: changeInputs && captures >= 4 ? 'changed' : 'frozen' } } }; },
    launch: async (cfg, hooks) => {
      assert.equal(seen.has(cfg.runDir), false); seen.add(cfg.runDir); launches++;
      assert.equal(cfg.skipBuild, true); assert.ok(!JSON.stringify(cfg).includes('privateOracle'));
      live = { runId: 'native-run-' + launches, robotId: 'g1-sim', scene: { id: 'Rs_int' }, runDir: cfg.runDir,
        bodyPid: 123, dshHome: join(cfg.runDir, 'dsh-home'), webUrl: 'http://127.0.0.1:37918/private', backendPort: cfg.backendPort,
        cleanup: goodCleanup() };
      await hooks.onReady({ state: live, signal: new AbortController().signal });
      cleaned++; if (unsafeCleanup) live.cleanup.body.gone = false;
      return live;
    },
    connect: async () => client,
    readAudit: async () => ({ runId: live.runId, robotId: live.robotId, sceneId: 'Rs_int', simTimeS: 2,
      clock: { kind: 'linux-monotonic', clockId: 'native-clock-' + launches, capturedMonotonicMs: 10000 }, execution: null }),
    dispatchOptions: { now: () => 10000, sleep: async () => {}, pollMs: 1 },
    collect: async args => {
      assert.equal(cleaned, launches, 'collector only runs after owned cleanup');
      assert.equal(args.expectedUserText, submitted.text); assert.ok(!JSON.stringify(args).includes('privateOracle'));
      if (missingEvidence) throw new Error('synthetic evidence-reader failure');
      return { evidencePath: '/unit/native-evidence.json', modelRequestCount: 2, physicalHostReceipts: 1,
        // A model claiming completed must never become semantic goal truth.
        missionAssessmentStates: [{ state: 'completed' }],
        physicalCommandOutcomes: [{ physicalInvocationId: 'test-call', skill: 'manipulate', coreStatus: 'failed' }] };
    },
    bodyCounters: async () => ({ executions: [{ identity: { physicalInvocationId: 'test-call' }, skill: 'manipulate',
      physicsSteps: 112, appliedPhysicsSteps: 112, nativeAppliedPhysicsSteps: 8,
      nativeControlSteps: 2, policyQueriesCompleted: 1, controllerQuiescent: true }], totals: { physicsSteps: 112 } }),
  });
  return { result, temporary, launches, cleaned, prompts, seen };
}

test('one-pass mocked round submits ten exact native messages with fresh runtime and no semantic score', async () => {
  const { result, temporary, launches, cleaned, prompts, seen } = await mockedRound();
  assert.equal(launches, 10); assert.equal(cleaned, 10); assert.equal(prompts, 10); assert.equal(seen.size, 10);
  assert.equal(result.completedReports, 10); assert.equal(result.realLlmObservedCases, 10);
  assert.equal(result.physicalCommandReceiptCases, 10); assert.equal(result.realVlaActionCases, 10);
  assert.equal(result.goalSuccessRate, null); assert.equal(result.semanticGoalJudgment, null); assert.equal(result.formalBenchmark, false);
  assert.ok(result.results.every(row => row.semanticGoalJudgment === null));
  const publicMessages = await readFile(join(temporary, 'report/public-messages.json'), 'utf8');
  assert.ok(!publicMessages.includes('privateOracle')); assert.ok(!publicMessages.includes('hidden'));
  const report = await readFile(join(temporary, 'report/REPORT.md'), 'utf8');
  assert.match(report, /unjudged/); assert.match(report, /10\/10/);
  const boundary = JSON.parse(await readFile(join(temporary, 'report/case-01/trial-boundary.json')));
  assert.equal(boundary.endReason, 'actual-native-turn-settled-and-body-quiescent');
});

test('unsafe cleanup halts immediately without retrying or erasing the remaining denominator', async () => {
  const { result, launches, prompts } = await mockedRound({ unsafeCleanup: true });
  assert.equal(launches, 1); assert.equal(prompts, 1); assert.equal(result.plannedTasks, 10);
  assert.equal(result.notAttemptedTaskIds.length, 9); assert.equal(result.stopReason, 'unsafe-or-unverified-owned-cleanup');
});

test('source changes during a case are retained as an invalidated infrastructure round and halt', async () => {
  const { result, launches } = await mockedRound({ changeInputs: true });
  assert.equal(launches, 1); assert.equal(result.stopReason, 'frozen-inputs-changed');
  assert.equal(result.results[0].inputIntegrity, false); assert.equal(result.notAttemptedTaskIds.length, 9);
});

test('strict native reader rejection never turns raw body counters into LLM or VLA authorship', async () => {
  const { result, launches } = await mockedRound({ missingEvidence: true });
  assert.equal(launches, 10); assert.equal(result.realLlmObservedCases, 0);
  assert.equal(result.realVlaActionCases, 0); assert.equal(result.physicalCommandReceiptCases, 0);
  assert.ok(result.results.every(row => row.errors.some(error => error.startsWith('native-evidence-rejected'))));
});

test('input freeze hashes maintained executable source, not unused private copies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'og-actual-source-freeze-'));
  const runtimeRoot = join(root, 'maintained'), ogRoot = join(root, 'private');
  const create = async (directory, file, text = 'CPU fixture only') => {
    const path = join(directory, file); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, text); return path;
  };
  for (const name of ogRuntimeFiles) await create(runtimeRoot, 'runtime/' + name);
  for (const file of ['g1-adapter/g1_bridge/bridge.py', 'g1-adapter/g1_bridge/robot-spec.json', 'arena-policy-client/arena_policy_client/client.py',
    'promotion-manifest.json', 'NOTICE.md', 'runtime/og-body-source-manifest.json', 'g1-adapter/source-manifest.json',
    'g1-adapter/LICENSE-ARENA.md', 'g1-adapter/LICENSE-ISAACLAB.txt', 'arena-policy-client/source-manifest.json', 'arena-policy-client/LICENSE-ARENA.md']) await create(runtimeRoot, file);
  for (const file of ['g1-adapter/assets/stand.onnx', 'g1-adapter/g1_bridge/robot-spec.json',
    'data/omnigibson-robot-assets/models/clawspine_g1_native_v1/clawspine_g1_native_v1.yaml',
    'run-in-behavior.mjs', 'public-g1-assets/manifest.json', 'public-g1-assets/g1_29dof_with_hand_rev_1_0.usd']) await create(ogRoot, file);
  await create(ogRoot, 'installation-readiness.json', '{"locks":{}}');
  await create(ogRoot, 'runtime/serve_og_scene.py', 'unused private source');
  const capture = () => captureOgInfraInputs({ sceneJson: '/unit/no-scene-import', runtimeRoot, ogRoot,
    captureWorkspaceInputs: async () => ({ hashes: {} }) });
  const frozen = await capture();
  assert.ok(frozen.hashes['maintained-og/runtime/serve_og_scene.py']);
  assert.ok(frozen.hashes['maintained-og/g1-adapter/g1_bridge/bridge.py']);
  assert.ok(frozen.hashes['private-og/g1-adapter/assets/stand.onnx']);
  assert.equal(frozen.hashes['private-og/runtime/serve_og_scene.py'], undefined);
  await create(ogRoot, 'runtime/serve_og_scene.py', 'still unused private source changed');
  assert.equal((await verifyExperimentInputs(frozen, capture)).valid, true);
  await create(runtimeRoot, 'runtime/serve_og_scene.py', 'actual maintained runtime changed');
  const changed = await verifyExperimentInputs(frozen, capture);
  assert.equal(changed.valid, false);
  assert.deepEqual(changed.changed, ['maintained-og/runtime/serve_og_scene.py']);
});

test('model expectations default only when absent, never from malformed or null input', () => {
  assert.equal(Object.keys(infraModelExpectations(undefined)).length, 7);
  for (const value of [null, [], 'deepseek-flash']) assert.throws(() => infraModelExpectations(value), /must be an object/);
});

async function previousPartialFixture() {
  const root = await mkdtemp(join(tmpdir(), 'og-prior-partial-unit-'));
  const encode = value => JSON.stringify(value, null, 2) + '\n';
  const hash = value => createHash('sha256').update(value).digest('hex');
  const value = briefs(hash('{"unit-test":"no simulator loaded"}'));
  const briefBytes = Buffer.from(JSON.stringify(value)), models = infraModelExpectations();
  const inputs = { hashes: { code: { path: '/unit', sha256: 'prior-version' } } };
  const save = async (file, data) => { const path = join(root, file); await mkdir(join(path, '..'), { recursive: true }); await writeFile(path, Buffer.isBuffer(data) ? data : encode(data)); };
  await save('private-briefs.json', briefBytes); await save('expected-models.json', models); await save('frozen-inputs.json', inputs);
  await save('freeze.json', { briefSha256: hash(briefBytes), expectedModelsSha256: hash(encode(models)), frozenInputsSha256: hash(encode(inputs)), taskIds: value.tasks.map(t => t.id) });
  const task = value.tasks[0], dispatch = { taskId: task.id, requestId: 'prior-native-request', userText: task.missionText,
    nativePromptAttempted: true, nativePromptAccepted: true, actualUserObserved: true, timedOut: true, endReason: 'task-wall-budget-exhausted' };
  const first = { taskId: task.id, missionText: task.missionText, dispatch, cleanup: goodCleanup(), cleanupVerified: true,
    nativeUserObserved: true, realLlmObserved: true, physicalCommandReceiptObserved: false, realVlaActionObserved: false,
    formalBenchmark: false, semanticGoalJudgment: null, errors: [] };
  const second = { taskId: value.tasks[1].id, missionText: value.tasks[1].missionText, dispatch: null, cleanup: goodCleanup(), cleanupVerified: true,
    nativeUserObserved: false, realLlmObserved: false, physicalCommandReceiptObserved: false, realVlaActionObserved: false,
    launchError: 'Launch cancelled', formalBenchmark: false, semanticGoalJudgment: null, errors: ['launcher-failed'] };
  await save('case-01/result.json', first); await save('case-01/dispatch-start.json', dispatch); await save('case-01/dispatch-result.json', dispatch);
  await save('case-01/runtime/run.json', { stage: 'stopped', bodyPid: 987650, dshPid: 987651, webUrl: 'http://127.0.0.1/private-old', cleanup: first.cleanup });
  await save('case-02/result.json', second); await save('case-02/runtime/run.json', { stage: 'stopped', taskSubmitted: false, cleanup: second.cleanup });
  await save('results.json', { schemaVersion: 'clawspine.og-infrastructure-suite-result.v1', plannedTasks: 10,
    sceneId: value.sceneId, robotId: value.robotId, results: [first, second], stopReason: 'runtime-startup-failed-no-retry' });
  return { root, briefBytes, models, first, second, save };
}

test('continuation carries one original attempt byte-for-byte and launches only nine fresh cases', async () => {
  const prior = await previousPartialFixture();
  const originalResult = await readFile(join(prior.root, 'case-01/result.json'));
  const originalSummary = await readFile(join(prior.root, 'results.json'));
  const { result, temporary, launches, prompts } = await mockedRound({ continueFrom: prior.root });
  assert.equal(launches, 9); assert.equal(prompts, 9); assert.equal(result.completedReports, 10);
  assert.deepEqual(result.carriedOverTaskIds, ['case-01']); assert.equal(result.newReports, 9);
  assert.equal(result.mixedDeploymentVersions, true); assert.equal(result.goalSuccessRate, null);
  assert.equal(result.excludedUnadmittedAttempts.length, 1); assert.equal(result.excludedUnadmittedAttempts[0].taskId, 'case-02');
  assert.equal(result.excludedUnadmittedAttempts[0].goalAttempt, false);
  assert.ok((await readFile(join(temporary, 'report/case-01/result.json'))).equals(originalResult));
  assert.ok((await readFile(join(prior.root, 'results.json'))).equals(originalSummary));
  const continuation = JSON.parse(await readFile(join(temporary, 'report/continuation.json')));
  assert.ok(continuation.sourceArtifacts.some(row => row.path === join(prior.root, 'frozen-inputs.json')));
  assert.ok(continuation.changedInputKeys.includes('code')); assert.equal(continuation.singleVersionBenchmark, false);
  assert.match(await readFile(join(temporary, 'report/REPORT.md'), 'utf8'), /NOT a single-version benchmark/);
});

test('continuation refuses changed brief bytes, unsafe cleanup and dubious prior no-dispatch claims', async () => {
  const prior = await previousPartialFixture();
  const load = () => loadInfraContinuation({ previousOutput: prior.root, briefBytes: prior.briefBytes, models: prior.models, processGroupMembers: () => [] });
  await assert.rejects(loadInfraContinuation({ previousOutput: prior.root, briefBytes: Buffer.from(prior.briefBytes.toString()+' '), models: prior.models }), /EXACT same brief bytes/);
  let value = JSON.parse(await readFile(join(prior.root, 'case-02/runtime/run.json')));
  value.cleanup.body.gone = false; await prior.save('case-02/runtime/run.json', value);
  await assert.rejects(load(), /Unsafe or unverified prior cleanup/);
  value.cleanup.body.gone = true; value.dshPid = 123; await prior.save('case-02/runtime/run.json', value);
  await assert.rejects(load(), /No proof of absent native dispatch/);
  delete value.dshPid; await prior.save('case-02/runtime/run.json', value);
  await prior.save('case-02/dispatch-start.json', { requestId: 'uncertain-submission' });
  await assert.rejects(load(), /Ambiguous prior dispatch artifacts/);
});

test('continuation CLI accepts only a new output boundary, not task selection or retries', () => {
  const cfg = parseInfraOptions(['--briefs', '/private/briefs', '--output-dir', '/private/new', '--continue-from', '/private/old']);
  assert.equal(cfg.continueFrom, '/private/old');
  assert.throws(() => parseInfraOptions(['--briefs', '/private/briefs', '--output-dir', '/private/new', '--continue-from', '/private/old', '--retry', 'case-01']));
});
