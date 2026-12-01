import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { bodyQuiescent, sourceManifest, measuredBoxGoal, evaluateBoxDwell, nativeTrialEvidence,
  physicalTrialEvidence, classifyInfrastructure, NativeTrialSessions, evaluateTrialGoal } from '../scripts/cluster/native-trial.mjs';

const expected = { provider: 'deepseek-official', model: 'deepseek-flash' };
const observed = { observed: true, userSeq: 1, turn: 1, turnEndSeq: 20 };
const event = (seq, type, data) => ({ event: { seq, type, data } });
const model = (seq, content = [{ type: 'text', text: 'Observation received' }], source = expected) => event(seq, 'assistant/message', {
  turn: 1, step: 1, message: { source: { kind: 'model', ...source }, role: 'assistant', content } });
const capture = { kind: 'rgb', simTimeS: 2, sequence: 8, clock: { clockId: 'body-epoch', capturedMonotonicMs: 1500 } };
function directTrace() {
  return { records: [
    event(0, 'request/header', { header: { config: expected } }),
    model(2, [{ type: 'tool-call', id: 'camera-call', name: 'read_camera', arguments: '{}' }]),
    event(3, 'tool/call', { turn: 1, step: 1, callId: 'camera-call', name: 'read_camera', arguments: '{}' }),
    event(4, 'tool/result', { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'camera-call' }, content: [
      { type: 'tool-result', toolCallId: 'camera-call', isError: false, content: [
        { type: 'text', text: JSON.stringify(capture) }, { type: 'image', image: { id: 'actual-host-attachment-fixture' } }] }] } }),
    model(5),
  ] };
}

test('actual provider/model comes only from native model-source messages, not headers or selected label', () => {
  const trace = directTrace();
  assert.equal(nativeTrialEvidence(trace, observed, expected).modelConfirmed, true);
  trace.records[1].event.data.message.source.model = 'different-model';
  assert.equal(nativeTrialEvidence(trace, observed, expected).modelConfirmed, false);
  assert.equal(nativeTrialEvidence({ records: [trace.records[0]] }, observed, expected).modelConfirmed, false);
  trace.records[1].event.data.message.source.kind = 'plugin';
  trace.records[4].event.data.message.source.kind = 'plugin';
  assert.equal(nativeTrialEvidence(trace, observed, expected).modelResponses, 0);
});

test('counts correlated returned images and subsequent model continuation, not assistant claims', () => {
  const trace = directTrace(), result = nativeTrialEvidence(trace, observed, expected);
  assert.equal(result.returnedImages, 1);
  assert.equal(result.images[0].simTimeS, 2);
  assert.equal(result.modelAfterObservation, true);
  trace.records[3].event.data.message.source.callId = 'unrelated';
  assert.equal(nativeTrialEvidence(trace, observed, expected).returnedImages, 0);
  assert.equal(nativeTrialEvidence({ records: [model(2, [{ type: 'image', image: {} }])] }, observed, expected).returnedImages, 0);
  assert.equal(nativeTrialEvidence(directTrace(), { ...observed, turnEndSeq: 3 }, expected).returnedImages, 0);
});

test('ordinary Code Mode nested calls retain host provenance and are not a separate agent protocol', () => {
  const dispatch = { rootCallId: 'code-call', parentCallId: 'code-call', subCallId: 'nested-camera', name: 'read_camera', arguments: {} };
  const trace = { records: [model(2, [{ type: 'tool-call', id: 'code-call', name: 'run_code', arguments: '{}' }]),
    event(3, 'tool/call', { turn: 1, step: 1, callId: 'code-call', name: 'run_code', arguments: '{}' }),
    event(4, 'tool/ptc-dispatch-start', dispatch), event(5, 'tool/ptc-dispatch', { ...dispatch, isError: false,
      content: [{ type: 'text', text: JSON.stringify(capture) }, { type: 'image', image: {} }] }), model(6)] };
  const result = nativeTrialEvidence(trace, observed, expected);
  assert.equal(result.nestedToolResults, 1); assert.equal(result.returnedImages, 1);
  trace.records[3].event.data.rootCallId = 'unrelated';
  assert.equal(nativeTrialEvidence(trace, observed, expected).returnedImages, 0);
});

function sessionFixture(rows) {
  const snapshots = new Map(rows.map(row => [row.sessionId, { header: { id: row.sessionId, parentSession: row.parentSessionId,
    origin: row.origin, isSeeded: false, cwd: '/same-workspace' }, cursor: 0, records: [], hasMore: false }]));
  const calls = [];
  const client = {
    sessions: async () => ({ items: rows }),
    subagents: async parent => ({ entries: rows.filter(row => row.parentSessionId === parent && row.origin === 'subagent')
      .map(row => ({ kind: 'child', id: row.sessionId, mode: row.mode ?? 'continuable', activity: row.running ? 'running' : 'inactive' })) }),
    snapshot: async (id, options) => { calls.push(['snapshot', id, options.address]); if (!snapshots.has(id)) throw new Error('missing'); return snapshots.get(id); },
    cancel: async id => { calls.push(['cancel', id]); return { accepted: true }; },
    interruptSubagent: async address => { calls.push(['interrupt', address]); return { accepted: true }; },
  };
  return { client, rows, snapshots, calls, collector: new NativeTrialSessions(client, 'root') };
}

test('collects unordered native descendants by durable parent identity, never merely by shared cwd', async () => {
  const fixture = sessionFixture([
    { sessionId: 'grandchild', parentSessionId: 'child', origin: 'subagent', running: false },
    { sessionId: 'root', running: false },
    { sessionId: 'child', parentSessionId: 'root', origin: 'subagent', running: true },
    { sessionId: 'unrelated', cwd: '/same-workspace', running: true },
  ]);
  const summary = await fixture.collector.refresh();
  assert.deepEqual([...fixture.collector.ids()].sort(), ['child', 'grandchild', 'root']);
  assert.equal(summary.allIdle, false);
  assert.equal(summary.missingAncestryOrSnapshot, false);
  assert.equal(summary.unattributed[0].sessionId, 'unrelated');
  assert.match(summary.unattributed[0].reason, /cwd-is-not-lineage/);
  assert.equal(fixture.calls.some(row => row[1] === 'unrelated'), false);
  assert.deepEqual(fixture.calls.find(row => row[0] === 'snapshot' && row[1] === 'grandchild')[2],
    { kind: 'subagent', parentSessionId: 'child', childSessionId: 'grandchild', mode: 'continuable' });
});

test('root turn ending cannot settle an active child or an open child turn', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: false },
    { sessionId: 'child', parentSessionId: 'root', origin: 'subagent', running: true }]);
  fixture.snapshots.get('root').records = [event(0, 'turn/start', { turn: 1 }), event(1, 'turn/end', { turn: 1 })];
  fixture.snapshots.get('child').records = [event(0, 'turn/start', { turn: 1 })];
  assert.equal((await fixture.collector.refresh()).allIdle, false);
  fixture.rows[1].running = false;
  assert.equal((await fixture.collector.refresh()).allIdle, false);
  fixture.snapshots.get('child').records.push(event(1, 'turn/end', { turn: 1 }));
  assert.equal((await fixture.collector.refresh()).allIdle, true);
});

test('public child catalog discovers a cold child absent from the generic list, without guessing its mode', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: false }]);
  fixture.client.subagents = async parent => ({ entries: parent === 'root'
    ? [{ kind: 'child', id: 'cold-child', mode: 'one-shot', activity: 'inactive' }] : [] });
  fixture.snapshots.set('cold-child', { header: { id: 'cold-child', parentSession: 'root', origin: 'subagent', isSeeded: false }, records: [], cursor: 0 });
  const summary = await fixture.collector.refresh();
  assert.equal(summary.allIdle, true);
  assert.deepEqual(fixture.calls.find(row => row[1] === 'cold-child')[2],
    { kind: 'subagent', parentSessionId: 'root', childSessionId: 'cold-child', mode: 'one-shot' });
});

test('missing ancestry or child snapshots are explicit missing evidence, never an invented clean settlement', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: false },
    { sessionId: 'orphan', origin: 'subagent', running: true }]);
  const unknown = await fixture.collector.refresh();
  assert.equal(unknown.missingAncestryOrSnapshot, true); assert.equal(unknown.allIdle, false);
  assert.deepEqual([...fixture.collector.ids()], ['root']);
  fixture.rows[1].parentSessionId = 'root'; fixture.snapshots.delete('orphan');
  const missing = await fixture.collector.refresh();
  assert.equal(missing.missingAncestryOrSnapshot, true);
  assert.ok(missing.sessions.find(row => row.sessionId === 'orphan').snapshotError);
});

test('child evidence excludes inherited root messages and records alternative child model routes independently', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: false },
    { sessionId: 'child', parentSessionId: 'root', origin: 'subagent', running: false }]);
  Object.assign(fixture.snapshots.get('root'), directTrace());
  const child = fixture.snapshots.get('child'); child.header.isSeeded = true;
  const own = directTrace().records.slice(1).map(row => ({ event: { ...row.event, seq: row.event.seq + 10 } }));
  for (const row of own) if (row.event.type === 'assistant/message') row.event.data.message.source.model = 'child-selected-model';
  child.records = [...directTrace().records, event(10, 'session/end-seed', { inherited: true }), ...own];
  child.projections = { values: { subagent: { seq: 11, mode: 'continuable' } } };
  await fixture.collector.refresh();
  const proof = fixture.collector.evidence(observed, expected);
  assert.equal(proof.modelConfirmed, true);
  assert.equal(proof.modelResponses, 4); assert.equal(proof.returnedImages, 2);
  assert.deepEqual(proof.images.map(row => row.sessionId), ['root', 'child']);
  assert.equal(proof.sessions.find(row => row.sessionId === 'child').actualModels[0].model, 'child-selected-model');
  child.records = own; delete child.projections;
  assert.equal(fixture.collector.evidence(observed, expected).missingEvidence, true);
});

test('cancels continuable descendants via native parent-address control; one-shot cancellation is owned by its ancestor', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: true },
    { sessionId: 'child', parentSessionId: 'root', origin: 'subagent', running: true },
    { sessionId: 'one-shot', parentSessionId: 'child', origin: 'subagent', mode: 'one-shot', running: true }]);
  await fixture.collector.refresh();
  const receipts = await fixture.collector.cancel();
  assert.ok(fixture.calls.some(row => row[0] === 'cancel' && row[1] === 'root'));
  assert.deepEqual(fixture.calls.find(row => row[0] === 'interrupt')[1],
    { kind: 'subagent', parentSessionId: 'root', childSessionId: 'child', mode: 'continuable' });
  assert.equal(fixture.calls.some(row => row[0] === 'cancel' && row[1] === 'one-shot'), false);
  assert.equal(receipts.find(row => row.sessionId === 'one-shot').accepted, null);
});

test('boundary capture retains pre-cancel session cuts despite late discovery and later tool replies', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: true }]);
  fixture.snapshots.set('root', { ...directTrace(), header: { id: 'root', isSeeded: false }, cursor: 5 });
  await fixture.collector.refresh();
  const frozen = fixture.collector.capture();
  fixture.rows.push({ sessionId: 'late-child', parentSessionId: 'root', origin: 'subagent', running: false });
  fixture.snapshots.set('late-child', { ...directTrace(), header: { id: 'late-child', parentSession: 'root', origin: 'subagent', isSeeded: false }, cursor: 5 });
  fixture.snapshots.set('root', { header: { id: 'root', isSeeded: false }, records: [], cursor: 20 });
  await fixture.collector.refresh();
  assert.deepEqual([...frozen.ids()], ['root']);
  assert.equal(frozen.evidence(observed, expected).returnedImages, 1);
  assert.equal(frozen.summary().sessions[0].cursor, 5);
  assert.equal(fixture.collector.ids().has('late-child'), true);
});

test('collection limits are explicit evidence limits, not silent disappearance of extra descendants', async () => {
  const fixture = sessionFixture([{ sessionId: 'root', running: false },
    { sessionId: 'child', parentSessionId: 'root', origin: 'subagent', running: false },
    { sessionId: 'extra', parentSessionId: 'root', origin: 'subagent', running: true }]);
  fixture.collector.maxSessions = 2;
  const summary = await fixture.collector.refresh();
  assert.equal(summary.limitReached, true); assert.equal(summary.missingAncestryOrSnapshot, true);
  assert.equal(summary.allIdle, false); assert.equal(summary.sessions.length, 2);
});

test('missing execution data is not quiescence; body counters bind actual session, epoch and boundary', () => {
  assert.equal(bodyQuiescent({}), false);
  assert.equal(bodyQuiescent({ execution: { status: 'idle', resourcesReleased: true } }), true);
  assert.equal(bodyQuiescent({ execution: null }), false);
  const idle = { execution: null, controlSource: 'authoring-hold', measurements: { linearSpeedMps: .08, angularSpeedRadps: .01, upperJointSpeedRadps: .02 } };
  assert.equal(bodyQuiescent(idle), true);
  assert.equal(bodyQuiescent({ ...idle, controlSource: 'whole-body-joint-velocity-homie-v2' }), false);
  const initial = { robotId: 'g1', clock: { clockId: 'body-epoch', capturedMonotonicMs: 1000 }, sequence: 1, simTimeS: 1,
    pose: { position: { x: 0, y: 0, z: .75 } }, joints: { arm: { position: 0 } } };
  const execution = { executionId: 'motion-1', identity: { sourceSessionId: 'native-session', robotId: 'g1' }, wholeBodyControlSteps: 0 };
  const latest = { ...initial, clock: { ...initial.clock, capturedMonotonicMs: 2000 }, sequence: 30, simTimeS: 2,
    execution: { ...execution, wholeBodyControlSteps: 25 }, pose: { position: { x: .1, y: 0, z: .75 } }, joints: { arm: { position: .2 } } };
  const events = [
    { event: 'execution-admitted', clock: { ...initial.clock, capturedMonotonicMs: 1200 }, execution },
    { event: 'execution-admitted', clock: { ...initial.clock, capturedMonotonicMs: 1300 }, execution: { ...execution, executionId: 'foreign', identity: { ...execution.identity, sourceSessionId: 'other' } } },
    { event: 'robot-control', clock: { ...initial.clock, capturedMonotonicMs: 1400 }, executionId: 'motion-1', nextPhysicsSequence: 2 },
    { event: 'execution-admitted', clock: { ...initial.clock, capturedMonotonicMs: 2100 }, execution: { ...execution, executionId: 'after-boundary' } },
  ];
  const result = physicalTrialEvidence(events, initial, latest, 'native-session');
  assert.equal(result.admissions, 1); assert.equal(result.executedControlSteps, 25); assert.equal(result.sampledControlRecords, 1);
  assert.equal(result.changedPhysicsObservation, true); assert.equal(result.baseDisplacementM, .1); assert.equal(result.maxJointDisplacementRad, .2);
  const children = physicalTrialEvidence(events, initial, latest, new Set(['native-session', 'other']));
  assert.equal(children.admissions, 2);
  assert.deepEqual(children.executionSessions.map(row => row.sessionId), ['native-session', 'other']);
});

test('no-action/refusal is not-covered, while infrastructure pass requires real complete image-action-feedback loop', () => {
  const result = { status: 'settled', nativePromptAccepted: true, nativeUserObserved: true, humanStopConfirmed: true, finalBodyQuiescent: true,
    native: nativeTrialEvidence(directTrace(), observed, expected), initialSimTimeS: 1,
    physical: { admissions: 0, executedControlSteps: 0, changedPhysicsObservation: false, clockId: 'body-epoch', firstAdmissionMonotonicMs: null } };
  assert.equal(classifyInfrastructure(result).communicationPassed, true);
  assert.equal(classifyInfrastructure(result).infrastructureStatus, 'not-covered');
  Object.assign(result.physical, { admissions: 1, executedControlSteps: 5, changedPhysicsObservation: true, firstAdmissionMonotonicMs: 1200 });
  assert.equal(classifyInfrastructure(result).infrastructurePassed, true);
  result.native.images[0].capturedMonotonicMs = 1100;
  assert.equal(classifyInfrastructure(result).infrastructureStatus, 'not-covered');
  result.native.modelConfirmed = false;
  assert.equal(classifyInfrastructure(result).infrastructureStatus, 'failed');
});

function stableBoxSample(sequence, simTimeS) {
  return { runId: 'run', clock: { clockId: 'epoch' }, sequence, simTimeS,
    execution: { status: 'stopped', controllerQuiescent: true, resourcesReleased: true },
    objects: { brown_box: { bounds: { min: [.1, .1, .05], max: [.2, .2, .25] }, linearVelocity: [0, 0, 0] },
      blue_sorting_bin: { bounds: { min: [0, 0, 0], max: [1, 1, .15] } } },
    contacts: { object_touch: { object: 'brown_box', available: true, source: 'actual-PhysX-contact-sensor',
      filterPrimPaths: ['/World/envs/env_0/Robot/left_hand_palm_link', '/World/envs/env_0/Robot/right_hand_palm_link', '/World/envs/env_0/blue_sorting_bin/Geometry/bin'],
      forceMatrixWorldN: [[[0, 0, 0], [0, 0, 0], [0, 0, 2]]] } } };
}

test('AABB placement requires released/bin-support observations and real simulation dwell before cleanup', () => {
  const samples = [stableBoxSample(1, 1), stableBoxSample(2, 1.3), stableBoxSample(3, 1.6)];
  assert.equal(measuredBoxGoal(samples[0]).passed, null);
  assert.equal(evaluateBoxDwell(samples).passed, true);
  assert.equal(evaluateBoxDwell([samples[0], samples[0], samples[0]]).passed, null);
  samples[2].contacts.object_touch.forceMatrixWorldN[0][0] = [0, 0, 2];
  assert.equal(evaluateBoxDwell(samples).passed, null);
  samples[2].objects.brown_box.bounds.min[2] = -.7;
  assert.equal(evaluateBoxDwell(samples).passed, false);
});

test('generated source hashes stream bounded text and exclude secrets, pictures, symlinks and oversized files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clawspine-source-proof-'));
  try {
    await mkdir(join(root, 'media')); await writeFile(join(root, 'media', 'image.json'), 'transient');
    await writeFile(join(root, 'reflex.py'), 'def step(obs): return obs\n');
    await writeFile(join(root, '.env'), 'DEEPSEEK_API_KEY=fixture-not-real');
    await writeFile(join(root, 'credentials.json'), '{"key":"fixture-not-real"}');
    await writeFile(join(root, 'huge.ts'), 'x'.repeat(200000));
    await writeFile(join(root, 'binary.js'), Buffer.from([0, 1, 2]));
    await writeFile(join(root, 'image.png'), Buffer.from([1, 2, 3]));
    await symlink(join(root, 'reflex.py'), join(root, 'alias.py'));
    const result = await sourceManifest(root, { maxFileBytes: 100000 });
    assert.deepEqual(Object.keys(result.files), ['reflex.py']);
    assert.equal(result.files['reflex.py'].sha256, createHash('sha256').update('def step(obs): return obs\n').digest('hex'));
    assert.equal(result.contentStored, false);
    assert.ok(result.omitted['file-size-limit']); assert.ok(result.omitted['private-or-transient']);
    assert.doesNotMatch(JSON.stringify(result), /fixture-not-real|def step/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

// An unscored navigation admission must not inherit Galileo box semantics.
test('outer trial evaluator supports unscored navigation and rejects ambiguous scores', async () => {
  const samples = [{ pose: { position: { x: 0, y: 0, z: 0 } } }];
  let received;
  assert.deepEqual(await evaluateTrialGoal(samples, async rows => {
    received = rows; return { passed: null, reason: 'unscored-navigation-admission' };
  }), { passed: null, reason: 'unscored-navigation-admission' });
  assert.equal(received, samples);
  assert.deepEqual(await evaluateTrialGoal([]), measuredBoxGoal({}));
  for (const evaluator of [null, () => true, () => ({ passed: 'true' }), () => ({})])
    await assert.rejects(evaluateTrialGoal(samples, evaluator), /OUTER_EVALUATOR/);
});
