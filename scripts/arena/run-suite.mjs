#!/usr/bin/env node
/** Fixed-denominator native-user task runner. No model/tool/terminal injection. */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { connectArenaDsh } from './dsh-client.mjs';
import { operatorPreDispatchSchemaRejection, readManipulationReceipt } from './read-manipulation-receipt.mjs';
import { readTaskSuite, summarizeTaskSuite } from './task-suite.mjs';

const nativePlugins = ['mission-operator', 'mission-agent', 'hr-manipulation', 'hr-safeguard'];
const views = ['dsh', 'first-person', 'third-person'];
const goalFor = (task) => ({ taskId: task.taskId, objectId: 'brown_box', sourceId: 'shelf', destinationId: 'blue_sorting_bin' });
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const nativeRecord = (snapshot) => snapshot.records.map((record) => record.event).filter(Boolean);
const printableReason = (error) => String(error instanceof Error ? error.message : error).replace(/[\r\n\u0000-\u001f]/gu, ' ').slice(0, 256);
const save = (path, value, exclusive = false) => writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: exclusive ? 'wx' : 'w' });
const report = (text) => process.stdout.write(`[${new Date().toISOString()}] ${text}\n`);

export function parseSuiteArguments(args) {
  const input = {};
  const allowed = new Set(['run-dir', 'window-id', 'display', 'xauthority', 'output', 'mode', 'render-verification', 'task-id', 'max-task-duration-ms']);
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index]?.replace(/^--/u, '');
    if (!args[index]?.startsWith('--') || !allowed.has(key) || input[key] !== undefined
      || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Unknown, repeated, or incomplete suite option');
    input[key] = args[index + 1];
  }
  for (const key of ['run-dir', 'output']) if (!isAbsolute(input[key] ?? '') || resolve(input[key]) === '/') throw new Error(`${key} requires a bounded absolute path`);
  if (!['rehearsal', 'scored'].includes(input.mode)) throw new Error('Explicit --mode rehearsal|scored is required');
  const hasCapture = input['window-id'] !== undefined || input.display !== undefined || input.xauthority !== undefined;
  if (input.mode === 'scored' || hasCapture) {
    if (!/^(0x[0-9a-f]+|[1-9][0-9]*)$/iu.test(input['window-id'] ?? '')
      || !/^:[0-9]+(?:\.[0-9]+)?$/u.test(input.display ?? '') || !isAbsolute(input.xauthority ?? '')) {
      throw new Error('Window capture requires explicit --window-id, local --display and absolute --xauthority');
    }
    const id = Number(input['window-id']);
    if (!Number.isSafeInteger(id) || id < 1 || id > 0xffffffff) throw new Error('Invalid selected X11 window ID');
  }
  if (input.mode === 'scored' && !isAbsolute(input['render-verification'] ?? '')) throw new Error('Scored mode requires --render-verification from actual visual inspection');
  if (input.mode === 'scored' && input['task-id']) throw new Error('Scored mode always runs the entire fixed ten-case suite');
  const timeoutMs = Number(input['max-task-duration-ms'] ?? 900_000);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 900_000) throw new Error('Task deadline must be 1000..900000 ms');
  return { runDir: resolve(input['run-dir']), output: resolve(input.output), mode: input.mode, timeoutMs,
    ...(input['task-id'] ? { taskId: input['task-id'] } : {}),
    ...(input['render-verification'] ? { renderVerification: resolve(input['render-verification']) } : {}),
    ...(hasCapture ? { capture: { windowId: Number(input['window-id']), display: input.display, xauthority: resolve(input.xauthority) } } : {}),
  };
}

async function boundedJson(path, maxBytes = 16_777_216) {
  if ((await stat(path)).size > maxBytes) throw new Error('Artifact JSON exceeds its bounded size');
  return JSON.parse(await readFile(path, 'utf8'));
}
async function fileHash(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function maybeJson(path) {
  try { return await boundedJson(path); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}
async function jsonLines(path, maxBytes = 33_554_432) {
  if ((await stat(path)).size > maxBytes) throw new Error('Artifact JSONL exceeds its bounded size');
  const body = await readFile(path, 'utf8');
  return body.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
}
export async function verifyRenderEvidence(path, { origin, runId, capture, now = Date.now() }) {
  const value = await boundedJson(path, 65536);
  if (value.schema !== 'clawspine.dsh-three-view-render.v1' || value.windowId !== capture.windowId
    || value.origin !== origin || value.runId !== runId
    || !Number.isSafeInteger(value.observedAtMs) || value.observedAtMs > now || now - value.observedAtMs > 600_000
    || !['nativeConversationVisible', 'firstPersonVisible', 'thirdPersonVisible'].every((key) => value[key] === true)
    || typeof value.verifier !== 'string' || !value.verifier.trim() || typeof value.method !== 'string'
    || !isAbsolute(value.screenshotPath ?? '') || !/^[a-f0-9]{64}$/u.test(value.screenshotSha256 ?? '')) {
    throw new Error('Scored capture requires fresh, exact-window, visually inspected native DSH + actual first/third camera evidence');
  }
  if (await fileHash(value.screenshotPath) !== value.screenshotSha256) throw new Error('Visual verification screenshot hash mismatch');
  return value;
}

export function findNativeSubmission(snapshot, requestId) {
  const events = nativeRecord(snapshot);
  const matches = events.filter((event) => event.type === 'user/message'
    && event.data?.source?.kind === 'user' && event.data.source.rpcId === requestId);
  if (matches.length > 1) throw new Error('Duplicate native user message for one fixed task');
  if (!matches.length) return { observed: false, settled: false };
  const user = matches[0];
  const start = events.filter((event) => event.type === 'turn/start' && event.seq < user.seq).at(-1);
  const turn = start?.data?.turn;
  if (!start || !Number.isSafeInteger(turn) || turn < 1
    || events.filter((event) => event.type === 'turn/start' && event.data?.turn === turn).length !== 1
    || events.some((event) => event.type === 'turn/end' && event.data?.turn === turn
      && event.seq > start.seq && event.seq < user.seq)) {
    throw new Error('Native user request has no unique containing turn/start');
  }
  const ends = events.filter((event) => event.type === 'turn/end' && event.data?.turn === turn && event.seq > user.seq);
  if (ends.length > 1) throw new Error('Duplicate matching native turn/end');
  const end = ends[0];
  const nextStart = events.find((event) => event.type === 'turn/start' && event.seq > user.seq);
  if (nextStart && (!end || nextStart.seq < end.seq)) throw new Error('Native turn advanced without its own matching turn/end');
  const through = end?.seq ?? Number.MAX_SAFE_INTEGER;
  const otherUsers = events.filter((event) => event.type === 'user/message' && event.data?.source?.kind === 'user'
    && event.seq > start.seq && event.seq < through && event.seq !== user.seq);
  if (otherUsers.length) throw new Error('Another native user input changed this fixed task turn');
  const calls = events.filter((event) => event.type === 'tool/call' && event.data?.name === 'submit_mission'
    && event.data?.turn === turn && event.seq > user.seq && event.seq < through);
  let submission, validAttempt = false;
  const rejectedOperatorCalls = [];
  for (const [index, call] of calls.entries()) {
    if (validAttempt) throw new Error('Multiple Mission submissions inside one fixed task; no hidden retry permitted');
    const results = events.flatMap((event) => event.type !== 'tool/result' || event.data?.turn !== turn
      || event.seq <= call.seq || event.seq >= through ? [] :
      (event.data?.message?.content ?? []).filter((block) => block.type === 'tool-result' && block.toolCallId === call.data.callId)
        .map((block) => ({ event, block })));
    if (results.length > 1) throw new Error('Duplicate native submit result');
    if (results.length) {
      const { event, block } = results[0];
      const rejection = operatorPreDispatchSchemaRejection(events, call, results[0]);
      if (rejection) {
        if (calls[index + 1] && event.seq >= calls[index + 1].seq) throw new Error('Schema correction preceded its proven host rejection');
        rejectedOperatorCalls.push(rejection);
        continue;
      }
      const values = (block.content ?? []).filter((content) => content.type === 'text').flatMap((content) => {
        try { const value = JSON.parse(content.text); return object(value) ? [value] : []; } catch { return []; }
      });
      submission = { callId: call.data.callId, callSeq: call.seq, resultSeq: event.seq,
        isError: block.isError === true, value: values.find((value) => typeof value.missionRunId === 'string') ?? null };
    }
    // An unknown, pending, native/domain rejected or successful attempt consumes
    // the allowance. Only the exact pure host guard proof above does not.
    validAttempt = true;
  }
  return { observed: true, settled: Boolean(end), userSeq: user.seq, userAtMs: user.time,
    turn, turnStartSeq: start.seq,
    userText: (user.data.content ?? []).filter((content) => content.type === 'text').map((content) => content.text).join('\n'),
    turnEndSeq: end?.seq ?? null, turnEndAtMs: end?.time ?? null, submission: submission ?? null, rejectedOperatorCalls };
}

export function findMissionTerminal(snapshot, missionRunId) {
  const terminals = nativeRecord(snapshot).filter((event) => event.type === 'tool/result'
    && event.data?.meta?.kind === 'clawspine.terminal-result.v1' && event.data.meta.terminalResult === 'mission-commit'
    && event.data.meta.correlationId === missionRunId && event.data.meta.parameters?.missionRunId === missionRunId);
  if (terminals.length > 1) throw new Error('Multiple native Mission terminals for one task');
  const event = terminals[0];
  return event ? { seq: event.seq, time: event.time, ...event.data.meta.parameters } : undefined;
}

/** Native journal projection: omit request headers, system snapshots and raw provider streams. */
export function projectNativeTrace(snapshot) {
  const allowed = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'turn/start', 'turn/end', 'step/start', 'step/end', 'model/selection']);
  return { schema: 'clawspine.native-task-trace.v1', sessionId: snapshot.header.id, cursor: snapshot.cursor,
    hasMore: snapshot.hasMore, records: snapshot.records.filter(({ event }) => allowed.has(event?.type)).map(({ event }) => {
      let data = event.data;
      if (event.type === 'assistant/message') data = { turn: data?.turn, step: data?.step, message: data?.message };
      if (event.type === 'user/message' && data?.source?.kind !== 'user') data = { source: data?.source, contentOmitted: 'host context retained in original private Session' };
      return { seq: event.seq, type: event.type, time: event.time, data };
    }), omitted: ['request headers', 'system prompt snapshots', 'raw provider streams'],
  };
}

export async function startTaskRecorder(capture, task, directory, { timeoutMs = 900_000, spawnImpl = spawn } = {}) {
  const script = fileURLToPath(new URL('../../playground/tools/vla_isaac/record_dsh_window.mjs', import.meta.url));
  const log = createWriteStream(join(directory, 'recorder-process.log'), { flags: 'wx', mode: 0o600 });
  const output = join(directory, 'recording');
  const child = spawnImpl(process.execPath, [script, '--window-id', String(capture.windowId), '--display', capture.display,
    '--task-id', task.taskId, '--output', output, '--duration', String(Math.min(1800, Math.ceil(timeoutMs / 1000) + 60)), '--fps', '15'],
  { env: { PATH: process.env.PATH, DISPLAY: capture.display, XAUTHORITY: capture.xauthority }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(log); child.stderr.pipe(log);
  let text = '', ready, logFailure;
  log.once('error', (error) => { logFailure = printableReason(error); child.kill('SIGINT'); });
  const exited = new Promise((resolveExit) => { child.once('close', (code) => { log.end(); resolveExit(code); }); child.once('error', () => resolveExit(-1)); });
  const readiness = new Promise((resolveReady, reject) => {
    const timer = setTimeout(() => reject(new Error('Selected-window encoder never observed a frame')), 20_000);
    child.once('error', (error) => { clearTimeout(timer); reject(error); });
    child.once('close', () => { clearTimeout(timer); if (!ready) reject(new Error('Selected-window recorder exited before readiness')); });
    child.stdout.on('data', (chunk) => {
      text += chunk;
      const lines = text.split('\n'); text = lines.pop() ?? '';
      for (const line of lines) if (line.startsWith('CLAWSPINE_WINDOW_RECORDING_READY ')) {
        try {
          const value = JSON.parse(line.slice('CLAWSPINE_WINDOW_RECORDING_READY '.length));
          if (value.taskId !== task.taskId || value.windowId !== capture.windowId || !(value.framesEncoded > 0)
            || !Number.isSafeInteger(value.firstEncoderProgressAtMs)) throw new Error('Recorder readiness identity mismatch');
          ready = value; clearTimeout(timer); resolveReady(value);
        } catch (error) { clearTimeout(timer); reject(error); }
      }
      if (text.length > 65536) { clearTimeout(timer); reject(new Error('Recorder emitted an oversized line')); }
    });
  });
  async function finish() {
    if (child.exitCode === null) child.kill('SIGINT');
    let timer;
    const code = await Promise.race([exited, new Promise((resolveTimeout) => {
      timer = setTimeout(() => { child.kill('SIGKILL'); resolveTimeout(-1); }, 20_000);
    })]);
    clearTimeout(timer);
    const evidence = await maybeJson(join(output, 'recording.json'));
    return { ...(evidence ?? {}), recorderProcessExitCode: code, recordingPath: join(output, 'dsh-live.mp4'),
      readiness: ready ?? null, ...(logFailure ? { processLogError: logFailure } : {}),
      complete: !logFailure && code === 0 && evidence?.status === 'recorded' && evidence.framesEncoded > 0 };
  }
  try { await readiness; } catch (error) { await finish(); throw error; }
  return { ready, finish };
}

export function validatePhysicalJoin({ task, native, physical, coreReceipt, backendEvents }) {
  const receipt = native.physical;
  const identity = physical.identity;
  if (native.protocol !== 'clawspine.live-manipulation-receipt.v1' || native.ok !== true
    || receipt?.protocol !== 'clawspine.manipulation-execution-receipt.v1'
    || receipt.policy?.executionMode !== 'live' || /test|mock|scripted|offline/iu.test(`${receipt.policy?.provider} ${receipt.policy?.model} ${receipt.policy?.controller}`)
    || physical.schema !== 'clawspine.arena-native-vla-physical-contacts.v1'
    || !isDeepStrictEqual(physical.goal, goalFor(task)) || physical.episodeId !== receipt.episodeId
    || identity?.episodeId !== receipt.episodeId || identity?.physicalInvocationId !== receipt.physicalInvocationId
    || identity?.runId !== receipt.runId || identity?.sourceSessionId !== receipt.sourceSessionId || identity?.robotId !== receipt.robotId
    || !isDeepStrictEqual(physical.policy, receipt.policy) || !isDeepStrictEqual(coreReceipt, receipt)
    || !isDeepStrictEqual(physical.coreReceipt, receipt) || physical.resourcesReleased !== true
    || physical.initialResetOnly !== true || physical.scenarioPreparation?.poseWritesOnlyBeforeAdmission !== true
    || physical.scenarioPreparation?.environmentResetCountThisPreparation !== 1
    || !isDeepStrictEqual(physical.scenarioPreparation.scenario, task)) throw new Error('Physical/Core/native/scenario identity join failed');
  const admitted = backendEvents.filter((event) => event.event === 'admitted' && event.admission?.goal?.taskId === task.taskId);
  if (admitted.length !== 1 || !isDeepStrictEqual(admitted[0].admission.identity, identity)
    || !isDeepStrictEqual(admitted[0].admission.goal, goalFor(task)) || !isDeepStrictEqual(admitted[0].admission.policy, receipt.policy)) {
    throw new Error('Exactly one matching real Core/backend admission required');
  }
  const queries = backendEvents.filter((event) => event.event === 'native-model-query' && event.identity?.episodeId === receipt.episodeId);
  if (!queries.length || queries.length !== physical.modelRpc?.completed || physical.modelRpc.attempted < queries.length
    || queries.some((event, index) => event.sequence !== index + 1 || !isDeepStrictEqual(event.identity, identity)
      || !isDeepStrictEqual(event.policy, receipt.policy))) throw new Error('Actual correlated native VLA query evidence missing');
  const releases = backendEvents.filter((event) => event.event === 'core-release-acknowledged' && event.receipt?.episodeId === receipt.episodeId);
  if (releases.length !== 1 || !isDeepStrictEqual(releases[0].receipt, receipt)) throw new Error('Unique matching backend Core release acknowledgement missing');
  const witness = physical.witness;
  const checks = ['graspVerified', 'transportVerified', 'placementVerified', 'releaseVerified', 'stopped'];
  if (physical.physicalDemoAccepted !== true || physical.harnessAccepted !== true || witness?.ok !== true
    || witness.episodeId !== receipt.episodeId || !checks.every((key) => witness[key] === true)
    || witness.resourcesReleased !== false || witness.policyQueryCount !== queries.length
    || !(physical.physicsSamples > 1) || !(physical.nativeControlSteps > 0)
    || physical.actualJointNames?.length !== 43 || physical.setup?.supportSleep?.enabled !== true) throw new Error('Strict online physical witness did not pass');
  return { actualNativeDshUserMessage: native.nativeVerification.actualNativeDshUserMessage === true,
    actualMissionAndManipulationLlmRequests: native.nativeVerification.actualMissionAndManipulationLlmRequests === true,
    actualCoreAdmission: true, actualVlaQueries: true, ...Object.fromEntries(checks.map((key) => [key, true])),
    resourcesReleased: true, sameEpisodeAndInvocationIdentities: true,
    independentPhysicalReplayCompleted: false, independentVideoAuditCompleted: false };
}

/** One exact native user input; suitable for a separately labelled development rehearsal. */
export async function runOneTask({ task, index, run, runDir, directory, client, backend, capture, renderEvidence,
  timeoutMs = 900_000, signal, recorderFactory = startTaskRecorder, receiptReader = readManipulationReceipt }) {
  await mkdir(directory, { mode: 0o700 });
  const requestId = `${task.taskId}:${randomUUID()}`;
  const result = { schema: 'clawspine.arena-task-attempt.v1', taskId: task.taskId, seed: task.seed, scenario: task.scenario,
    requestId, status: 'failed', instruction: task.instruction, startedAtMs: Date.now(), videoViews: [], evidence: {},
    submissionMethod: 'native-session-prompt-http', manualBrowserTyping: false, retryCount: 0 };
  await save(join(directory, 'attempt-started.json'), result, true);
  let recorder, submission, operatorState, nativeTerminal, snapshots = {}, recordError;
  const physicalDirectory = join(runDir, 'physical', `task-${String(index + 1).padStart(2, '0')}`);
  try {
    const description = await backend('describe');
    if (!isDeepStrictEqual(description.goals, [goalFor(task)]) || description.scenario?.taskId !== task.taskId) throw new Error('Current scene does not match this fixed task');
    await save(join(directory, 'scene-before.json'), description, true);
    const agents = await client.agents();
    const relevant = agents.agents.filter((agent) => agent.robotId === run.robotId);
    if (relevant.some((agent) => agent.status !== 'idle' || agent.activeRunId)) throw new Error('Refusing to interfere with another active native Agent turn');
    const operator = relevant.find((agent) => agent.pluginId === 'mission-operator');
    if (!operator) throw new Error('Native Mission Operator missing');
    if (capture) recorder = await recorderFactory(capture, task, directory, { timeoutMs });
    signal?.throwIfAborted();
    submission = await client.submitMission(run.robotId, task.instruction, { requestId, signal });
    result.submission = submission;
    await save(join(directory, 'submission.json'), submission, true);
    const deadlineMs = Date.now() + timeoutMs;
    while (Date.now() < deadlineMs) {
      signal?.throwIfAborted();
      snapshots['mission-operator'] = await client.snapshot(operator.sessionId, { maxMessages: 200, signal });
      operatorState = findNativeSubmission(snapshots['mission-operator'], requestId);
      if (operatorState.observed && operatorState.userText !== task.instruction) throw new Error('Native user text differs from the predeclared instruction');
      if (operatorState.settled) break;
      await delay(1_000, undefined, { signal });
    }
    if (!operatorState?.settled) throw new Error('Native operator turn exceeded the bounded task deadline');
    result.nativeSubmission = operatorState;
    for (const pluginId of nativePlugins) {
      const agent = relevant.find((candidate) => candidate.pluginId === pluginId);
      if (agent) snapshots[pluginId] = await client.snapshot(agent.sessionId, { maxMessages: 300, signal });
    }
    const nativeSubmit = operatorState.submission;
    if (!nativeSubmit?.value?.missionRunId) throw new Error(nativeSubmit?.isError ? 'Native submit_mission returned an error' : 'Operator ended without submitting the requested Mission');
    result.missionRunId = nativeSubmit.value.missionRunId;
    nativeTerminal = findMissionTerminal(snapshots['mission-agent'], result.missionRunId);
    result.missionTerminal = nativeTerminal ?? null;
    if (!nativeTerminal || nativeTerminal.state !== 'completed') {
      result.status = nativeTerminal?.state === 'blocked' ? 'blocked' : 'failed';
      throw new Error(`Native Mission terminal was ${nativeTerminal?.state ?? 'missing'}`);
    }
    let physical, coreReceipt;
    const artifactDeadline = Date.now() + 30_000;
    while (Date.now() < artifactDeadline) {
      physical = await maybeJson(join(physicalDirectory, 'physical-contacts.json'));
      coreReceipt = await maybeJson(join(physicalDirectory, 'core-receipt.json'));
      if (physical?.coreReceipt && physical.resourcesReleased === true && coreReceipt) break;
      await delay(250, undefined, { signal });
    }
    if (!physical || !coreReceipt) throw new Error('Correlated physical/Core artifacts missing');
    const native = await receiptReader({ dshHome: run.dshHome, robotId: run.robotId, missionRunId: result.missionRunId,
      expectedUserText: task.instruction, expectedGoal: goalFor(task), expectedEpisodeId: physical.episodeId });
    const events = await jsonLines(join(runDir, 'physical', 'backend-events.jsonl'));
    result.evidence = validatePhysicalJoin({ task, native, physical, coreReceipt, backendEvents: events });
    result.status = 'completed';
    result.physicalEpisodeId = physical.episodeId;
    result.physicalDirectory = physicalDirectory;
    result.vlaQueries = physical.modelRpc.completed;
    result.witness = physical.witness;
    await save(join(directory, 'native-receipt.json'), native, true);
    await save(join(directory, 'physical-result.json'), physical, true);
    await save(join(directory, 'core-receipt.json'), coreReceipt, true);
    result.artifacts = { physicalResultSha256: await fileHash(join(physicalDirectory, 'physical-contacts.json')),
      physicalSamplesPath: join(physicalDirectory, 'physical-samples.jsonl'),
      physicalSamplesSha256: await fileHash(join(physicalDirectory, 'physical-samples.jsonl')),
      cameraIndexPath: join(physicalDirectory, 'media', 'frames.jsonl'),
      cameraIndexSha256: await fileHash(join(physicalDirectory, 'media', 'frames.jsonl')) };
  } catch (error) {
    result.failure = printableReason(error);
    if (submission && !operatorState?.settled) {
      result.nativeCancel = await client.cancel(submission.sessionId).catch((failure) => ({ accepted: false, error: printableReason(failure) }));
      // Cancellation acceptance alone is not drain/release. Quiescence is
      // checked independently before fixture administration or another task.
    }
  } finally {
    result.taskTerminalObservedAtMs = Date.now();
    // Three seconds of actual post-terminal UI/controller state remain visible.
    if (recorder) { await delay(3_000); try { result.recording = await recorder.finish(); } catch (error) { recordError = printableReason(error); } }
    if (recordError) result.recordingError = recordError;
    try {
      const lastPhysical = await maybeJson(join(physicalDirectory, 'physical-contacts.json'));
      if (lastPhysical) {
        result.physicalDirectory = physicalDirectory;
        result.physicalAdmissionObserved = lastPhysical.goal?.taskId === task.taskId && typeof lastPhysical.identity?.episodeId === 'string';
        await save(join(directory, 'physical-last-observed.json'), lastPhysical, true);
      }
    } catch (error) { result.physicalArtifactObservationError = printableReason(error); }
    const nativeDir = join(directory, 'native'); await mkdir(nativeDir, { mode: 0o700 });
    for (const [pluginId, snapshot] of Object.entries(snapshots)) await save(join(nativeDir, `${pluginId}.json`), projectNativeTrace(snapshot), true);
    if (result.recording?.complete && renderEvidence
      && result.recording.readiness.firstEncoderProgressAtMs <= (submission?.submittedAtMs ?? result.startedAtMs)
      && result.recording.endedAtMs >= result.taskTerminalObservedAtMs + 2_900) {
      result.videoViews = views;
      result.videoEvidence = { renderVerificationSha256: digest(Buffer.from(JSON.stringify(renderEvidence))),
        actualSelectedWindowRecording: true, perTaskVisualAuditPending: true };
    }
    result.endedAtMs = Date.now();
    await save(join(directory, 'task-result.json'), result, true);
  }
  return result;
}

export async function requireNoAuthority(client, backend, robotId, { timeoutMs = 60_000, requireSafetyActive = false } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [directory, telemetry, observation] = await Promise.all([client.agents(), client.telemetry(robotId), backend('observe')]);
    const activeAgents = directory.agents.filter((agent) => agent.robotId === robotId && (agent.status !== 'idle' || agent.activeRunId));
    const state = telemetry.snapshot;
    // UI RPC returns the normalized RobotSnapshot, with exact Core holders.
    const locks = state?.resourceLocks ?? state?.state?.resourceLocks;
    if (!activeAgents.length && state?.robotId === robotId && state.synchronized === true
      && state.availability?.resourceLocks === true && Date.now() - state.capturedAtMs < 2_000
      && (!requireSafetyActive || state.safety?.state === 'ACTIVE') && Array.isArray(locks) && locks.length === 0
      && (!observation.episode || ['completed', 'cancelled', 'failed'].includes(observation.episode.state))) return observation;
    await delay(500);
  }
  throw new Error('Previous native task/Core/backend authority did not quiesce; no next task will be admitted');
}

export async function runSuite(options) {
  if (!['rehearsal', 'scored'].includes(options.mode)
    || (options.mode === 'scored' && (!options.capture || !options.renderVerification || options.taskId))) {
    throw new Error('Scored execution requires all ten tasks and explicit real-window render verification');
  }
  const privateRun = await lstat(options.runDir);
  if (!privateRun.isDirectory() || privateRun.isSymbolicLink() || (privateRun.mode & 0o077)) throw new Error('Run directory must be private and nonsymlink');
  const run = await boundedJson(join(options.runDir, 'run.json'), 65536);
  if (run.stage !== 'interactive' || run.robotId !== 'g1-arena' || run.dshVersion !== '0.2.2-rc.5') throw new Error('An interactive pinned Arena deployment is required');
  if (!Number.isSafeInteger(run.backendPort) || run.backendPort < 1024 || run.backendPort > 65535
    || !isAbsolute(run.dshHome ?? '')) throw new Error('Launcher transport and native Session paths are invalid');
  const suiteData = readTaskSuite(join(options.runDir, 'task-suite.json'));
  if (run.suite?.sha256 !== suiteData.sha256) throw new Error('Frozen suite hash differs from the launcher admission manifest');
  const selected = options.taskId ? suiteData.suite.tasks.filter((task) => task.taskId === options.taskId) : suiteData.suite.tasks;
  if (!selected.length) throw new Error('Requested rehearsal task is outside the fixed suite');
  if (options.mode === 'scored' && (await readdir(join(options.runDir, 'physical'))).some((name) => /^task-\d{2}$/u.test(name))) {
    throw new Error('Scored mode requires a fresh deployment without previous admitted or skipped trials');
  }
  if (options.capture && !(await stat(options.capture.xauthority)).isFile()) throw new Error('Xauthority file unavailable');
  const token = (await readFile(join(options.runDir, 'auth', 'backend.token'), 'utf8')).trim();
  const backend = async (path, body) => {
    if (!['describe', 'observe', 'prepare-next', 'skip-unadmitted'].includes(path)) throw new Error('Runner admin endpoint outside bounded scope');
    const response = await fetch(`http://127.0.0.1:${run.backendPort}/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`Owned backend ${path} returned HTTP ${response.status}`);
    return response.json();
  };
  const client = await connectArenaDsh(run.webUrl);
  let renderEvidence;
  if (options.renderVerification) renderEvidence = await verifyRenderEvidence(options.renderVerification, {
    origin: client.origin, runId: run.runId, capture: options.capture });
  await mkdir(options.output, { mode: 0o700 });
  await save(join(options.output, 'suite-started.json'), { schema: 'clawspine.arena-suite-execution.v1', mode: options.mode,
    runId: run.runId, robotId: run.robotId, suiteSha256: suiteData.sha256, plannedTrials: 10, startedAtMs: Date.now(),
    submissionMethod: 'native-session-prompt-http', manualBrowserTyping: false, retryPolicy: 'none',
    renderEvidence: renderEvidence ?? null, independentPhysicalReplayRequired: true, independentVideoAuditRequired: true }, true);
  await copyFile(join(options.runDir, 'task-suite.json'), join(options.output, 'task-suite.json'), constants.COPYFILE_EXCL);
  if (renderEvidence) {
    await save(join(options.output, 'render-verification.json'), renderEvidence, true);
    await copyFile(renderEvidence.screenshotPath, join(options.output, 'render-verified-screenshot.png'), constants.COPYFILE_EXCL);
  }
  const controller = new AbortController();
  const stop = () => controller.abort(new Error('Owned suite runner interrupted'));
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  const records = [];
  let failure;
  try {
    for (const task of selected) {
      controller.signal.throwIfAborted();
      const index = suiteData.suite.tasks.findIndex((candidate) => candidate.taskId === task.taskId);
      await requireNoAuthority(client, backend, run.robotId);
      const current = await backend('describe');
      if (current.scenario.taskId !== task.taskId) {
        await backend('prepare-next', { taskId: task.taskId });
        const deadline = Date.now() + 120_000;
        let ready = false;
        while (Date.now() < deadline) {
          try { const value = await backend('describe'); if (value.scenario?.taskId === task.taskId && isDeepStrictEqual(value.goals, [goalFor(task)])) { ready = true; break; } } catch { /* preparation is deliberately not admission-ready */ }
          await delay(500, undefined, { signal: controller.signal });
        }
        if (!ready) throw new Error('Next preregistered scenario failed to become ready');
      }
      await requireNoAuthority(client, backend, run.robotId, { requireSafetyActive: true });
      report(`${options.mode} ${task.taskId}: recording then one native natural-language submission`);
      const record = await runOneTask({ task, index, run, runDir: options.runDir,
        directory: join(options.output, task.taskId), client, backend, capture: options.capture,
        renderEvidence, timeoutMs: options.timeoutMs, signal: controller.signal });
      records.push(record);
      report(`${task.taskId}: ${record.status}${record.failure ? ` (${record.failure})` : ''}`);
      const observation = await requireNoAuthority(client, backend, run.robotId);
      if (!observation.episode) {
        // A declined/blocked LLM run is still a failed fixed trial, with no
        // physical receipt invented merely to allow fixture progression.
        const skip = await backend('skip-unadmitted', { taskId: task.taskId,
          reason: (record.failure ?? 'Task ended without physical admission').slice(0, 256), submissionRequestId: record.requestId });
        await save(join(options.output, task.taskId, 'unadmitted-admin-outcome.json'), skip, true);
      }
    }
  } catch (error) { failure = printableReason(error); }
  finally {
    process.off('SIGINT', stop); process.off('SIGTERM', stop); client.close();
    const preliminary = summarizeTaskSuite(suiteData.suite, records);
    const summary = { ...preliminary, accepted: false, preliminaryOnlineAcceptance: preliminary.accepted,
      mode: options.mode, runId: run.runId, suiteSha256: suiteData.sha256, completedTrialRecords: records.length,
      independentPhysicalReplayRequired: true, independentVideoAuditRequired: true,
      finalAcceptanceOwner: 'independent physical sample replay and per-video visual audit',
      endedAtMs: Date.now(), ...(failure ? { runnerFailure: failure } : {}) };
    await save(join(options.output, 'suite-result.json'), summary, true);
    report(`Recorded ${records.length}/10 trials; online full-chain successes ${summary.successes}/10. Independent audits remain required.`);
    return summary;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runSuite(parseSuiteArguments(process.argv.slice(2))).then((summary) => {
    if (summary.runnerFailure || (summary.mode === 'scored'
      && (summary.completedTrialRecords !== 10 || !summary.preliminaryOnlineAcceptance))) process.exitCode = 1;
  }).catch((error) => { process.stderr.write(`Arena suite: ${printableReason(error)}\n`); process.exitCode = 1; });
}
