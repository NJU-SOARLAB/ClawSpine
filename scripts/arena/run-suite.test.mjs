import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { findMissionTerminal, findNativeSubmission, parseSuiteArguments, projectNativeTrace,
  requireNoAuthority, runOneTask, validatePhysicalJoin, verifyRenderEvidence } from './run-suite.mjs';
import { readTaskSuite, summarizeTaskSuite } from './task-suite.mjs';
import { materializeNativeSubmissionArguments, missionSubmissionValidationReason }
  from '../../packages/mission-operator/dist/submission-validation.js';

function snapshot(events) { return { header: { id: 'test-session' }, cursor: events.length,
  hasMore: false, records: events.map((event) => ({ type: 'event', event })) }; }
function operatorEvents() { return [
  { seq: 1, type: 'turn/start', time: 1, data: { turn: 1 } },
  { seq: 2, type: 'user/message', time: 2, data: { source: { kind: 'user', rpcId: 'test-request' }, content: [{ type: 'text', text: 'test instruction' }] } },
  { seq: 3, type: 'tool/call', time: 3, data: { turn: 1, callId: 'test-submit', name: 'submit_mission' } },
  { seq: 4, type: 'tool/result', time: 4, data: { turn: 1, message: { content: [{ type: 'tool-result', toolCallId: 'test-submit',
    content: [{ type: 'text', text: JSON.stringify({ missionRunId: 'test-mission', status: 'succeeded' }) }] }] } } },
  { seq: 5, type: 'turn/end', time: 5, data: { turn: 1 } },
]; }
function physicalFixture() {
  const task = readTaskSuite().suite.tasks[0];
  const goal = { taskId: task.taskId, objectId: 'brown_box', sourceId: 'shelf', destinationId: 'blue_sorting_bin' };
  const identity = { robotId: 'test-g1', runId: 'test-hr-run', sourceSessionId: 'test-hr-session', episodeId: 'test-episode', physicalInvocationId: 'test-exec', ownerId: 'test-owner' };
  // Synthetic structural fixtures only. The real native reader is independently
  // required to verify model-sourced journal events before this join is called.
  const policy = { provider: 'nvidia-gr00t', model: 'GN1x-Tuned-Arena-G1-Loco-Manipulation/gn1_6', checkpointSha256: 'a'.repeat(64), controller: 'homie_v2', embodiment: 'g1_wbc_joint_43dof', executionMode: 'live' };
  const receipt = { protocol: 'clawspine.manipulation-execution-receipt.v1', robotId: identity.robotId, runId: identity.runId,
    sourceSessionId: identity.sourceSessionId, episodeId: identity.episodeId, physicalInvocationId: identity.physicalInvocationId, policy };
  const physical = { schema: 'clawspine.arena-native-vla-physical-contacts.v1', goal, identity, episodeId: identity.episodeId,
    policy, coreReceipt: receipt, resourcesReleased: true, initialResetOnly: true,
    scenarioPreparation: { poseWritesOnlyBeforeAdmission: true, environmentResetCountThisPreparation: 1, scenario: task },
    modelRpc: { attempted: 1, completed: 1 }, physicsSamples: 20, nativeControlSteps: 10,
    actualJointNames: Array.from({ length: 43 }, (_, index) => `test${index}`), setup: { supportSleep: { enabled: true } },
    witness: { episodeId: identity.episodeId, ok: true, graspVerified: true, transportVerified: true,
      placementVerified: true, releaseVerified: true, stopped: true, resourcesReleased: false, policyQueryCount: 1 },
    physicalDemoAccepted: true, harnessAccepted: true };
  const native = { protocol: 'clawspine.live-manipulation-receipt.v1', ok: true, physical: receipt,
    nativeVerification: { actualNativeDshUserMessage: true, actualMissionAndManipulationLlmRequests: true } };
  const backendEvents = [{ event: 'admitted', admission: { identity, goal, policy } },
    { event: 'native-model-query', identity, policy, sequence: 1 }, { event: 'core-release-acknowledged', receipt }];
  return structuredClone({ task, native, physical, coreReceipt: receipt, backendEvents });
}

test('scored mode requires real selected-window inputs and cannot select a favorable subset', () => {
  const args = ['--run-dir', '/test/run', '--output', '/test/new', '--mode', 'scored'];
  assert.throws(() => parseSuiteArguments(args), /capture requires/);
  const capture = ['--window-id', '0x123', '--display', ':99', '--xauthority', '/test/Xauthority'];
  assert.throws(() => parseSuiteArguments([...args, ...capture]), /render-verification/);
  const full = [...args, ...capture, '--render-verification', '/test/render.json'];
  assert.equal(parseSuiteArguments(full).capture.windowId, 0x123);
  assert.throws(() => parseSuiteArguments([...full, '--task-id', 'arena-task-01']), /entire fixed/);
  assert.equal(parseSuiteArguments(['--run-dir', '/test/run', '--output', '/test/new', '--mode', 'rehearsal']).capture, undefined);
});

test('native submission joins exact user request and one structured submit result, not idle or prose', () => {
  assert.deepEqual(findNativeSubmission(snapshot(operatorEvents()), 'foreign'), { observed: false, settled: false });
  const value = findNativeSubmission(snapshot(operatorEvents()), 'test-request');
  assert.equal(value.settled, true); assert.equal(value.userText, 'test instruction');
  assert.equal(value.submission.value.missionRunId, 'test-mission');
  assert.equal(findNativeSubmission(snapshot(operatorEvents().slice(0, -1)), 'test-request').settled, false);
  const noTool = operatorEvents().filter((event) => !event.type.startsWith('tool/'));
  assert.equal(findNativeSubmission(snapshot(noTool), 'test-request').submission, null);
});

test('duplicate submissions and interjected users cannot be hidden as one scored attempt', () => {
  const duplicate = [...operatorEvents().slice(0, -1), { seq: 4.5, type: 'tool/call', data: { turn: 1, name: 'submit_mission', callId: 'retry' } }, operatorEvents().at(-1)];
  assert.throws(() => findNativeSubmission(snapshot(duplicate), 'test-request'), /Multiple Mission/);
  const interjected = [...operatorEvents().slice(0, -1), { seq: 4.5, type: 'user/message', data: { source: { kind: 'user', rpcId: 'second' } } }, operatorEvents().at(-1)];
  assert.throws(() => findNativeSubmission(snapshot(interjected), 'test-request'), /Another native user/);
});

function correctedOperatorEvents(raw = '{"objective":') {
  const original = operatorEvents();
  const reason = missionSubmissionValidationReason(materializeNativeSubmissionArguments(raw));
  return [
    { seq: 0, type: 'request/header', data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-flash' } } } },
    ...original.slice(0, 2),
    { seq: 2.1, type: 'assistant/message', data: { turn: 1, step: 1,
      message: { source: { kind: 'model', provider: 'deepseek-official', model: 'deepseek-flash' },
        content: [{ type: 'tool-call', id: 'bad-json', name: 'submit_mission', arguments: raw }] }, stream: [] } },
    { seq: 2.2, type: 'tool/call', data: { turn: 1, step: 1, callId: 'bad-json', name: 'submit_mission', arguments: raw } },
    { seq: 2.3, type: 'tool/result', data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'bad-json' },
      content: [{ type: 'tool-result', toolCallId: 'bad-json', isError: true, content: [{ type: 'text', text: `Error: ${reason}` }] }] } } },
    ...original.slice(2),
  ];
}

test('runner accepts exactly one actual submission after a proven raw-JSON host guard rejection', () => {
  const events = correctedOperatorEvents();
  const value = findNativeSubmission(snapshot(events), 'test-request');
  assert.equal(value.submission.value.missionRunId, 'test-mission');
  assert.equal(value.rejectedOperatorCalls.length, 1);
  assert.equal(value.rejectedOperatorCalls[0].countedAsMissionRetry, false);
  assert.equal(findNativeSubmission(snapshot(events.slice(0, 6)), 'test-request').submission, null);
});

for (const [label, mutate] of [
  ['no raw violation', events => { events[4].data.arguments = '{}'; }],
  ['forged generic error', events => { events[5].data.message.content[0].content[0].text = 'Error: invalid arguments'; }],
  ['non-host result', events => { events[5].data.message.source.kind = 'model'; }],
  ['result metadata side effect', events => { events[5].data.meta = {}; }],
  ['native or domain error code', events => { events[5].data.error = { code: 'INVALID_ARGS' }; }],
  ['prose-only model source', events => { delete events[3].data.stream; }],
  ['unverified provider', events => { events[0].data.header.config.provider = 'offline-test'; }],
  ['mismatched raw model arguments', events => { events[3].data.message.content[0].arguments += ' '; }],
  ['correction before guard result', events => { events[5].seq = 3.5; }],
]) test(`runner never permits multiple attempts through ${label}`, () => {
  const events = correctedOperatorEvents(); mutate(events);
  assert.throws(() => findNativeSubmission(snapshot(events), 'test-request'), /Multiple Mission|preceded its proven/);
});

test('a pending, rejected or cancelled valid attempt still consumes the one-submission allowance', () => {
  for (const status of ['pending', 'rejected', 'cancelled']) {
    const events = correctedOperatorEvents();
    events[4].data.arguments = JSON.stringify({ objective: 'valid' });
    events[3].data.message.content[0].arguments = events[4].data.arguments;
    if (status === 'pending') events.splice(5, 1);
    else events[5].data.message.content[0].content[0].text = `Error: ${status}`;
    assert.throws(() => findNativeSubmission(snapshot(events), 'test-request'), /Multiple Mission/);
  }
});

test('settlement requires the containing start and its exact numbered end, not an arbitrary later end', () => {
  const original = operatorEvents();
  const foreignEnd = { seq: 4.5, time: 4.5, type: 'turn/end', data: { turn: 99 } };
  const waiting = findNativeSubmission(snapshot([...original.slice(0, -1), foreignEnd]), 'test-request');
  assert.equal(waiting.settled, false); assert.equal(waiting.turn, 1); assert.equal(waiting.turnStartSeq, 1);
  const completed = findNativeSubmission(snapshot([...original.slice(0, -1), foreignEnd, original.at(-1)]), 'test-request');
  assert.equal(completed.settled, true); assert.equal(completed.turnEndSeq, 5);
  assert.throws(() => findNativeSubmission(snapshot(original.slice(1)), 'test-request'), /containing turn\/start/);
  assert.throws(() => findNativeSubmission(snapshot([...original, { ...original.at(-1), seq: 6 }]), 'test-request'), /Duplicate matching/);
});

test('a later turn cannot supply the first request submission or terminal boundary', () => {
  const events = [
    { seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } },
    operatorEvents()[1], { seq: 3, time: 3, type: 'turn/end', data: { turn: 1 } },
    { seq: 4, time: 4, type: 'turn/start', data: { turn: 2 } },
    { seq: 5, time: 5, type: 'user/message', data: { source: { kind: 'user', rpcId: 'next-request' }, content: [{ type: 'text', text: 'next task' }] } },
    { ...operatorEvents()[2], seq: 6, data: { ...operatorEvents()[2].data, turn: 2 } },
    { ...operatorEvents()[3], seq: 7, data: { ...operatorEvents()[3].data, turn: 2 } },
    { seq: 8, time: 8, type: 'turn/end', data: { turn: 2 } },
  ];
  const first = findNativeSubmission(snapshot(events), 'test-request');
  assert.equal(first.settled, true); assert.equal(first.submission, null); assert.equal(first.turnEndSeq, 3);
  const next = findNativeSubmission(snapshot(events), 'next-request');
  assert.equal(next.turn, 2); assert.equal(next.turnStartSeq, 4); assert.equal(next.turnEndSeq, 8);
  assert.equal(next.submission.value.missionRunId, 'test-mission');
  assert.throws(() => findNativeSubmission(snapshot(events.filter((event) => event.seq !== 3)), 'test-request'), /advanced without/);
});

test('an already-ended turn or a preceding user in the same turn cannot own a fresh scored input', () => {
  const stale = [{ seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'turn/end', data: { turn: 1 } }, operatorEvents()[1]];
  assert.throws(() => findNativeSubmission(snapshot(stale), 'test-request'), /containing turn\/start/);
  const interjected = [operatorEvents()[0], { seq: 1.5, type: 'user/message', data: { source: { kind: 'user', rpcId: 'earlier' } } }, ...operatorEvents().slice(1)];
  assert.throws(() => findNativeSubmission(snapshot(interjected), 'test-request'), /Another native user/);
});

test('Mission status comes from exact native terminal metadata; assistant success prose is irrelevant', () => {
  const prose = snapshot([{ seq: 1, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Success' }] } } }]);
  assert.equal(findMissionTerminal(prose, 'test-mission'), undefined);
  const terminal = { seq: 4, time: 2, type: 'tool/result', data: { meta: { kind: 'clawspine.terminal-result.v1',
    terminalResult: 'mission-commit', correlationId: 'test-mission', parameters: { missionRunId: 'test-mission', state: 'blocked' } } } };
  assert.equal(findMissionTerminal(snapshot([terminal]), 'test-mission').state, 'blocked');
  assert.equal(findMissionTerminal(snapshot([terminal]), 'foreign'), undefined);
});

test('private trace projection excludes request headers, system content and raw provider streams', () => {
  const trace = projectNativeTrace(snapshot([{ seq: 1, type: 'request/header', data: { authorization: 'test-only-secret' } },
    { seq: 2, type: 'assistant/message', data: { stream: ['test-only-raw'], message: { content: [] } } },
    { seq: 3, type: 'user/message', data: { source: { kind: 'plugin' }, content: ['test-only-system'] } }]));
  const serialized = JSON.stringify(trace);
  assert.equal(serialized.includes('test-only-secret'), false); assert.equal(serialized.includes('test-only-raw'), false);
  assert.equal(serialized.includes('test-only-system'), false);
});

test('physical join requires exact one admission, real query correlation and strict independent fields', () => {
  const value = physicalFixture();
  assert.equal(validatePhysicalJoin(value).actualVlaQueries, true);
  assert.equal(validatePhysicalJoin(value).independentPhysicalReplayCompleted, false);
  for (const mutate of [
    (x) => { x.physical.identity.runId = 'foreign'; },
    (x) => { x.physical.witness.transportVerified = false; },
    (x) => { x.physical.resourcesReleased = false; },
    (x) => { x.backendEvents.push(x.backendEvents[0]); },
    (x) => { x.backendEvents = x.backendEvents.filter((event) => event.event !== 'native-model-query'); },
    (x) => { x.physical.scenarioPreparation.environmentResetCountThisPreparation = 2; },
    (x) => { x.native.physical.policy.executionMode = 'test'; },
  ]) { const candidate = physicalFixture(); mutate(candidate); assert.throws(() => validatePhysicalJoin(candidate)); }
});

test('a native no-submission failure is retained after exactly one input, without physical administration or retries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clawspine-suite-unit-'));
  try {
    const task = readTaskSuite().suite.tasks[0];
    let requestId, submitted = 0;
    const client = { agents: async () => ({ agents: [{ robotId: 'test-g1', pluginId: 'mission-operator', status: 'idle', sessionId: 'test-session' }] }),
      submitMission: async (_robotId, text, options) => {
        submitted++; requestId = options.requestId; assert.equal(text, task.instruction);
        return { accepted: true, requestId, sessionId: 'test-session', submittedAtMs: Date.now() };
      },
      snapshot: async () => snapshot([{ seq: 0, type: 'turn/start', time: Date.now(), data: { turn: 1 } },
      { seq: 1, type: 'user/message', time: Date.now(),
        data: { source: { kind: 'user', rpcId: requestId }, content: [{ type: 'text', text: task.instruction }] } },
      { seq: 2, type: 'turn/end', time: Date.now(), data: { turn: 1 } }]),
    };
    const backend = async (path) => { assert.equal(path, 'describe'); return { scenario: { taskId: task.taskId },
      goals: [{ taskId: task.taskId, objectId: 'brown_box', sourceId: 'shelf', destinationId: 'blue_sorting_bin' }] }; };
    const output = join(directory, 'task');
    const result = await runOneTask({ task, index: 0, run: { robotId: 'test-g1' }, runDir: directory,
      directory: output, client, backend, timeoutMs: 1000 });
    assert.equal(submitted, 1); assert.equal(result.status, 'failed'); assert.equal(result.retryCount, 0);
    assert.equal(result.manualBrowserTyping, false); assert.deepEqual(result.videoViews, []);
    assert.match(result.failure, /without submitting/);
    assert.equal(JSON.parse(await readFile(join(output, 'task-result.json'), 'utf8')).status, 'failed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('all ten remain the denominator even when only one record exists', () => {
  const suite = readTaskSuite().suite;
  const record = { taskId: suite.tasks[0].taskId, status: 'completed', evidence: validatePhysicalJoin(physicalFixture()), videoViews: ['dsh', 'first-person', 'third-person'] };
  const summary = summarizeTaskSuite(suite, [record]);
  assert.equal(summary.plannedTrials, 10); assert.equal(summary.successRate, 0.1); assert.equal(summary.accepted, false);
  assert.equal(summary.tasks.filter((task) => task.status === 'not-run').length, 9);
});

test('render approval is tied to actual screenshot hash, exact window and fresh observation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'clawspine-render-proof-test-'));
  try {
    const screenshotPath = join(directory, 'fixture.png'); await writeFile(screenshotPath, 'explicit test fixture, not an actual captured image');
    const screenshotSha256 = createHash('sha256').update(await readFile(screenshotPath)).digest('hex');
    const proof = { schema: 'clawspine.dsh-three-view-render.v1', runId: 'test', windowId: 123, origin: 'http://127.0.0.1:37915',
      observedAtMs: Date.now(), nativeConversationVisible: true, firstPersonVisible: true, thirdPersonVisible: true,
      verifier: 'unit fixture', method: 'unit-only fixture validation', screenshotPath, screenshotSha256 };
    const file = join(directory, 'proof.json'); await writeFile(file, JSON.stringify(proof));
    await verifyRenderEvidence(file, { origin: proof.origin, runId: 'test', capture: { windowId: 123 } });
    await assert.rejects(verifyRenderEvidence(file, { origin: proof.origin, runId: 'test', capture: { windowId: 999 } }), /exact-window/);
    await writeFile(screenshotPath, 'changed test fixture');
    await assert.rejects(verifyRenderEvidence(file, { origin: proof.origin, runId: 'test', capture: { windowId: 123 } }), /hash mismatch/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('quiescence requires fresh available real Core holders, not cancellation acknowledgement', async () => {
  const client = { agents: async () => ({ agents: [{ robotId: 'test-g1', status: 'idle' }] }),
    telemetry: async () => ({ snapshot: { robotId: 'test-g1', synchronized: true, capturedAtMs: Date.now(),
      availability: { resourceLocks: true }, resourceLocks: [], safety: { state: 'ACTIVE' } } }) };
  const observed = await requireNoAuthority(client, async () => ({ episode: { state: 'completed' } }), 'test-g1', { requireSafetyActive: true });
  assert.equal(observed.episode.state, 'completed');
  await assert.rejects(requireNoAuthority(client, async () => ({ episode: { state: 'stopping' } }), 'test-g1', { timeoutMs: 1 }), /did not quiesce/);
});
