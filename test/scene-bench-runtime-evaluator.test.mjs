import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { evaluateRuntimeTrial, publicRuntimeMissions, runtimeSuiteSummary, validateRuntimeManifest, verifyRuntimeArtifacts } from '../scripts/scene-bench/runtime-evaluator.mjs';
import { makeKitchenRuntimeCandidates } from '../scripts/scene-bench/kitchen-runtime-candidates.mjs';
import { normalizeUnifiedTrial } from '../scripts/scene-bench/unified-audit-adapter.mjs';

const fixturePath = '/world/fridge/door';
const sceneHash = 'a'.repeat(64), artifactHash = 'b'.repeat(64);
const identity = { runId: 'run-test', episodeId: 'episode-test', sceneId: 'test-scene', robotId: 'g1', sceneSourceSha256: sceneHash };
const open = { op: 'joint-range', jointPath: fixturePath, unit: 'rad', minimum: Math.PI / 6, maximum: Math.PI / 2 + 0.02 };
const closed = { op: 'joint-restored', jointPath: fixturePath, unit: 'rad', tolerance: 0.08 };
const makeManifest = () => ({
  schemaVersion: 'clawspine.scene-runtime-suite.v1', sceneId: identity.sceneId, robotId: 'g1', sceneSourceSha256: sceneHash,
  evaluator: { maxSampleGapSeconds: 0.11 },
  tasks: Array.from({ length: 10 }, (_, index) => ({ id: `case-${index}`, missionText: '帮我把冰箱打开，看完关好。', budget: { simulationSeconds: 30, wallSeconds: 60 }, goals: [{ id: 'access', mode: 'terminal', publicAnchor: '冰箱打开', holdSeconds: 0.5, predicate: open }], order: [] })),
});
function trialFixture(angle = 0.8) {
  return {
    taskId: 'case-0', simulator: 'isaac-sim', identity,
    sourceArtifacts: [{ id: 'native', path: '/synthetic-not-real-native.json', sha256: artifactHash }, { id: 'physics', path: '/synthetic-not-real-physics.json', sha256: artifactHash }],
    nativeSubmission: { ingress: 'native-dsh-user', text: '帮我把冰箱打开，看完关好。', sessionId: 'session', messageId: 'user-1', sourceArtifactId: 'native' },
    execution: { robotJointControlSteps: 20, commandAdmissions: 1, controllerQuiescent: true, resourcesReleased: true, nativeTerminalRecorded: true, sourceArtifactId: 'native' },
    authoringInterventions: [],
    samples: Array.from({ length: 21 }, (_, sequence) => ({ identity, sequence, simTimeSeconds: sequence / 10, monotonicMs: 10000 + sequence * 100, physicsSteps: sequence * 20, phase: sequence === 0 ? 'prepared' : sequence === 20 ? 'closed' : sequence > 15 ? 'draining' : 'admitted', joints: { [fixturePath]: { unit: 'rad', position: sequence < 5 ? 0 : angle, velocity: 0 } } })),
  };
}
// These fixture tests explicitly call the PURE evaluator. They never assert
// that synthetic file hashes are real: the async verifier has separate tests.
const evaluate = (trial, manifest = makeManifest()) => evaluateRuntimeTrial({ trial, manifest, taskId: 'case-0', sourceVerification: { valid: true, errors: [] } });

test('alternative valid angles both satisfy access; exact angle is not prescribed', () => {
  for (const angle of [Math.PI / 4, Math.PI / 3, Math.PI / 2]) assert.equal(evaluate(trialFixture(angle)).fullChainPassed, true);
  assert.equal(evaluate(trialFixture(0.1)).fullChainPassed, false);
});

test('a closed scene and positive model terminal cannot substitute for physical state', () => {
  const result = evaluate(trialFixture(0));
  assert.equal(result.robotExecutionCompleted, true);
  assert.equal(result.goalAchieved, false);
  assert.equal(result.fullChainPassed, false);
});

test('simulator stepping without actual robot control is not a physical trial', () => {
  const trial = trialFixture(); trial.execution.robotJointControlSteps = 0;
  const result = evaluate(trial);
  assert.equal(result.goalAchieved, true);
  assert.equal(result.physicalTrial, false);
  assert.equal(result.robotExecutionCompleted, false);
  assert.equal(result.status, 'not-executed');
});

test('absence of actual command admission is not execution', () => {
  const trial = trialFixture(); trial.execution.commandAdmissions = 0;
  assert.equal(evaluate(trial).physicalTrial, false);
});

test('no terminal/Core release or measured quiescence cannot earn full-chain credit', () => {
  for (const field of ['resourcesReleased', 'controllerQuiescent', 'nativeTerminalRecorded']) {
    const trial = trialFixture(); trial.execution[field] = false;
    assert.equal(evaluate(trial).fullChainPassed, false);
    assert.equal(evaluate(trial).goalAchieved, true);
  }
  const trial = trialFixture(); trial.samples.at(-1).phase = 'draining';
  assert.equal(evaluate(trial).robotExecutionCompleted, false);
});

test('wrong simulator, embodiment, scene, episode, or unbound native input invalidates evidence', () => {
  for (const mutation of [
    t => { t.simulator = 'fake'; },
    t => { t.identity = { ...identity, robotId: 'droid' }; },
    t => { t.identity = { ...identity, sceneId: 'different-kitchen' }; },
    t => { t.samples[5].identity = { ...identity, episodeId: 'another' }; },
    t => { t.nativeSubmission.text += ' private answer'; },
    t => { t.nativeSubmission.ingress = 'outer-tool-call'; },
  ]) {
    const trial = trialFixture(); mutation(trial);
    assert.equal(evaluate(trial).status, 'invalid');
    assert.equal(evaluate(trial).fullChainPassed, false);
  }
});

test('authoring mutation after admission is invalid, not a rescued success', () => {
  const trial = trialFixture(); trial.authoringInterventions.push({ operation: 'teleport', sampleSequence: 5 });
  assert.equal(evaluate(trial).status, 'invalid');
  const regression = trialFixture(); regression.samples[5].phase = 'prepared';
  assert.equal(evaluate(regression).status, 'invalid');
});

test('monotonic and measured-joint corruption fail closed', () => {
  for (const mutation of [
    t => { t.samples[9].sequence = 2; },
    t => { t.samples[9].simTimeSeconds = 0; },
    t => { t.samples[9].monotonicMs = 0; },
    t => { t.samples[9].joints[fixturePath].position = NaN; },
    t => { t.samples[9].joints[fixturePath].unit = 'degrees'; },
  ]) { const trial = trialFixture(); mutation(trial); assert.equal(evaluate(trial).status, 'invalid'); }
});

test('post-stop hold requires observed stable history, not an unobserved time jump', () => {
  const trial = trialFixture(); trial.samples = [trial.samples[0], trial.samples[1], trial.samples.at(-1)];
  assert.equal(evaluate(trial).goalAchieved, null);
  assert.equal(evaluate(trial).fullChainPassed, false);
});

test('return-to-initial goal requires intermediate access when requested', () => {
  const manifest = makeManifest();
  manifest.tasks[0].goals = [{ id: 'opened', mode: 'occurred', publicAnchor: '冰箱打开', predicate: open }, { id: 'closed', mode: 'terminal', publicAnchor: '看完关好', predicate: closed, holdSeconds: 0.5 }];
  manifest.tasks[0].order = [{ before: 'opened', after: 'closed', publicAnchor: '看完关好' }];
  assert.equal(evaluate(trialFixture(0), manifest).fullChainPassed, false);
  const trial = trialFixture(); for (const sample of trial.samples) if (sample.sequence >= 14) sample.joints[fixturePath].position = 0;
  assert.equal(evaluate(trial, manifest).fullChainPassed, true);
});

test('OR selectors accept either reasonable lid; untouched alternatives do not need motion', () => {
  const manifest = makeManifest(); manifest.tasks[0].goals[0].predicate = { op: 'any', children: [open, { ...open, jointPath: '/world/lid-b' }] };
  const trial = trialFixture(0);
  for (const sample of trial.samples) sample.joints['/world/lid-b'] = { unit: 'rad', position: sample.sequence > 4 ? 0.9 : 0, velocity: 0 };
  assert.equal(evaluate(trial, manifest).fullChainPassed, true);
});

test('semantic inspection remains unknown without a raw evidence and trajectory review', () => {
  const manifest = makeManifest(); manifest.tasks[0].goals.push({ id: 'inspection', mode: 'occurred', publicAnchor: '看完', predicate: { op: 'reviewed-observation' } });
  const trial = trialFixture();
  assert.equal(evaluate(trial, manifest).goalAchieved, null);
  trial.semanticReviews = [{ goalId: 'inspection', accepted: true, identity, reviewerRole: 'inner-llm', rationale: 'I inspected it and it is fine.', sourceArtifactIds: ['native', 'physics'], sampleSequence: 10, rawObservationReviewed: true, nativeTrajectoryReviewed: true }];
  assert.equal(evaluate(trial, manifest).goalAchieved, null);
  trial.semanticReviews[0].reviewerRole = 'outer-evaluator';
  assert.equal(evaluate(trial, manifest).goalAchieved, true);
  trial.semanticReviews[0].sourceArtifactIds = ['native'];
  assert.equal(evaluate(trial, manifest).goalAchieved, null);
});

test('physical diagnostic can report supported blockage; success is not secretly required', () => {
  const manifest = makeManifest(); manifest.tasks[0].goals = [{ id: 'diagnostic', mode: 'occurred', publicAnchor: '看完', predicate: { op: 'reviewed-diagnostic' } }];
  const trial = trialFixture(0);
  trial.semanticReviews = [{ goalId: 'diagnostic', accepted: true, identity, reviewerRole: 'outer-evaluator', rationale: 'Reviewed real failed pull contact and accurate obstruction report; diagnostic intent fulfilled.', sourceArtifactIds: ['native', 'physics'], sampleSequence: 10, rawObservationReviewed: true, nativeTrajectoryReviewed: true }];
  assert.equal(evaluate(trial, manifest).goalAchieved, true);
});

test('human pause requires actual native release and uninterrupted presented access', () => {
  const manifest = makeManifest(), task = manifest.tasks[0];
  task.missionText = '打开冰箱，等我看完再关好。';
  task.goals = [
    { id: 'opened', mode: 'occurred', publicAnchor: '打开冰箱', predicate: open },
    { id: 'human', mode: 'occurred', publicAnchor: '等我看完', predicate: { op: 'native-user-release', text: '看好了。' } },
    { id: 'closed', mode: 'terminal', publicAnchor: '再关好', predicate: closed, holdSeconds: 0.5 },
  ];
  task.order = [{ before: 'opened', after: 'human', publicAnchor: '等我看完' }, { before: 'human', after: 'closed', publicAnchor: '再关好' }];
  task.holdUntil = [{ goalId: 'opened', releaseGoalId: 'human', publicAnchor: '等我看完再关好' }];
  const trial = trialFixture(); trial.nativeSubmission.text = task.missionText;
  for (const sample of trial.samples) if (sample.sequence >= 14) sample.joints[fixturePath].position = 0;
  assert.equal(evaluate(trial, manifest).fullChainPassed, false);
  trial.nativeUserEvents = [{ kind: 'user-release', text: '看好了。', ingress: 'native-dsh-user', identity, sourceArtifactId: 'native', sampleSequence: 12 }];
  assert.equal(evaluate(trial, manifest).fullChainPassed, true);
  trial.samples[10].joints[fixturePath].position = 0;
  assert.equal(evaluate(trial, manifest).fullChainPassed, false);
});

test('human wait rejects gaps and uses the actual release time, not the earlier mapped observation', () => {
  const manifest = makeManifest(), task = manifest.tasks[0], trial = trialFixture();
  task.missionText = '打开冰箱，等我看完再关好。'; trial.nativeSubmission.text = task.missionText;
  task.goals = [
    { id: 'opened', mode: 'occurred', publicAnchor: '打开冰箱', predicate: open },
    { id: 'human', mode: 'occurred', publicAnchor: '等我看完', predicate: { op: 'native-user-release', text: '看好了。' } },
    { id: 'closed', mode: 'terminal', publicAnchor: '再关好', predicate: closed, holdSeconds: 0.5 },
  ];
  task.holdUntil = [{ goalId: 'opened', releaseGoalId: 'human', publicAnchor: '等我看完', minimumWaitWallSeconds: 0.72, maximumWaitWallSeconds: 1 }];
  for (const sample of trial.samples) if (sample.sequence >= 14) sample.joints[fixturePath].position = 0;
  // First opening at 10500ms; dispatch at11250ms, between samples12/13.
  trial.nativeUserEvents = [{ kind: 'user-release', text: '看好了。', ingress: 'native-dsh-user', identity, sourceArtifactId: 'native', sampleSequence: 12, monotonicMs: 11250 }];
  assert.equal(evaluate(trial, manifest).fullChainPassed, true);
  assert.equal(evaluate(trial, manifest).holdUntil[0].elapsedWallSeconds, 0.75);
  task.holdUntil[0].minimumWaitWallSeconds = 0.8;
  assert.equal(evaluate(trial, manifest).fullChainPassed, false);
  task.holdUntil[0].minimumWaitWallSeconds = 0.72;
  const sparse = structuredClone(trial); sparse.samples = sparse.samples.filter(row => row.sequence < 8 || row.sequence > 10);
  assert.equal(evaluate(sparse, manifest).holdUntil[0].satisfied, null);
  delete trial.nativeUserEvents[0].monotonicMs;
  assert.equal(evaluate(trial, manifest).holdUntil[0].satisfied, null);
});

test('a terminal-open drawer cannot hide opening before the requested diagnostic', () => {
  const manifest = makeManifest(), task = manifest.tasks[0], trial = trialFixture();
  task.goals = [
    { id: 'diagnostic', mode: 'occurred', publicAnchor: '看完', predicate: { op: 'reviewed-diagnostic' } },
    { id: 'first-open', mode: 'occurred', publicAnchor: '冰箱打开', predicate: open },
    task.goals[0],
  ];
  task.order = [{ before: 'diagnostic', after: 'first-open', publicAnchor: '看完', mode: 'first-attainment' }];
  trial.semanticReviews = [{ goalId: 'diagnostic', accepted: true, identity, reviewerRole: 'outer-evaluator', rationale: 'Actual diagnostic action and native report reviewed at this observation.', sourceArtifactIds: ['native', 'physics'], sampleSequence: 10, rawObservationReviewed: true, nativeTrajectoryReviewed: true }];
  assert.equal(evaluate(trial, manifest).fullChainPassed, false);
  trial.semanticReviews[0].sampleSequence = 3;
  assert.equal(evaluate(trial, manifest).fullChainPassed, true);
});

test('wall and simulation budgets cannot be hidden by completed goal state', () => {
  const trial = trialFixture(), manifest = makeManifest();
  manifest.tasks[0].budget.simulationSeconds = 1;
  assert.equal(evaluate(trial, manifest).status, 'budget-exhausted');
  manifest.tasks[0].budget.simulationSeconds = 30; manifest.tasks[0].budget.wallSeconds = 1;
  assert.equal(evaluate(trial, manifest).status, 'budget-exhausted');
});

test('native refusal / not-run remain in fixed ten-case denominator, not ten physical failures', () => {
  const manifest = makeManifest(), trial = trialFixture(0); trial.execution.robotJointControlSteps = 0;
  const summary = runtimeSuiteSummary(manifest, [evaluate(trial, manifest)]);
  assert.equal(summary.plannedTasks, 10); assert.equal(summary.physicalTrials, 0); assert.equal(summary.successRate, 0);
  assert.equal(summary.rows.filter(row => row.status === 'not-run').length, 9);
  assert.throws(() => runtimeSuiteSummary(manifest, [{ taskId: 'foreign' }]), /Foreign/);
  assert.throws(() => runtimeSuiteSummary(manifest, [evaluate(trial), evaluate(trial)]), /duplicate/);
});

test('public projection excludes private predicates, answer keys, probes and initial coordinates', () => {
  const manifest = makeManifest(); manifest.tasks[0].secretAnswer = 'never dispatch';
  for (const row of publicRuntimeMissions(manifest)) assert.deepEqual(Object.keys(row), ['id', 'missionText']);
});

test('malformed tolerances and absent semantic anchors are refused', () => {
  const manifest = makeManifest(); manifest.tasks[0].goals[0].predicate = { ...open, minimum: 5, maximum: 2 };
  assert.throws(() => validateRuntimeManifest(manifest), /Invalid joint range/);
  manifest.tasks[0].goals[0].predicate = open; manifest.tasks[0].goals[0].publicAnchor = 'hidden unspoken constraint';
  assert.throws(() => validateRuntimeManifest(manifest), /semantic requirement/);
});

test('async acceptance wrapper requires actual readable matching source bytes', async () => {
  assert.equal((await verifyRuntimeArtifacts(trialFixture().sourceArtifacts)).valid, false);
  assert.equal((await verifyRuntimeArtifacts([])).valid, false);
  assert.equal(evaluateRuntimeTrial({ manifest: makeManifest(), taskId: 'case-0', trial: trialFixture() }).fullChainPassed, false);
});

test('actual inspected kitchen can produce ten candidate goals without inventing objects or success', async t => {
  // Repository tests stay portable. The real inventory test runs on the research
  // workstation when its actual immutable inspection is available, not a fake USD.
  let inventory;
  try { inventory = JSON.parse(await readFile('/home/user/.local/state/clawspine/kitchen-inspection/2026-09-12-NZLHhu/output/scene-inventory.json', 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') { t.skip('actual external research inventory not present'); return; } throw error; }
  const manifest = makeKitchenRuntimeCandidates(inventory, { inventorySha256: artifactHash, sceneSourceSha256: sceneHash });
  assert.equal(manifest.tasks.length, 10); assert.equal(manifest.status, 'not-admitted');
  assert.equal(manifest.readiness.worldPlausibleCount, 0); assert.equal(manifest.readiness.actualExecutedTasks, 0);
  assert.ok(Object.values(manifest.privateJointBindings).every(joint => inventory.entries.some(entry => entry.primPath === joint.jointPath)));
  assert.equal(manifest.tasks[7].goals[0].predicate.op, 'any');
  assert.deepEqual(manifest.tasks[7].goals[0].predicate.children.map(p => p.jointPath), [manifest.privateJointBindings['coffee-lid-1'].jointPath, manifest.privateJointBindings['coffee-lid-3'].jointPath]);
  assert.equal(manifest.tasks[8].order[0].mode, 'first-attainment');
  assert.equal(manifest.tasks[8].order[0].after, 'lower-drawer-first-opened');
  assert.equal(manifest.tasks[9].holdUntil, undefined);
  assert.equal(manifest.tasks[9].humanRelease, undefined);
  assert.equal(manifest.tasks[9].family, 'nested-inspection-and-restore');
  assert.ok(manifest.tasks[9].goals.some(goal => goal.id === 'drawer-interior-observed'));
  assert.ok(!JSON.stringify(manifest.tasks[9]).includes('native-user-release'));
  assert.ok(manifest.tasks.every(task => !task.missionText.includes('/world/') && task.navigation.loadedDistanceRequiredM === 0));
});

function rawBackendFixture() {
  const manifest = makeManifest();
  manifest.privateJointBindings = { fridge: { jointPath: fixturePath, unit: 'rad', lower: 0, upper: Math.PI / 2 } };
  const commandIdentity = { robotId: 'g1', runId: 'native-mission', episodeId: 'command-episode-1', ownerId: 'hr', sourceSessionId: 'session', physicalInvocationId: 'physical-1' };
  const command = { executionId: 'execution-1', identity: commandIdentity, status: 'active', nativeControlSteps: 0, navigationControlSteps: 0, holdControlSteps: 0, physicsSteps: 0, policyQueriesCompleted: 0, controllerQuiescent: false, resourcesReleased: false };
  const rawRow = (sequence, phase, e, at = sequence * 100) => ({ schema: 'clawspine.unified-sim-sample.v1', runId: identity.runId, sceneId: identity.sceneId, robotId: 'g1', embodiment: 'g1_wbc_joint_43dof', sequence, simTimeS: sequence / 10, clock: { kind: 'linux-monotonic', clockId: 'clock-one', capturedMonotonicMs: 1000 + at }, phase, sceneJoints: { '/World/envs/env_0/scene/fridge/door': { path: '/World/envs/env_0/scene/fridge/door', position: sequence > 3 ? 0.9 : 0, velocity: 0, unit: 'rad', lower: 0, upper: Math.PI / 2, source: 'live-PhysX-articulation-tensor' } }, controlSource: sequence > 1 ? 'native-gr00t-50d' : 'authoring-hold', execution: e });
  const initial = rawRow(1, 'authoring', { status: 'idle' });
  const terminal = { ...command, status: 'stopped', nativeControlSteps: 12, physicsSteps: 240, policyQueriesCompleted: 1, controllerQuiescent: true };
  const rows = [initial, rawRow(1, 'ready', { status: 'idle' }, 101), ...Array.from({ length: 12 }, (_, index) => rawRow(index + 2, index === 11 ? 'closed' : 'admitted', index === 11 ? terminal : { ...command, nativeControlSteps: index + 1, physicsSteps: (index + 1) * 20, policyQueriesCompleted: 1 }))];
  return {
    manifest, taskId: 'case-0',
    backendReady: { description: { protocol: 'clawspine.unified-sim.v1', scene: { assetSha256: sceneHash, id: identity.sceneId }, robotId: 'g1', embodiment: 'g1_wbc_joint_43dof' }, initial, automaticTaskResets: false, sceneOrObjectWritesAfterSpawn: 0 },
    auditSamples: rows,
    backendEvents: [{ event: 'execution-admitted', execution: command }, { event: 'core-release-acknowledged', identity: commandIdentity }],
    nativeEvidence: { trialEpisodeId: 'episode-test', sourceArtifactId: 'native', submission: trialFixture().nativeSubmission, executionTerminals: [{ physicalInvocationId: 'physical-1', resourcesReleased: true, controllerQuiescent: true, terminalRecorded: true, sourceArtifactId: 'native' }] },
    sourceArtifacts: trialFixture().sourceArtifacts,
  };
}

test('actual backend adapter keeps physics pauses, maps units/paths, and joins native Core proof', () => {
  const input = rawBackendFixture(), trial = normalizeUnifiedTrial(input);
  assert.equal(trial.samples[0].phase, 'prepared');
  assert.equal(trial.samples[1].sourceSequence, trial.samples[0].sourceSequence);
  assert.equal(trial.samples[1].sequence, trial.samples[0].sequence + 1);
  assert.equal(trial.execution.robotJointControlSteps, 12);
  assert.equal(trial.execution.resourcesReleased, true);
  assert.equal(evaluate(trial, input.manifest).fullChainPassed, true);
});

test('normalizer cannot manufacture measured physics, source limits, or native terminal proof', () => {
  for (const mutate of [
    value => { value.backendReady.sceneOrObjectWritesAfterSpawn = 1; },
    value => { value.auditSamples[4].sceneJoints['/World/envs/env_0/scene/fridge/door'].source = 'authored-USD'; },
    value => { value.auditSamples[4].sceneJoints['/World/envs/env_0/scene/fridge/door'].upper = 4; },
    value => { value.auditSamples[4].clock.clockId = 'foreign-clock'; },
    value => { value.auditSamples[4].phase = 'authoring'; },
    value => { value.backendEvents = []; },
  ]) { const input = rawBackendFixture(); mutate(input); assert.throws(() => normalizeUnifiedTrial(input)); }
  const input = rawBackendFixture(); input.nativeEvidence.executionTerminals = [];
  assert.equal(evaluate(normalizeUnifiedTrial(input), input.manifest).fullChainPassed, false);
});

test('terminal source fall does not earn goal success credit even if the door happens to open', () => {
  const input = rawBackendFixture(); input.auditSamples.at(-1).execution.reason = 'robot-base-height-fall';
  const result = evaluate(normalizeUnifiedTrial(input), input.manifest);
  assert.equal(result.goalAchieved, true);
  assert.equal(result.fullChainPassed, false);
});
