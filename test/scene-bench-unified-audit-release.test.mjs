import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUnifiedTrial } from '../scripts/scene-bench/unified-audit-adapter.mjs';

function fixture() {
  const sceneSourceSha256 = 'a'.repeat(64), source = '/world/fridge/door', runtime = '/World/envs/env_0/scene/fridge/door';
  const manifest = { schemaVersion: 'clawspine.scene-runtime-suite.v1', sceneId: 'kitchen', robotId: 'g1-sim', sceneSourceSha256,
    privateJointBindings: { door: { jointPath: source, unit: 'rad', lower: 0, upper: 1.57 } },
    tasks: Array.from({ length: 10 }, (_, index) => ({ id: `case-${index}`, missionText: '打开冰箱。', budget: { wallSeconds: 60, simulationSeconds: 30 }, goals: [{ id: 'opened', mode: 'occurred', publicAnchor: '打开冰箱', predicate: { op: 'joint-range', jointPath: source, unit: 'rad', minimum: 0.5, maximum: 1.57 } }] })) };
  const command = { executionId: 'execution-1', identity: { robotId: 'g1-sim', runId: 'hr-one', episodeId: 'command-one', ownerId: 'owner', sourceSessionId: 'hr-session', physicalInvocationId: 'physical-one' }, status: 'active', nativeControlSteps: 0, navigationControlSteps: 0, holdControlSteps: 0, physicsSteps: 0, policyQueriesCompleted: 0, controllerQuiescent: false, resourcesReleased: false };
  const rows = Array.from({ length: 10 }, (_, sequence) => ({ schema: 'clawspine.unified-sim-sample.v1', runId: 'backend-run', sceneId: 'kitchen', robotId: 'g1-sim', embodiment: 'g1_wbc_joint_43dof', sequence, simTimeS: sequence / 10, clock: { kind: 'linux-monotonic', clockId: 'clock-test', capturedMonotonicMs: 1000 + sequence * 100 }, phase: sequence === 0 ? 'authoring' : sequence === 9 ? 'closed' : 'admitted', controlSource: 'native-gr00t-50d', sceneJoints: { [runtime]: { path: runtime, unit: 'rad', lower: 0, upper: 1.57, position: sequence > 2 ? 1 : 0, velocity: 0, source: 'live-PhysX-articulation-tensor' } }, execution: sequence === 0 ? { status: 'idle' } : { ...command, nativeControlSteps: sequence, physicsSteps: sequence * 20, status: sequence === 9 ? 'stopped' : 'active', controllerQuiescent: sequence === 9, resourcesReleased: sequence === 9 } }));
  return { manifest, taskId: 'case-0', backendReady: { description: { protocol: 'clawspine.unified-sim.v1', scene: { id: 'kitchen', assetSha256: sceneSourceSha256 }, robotId: 'g1-sim', embodiment: 'g1_wbc_joint_43dof' }, initial: rows[0], automaticTaskResets: false, sceneOrObjectWritesAfterSpawn: 0 }, auditSamples: rows, backendEvents: [{ event: 'execution-admitted', execution: command }], nativeEvidence: { trialEpisodeId: 'outer-1', sourceArtifactId: 'native', submission: { sessionId: 'operator-session' }, executionTerminals: [{ physicalInvocationId: 'physical-one', controllerQuiescent: true, resourcesReleased: true, terminalRecorded: true, sourceArtifactId: 'native' }], userEvents: [{ kind: 'user-release', ingress: 'native-dsh-user', requestId: 'release-1', text: '看好了，可以收起来了。', sessionId: 'operator-session', nativeUserSeq: 41, sourceArtifactId: 'native', monotonicMs: 1550, physicsSampleBindingRequired: true }] }, sourceArtifacts: [{ id: 'native', path: '/fixture-not-real.json', sha256: 'b'.repeat(64) }] };
}

test('neutral native release binds to real measured state before dispatch, without creating physics', () => {
  const trial = normalizeUnifiedTrial(fixture()), event = trial.nativeUserEvents[0];
  assert.equal(event.identity.episodeId, 'outer-1');
  assert.equal(event.identity.runId, 'backend-run');
  assert.equal(event.sampleSequence, 5);
  assert.equal(event.sourcePhysicsSequence, 5);
  assert.equal(event.physicsSampleBindingRequired, false);
  assert.equal(trial.samples.length, 10);
});

test('wrong conversation, absent hash-bound source or out-of-trial clock cannot become user permission', () => {
  for (const mutate of [
    event => { event.sessionId = 'other-conversation'; },
    event => { event.sourceArtifactId = 'not-a-source'; },
    event => { event.monotonicMs = 900; },
    event => { event.monotonicMs = 9999; },
    event => { event.kind = 'invented-success'; },
  ]) { const input = fixture(); mutate(input.nativeEvidence.userEvents[0]); assert.throws(() => normalizeUnifiedTrial(input)); }
});

test('late goal/stop/Core outcomes remain in raw logs but cannot rescue the bounded derived trial', () => {
  const input = fixture(); input.nativeEvidence.userEvents = [];
  input.nativeEvidence.submission.messageId = 'task-rpc';
  input.trialBoundary = { schemaVersion: 'clawspine.scene-trial-boundary.v1', taskId: input.taskId, runId: 'backend-run', requestId: 'task-rpc', startMonotonicMs: 1000, endMonotonicMs: 1600 };
  for (const row of input.auditSamples) row.sceneJoints['/World/envs/env_0/scene/fridge/door'].position = row.sequence >= 8 ? 1 : 0;
  input.backendEvents[0].clock = { clockId: 'clock-test', capturedMonotonicMs: 1100 };
  const rawBefore = JSON.stringify(input.auditSamples);
  const trial = normalizeUnifiedTrial(input);
  assert.equal(trial.samples.length, 7);
  assert.ok(trial.samples.every(sample => sample.joints['/world/fridge/door'].position === 0));
  assert.equal(trial.execution.controllerQuiescent, false);
  assert.equal(trial.execution.resourcesReleased, false);
  assert.equal(trial.normalizedFrom.postBoundaryObservationsExcluded, 3);
  assert.equal(JSON.stringify(input.auditSamples), rawBefore, 'the source audit must never be trimmed or mutated');
  assert.equal(input.auditSamples.at(-1).execution.controllerQuiescent, true, 'later actual stop remains in raw source');
});
