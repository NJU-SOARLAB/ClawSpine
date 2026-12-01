/** Outer dispatcher/evaluator. Never issues a navigation or manipulation action. */
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { extname, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { connectDshWeb } from '../dsh/web-auth.mjs';
import { observeNativeUserTurn } from '../scene-bench/run-scene-experiment.mjs';

const mono = () => Number(process.hrtime.bigint() / 1000000n);
export const bodyQuiescent = value => value?.execution?.status === 'idle' && value.execution.resourcesReleased === true
  || value?.execution?.controllerQuiescent === true && value.execution.resourcesReleased === true
  // Legacy/no-admission snapshots may explicitly use null. Missing execution
  // alone is never proof: require measured standing hold at the body's thresholds.
  || value?.execution === null && ['authoring-hold', 'measured-hold', 'commanded-upper-hold'].includes(value.controlSource)
    && [['linearSpeedMps', .10], ['angularSpeedRadps', .20], ['upperJointSpeedRadps', .20]]
      .every(([key, maximum]) => Number.isFinite(value.measurements?.[key]) && value.measurements[key] >= 0 && value.measurements[key] <= maximum);
const save = (root, name, value) => writeFile(join(root, name), JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const xyz = value => Array.isArray(value) && value.length === 3 ? value : ['x', 'y', 'z'].map(key => value?.[key]);
const vector = value => { const values = xyz(value); return values.every(Number.isFinite) ? values : null; };
const parse = text => { try { return JSON.parse(text); } catch { return null; } };

/** Source digests only, not contents; skip credentials, binary/media and symlinks. */
export async function sourceManifest(root, limits = {}) {
  const policy = { maxFileBytes: 16 * 1024 * 1024, maxTotalBytes: 128 * 1024 * 1024, maxFiles: 4096, ...limits };
  const files = {}, omitted = {}; let totalBytes = 0, stopped = false;
  const skip = reason => { omitted[reason] = (omitted[reason] ?? 0) + 1; };
  const extensions = new Set(['.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.rs', '.go', '.sh', '.toml', '.yaml', '.yml', '.json', '.md']);
  async function walk(path) {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      if (stopped) break;
      if (entry.isSymbolicLink()) { skip('symlink'); continue; }
      if (['node_modules', '.git', '__pycache__', '.venv', '.dsh', 'media', 'logs', 'recordings', 'artifacts'].includes(entry.name)
        || /(?:^|[._-])(?:credentials?|secrets?|tokens?|auth|api[-_]?keys?|private[-_]?keys?)(?:[._-]|$)/i.test(entry.name)
        || /^\.env(?:\.|$)/.test(entry.name)) { skip('private-or-transient'); continue; }
      const file = join(path, entry.name);
      if (entry.isDirectory()) { await walk(file); continue; }
      if (!entry.isFile() || !extensions.has(extname(entry.name).toLowerCase())) { skip('not-source-text'); continue; }
      if (Object.keys(files).length >= policy.maxFiles) { skip('file-count-limit'); stopped = true; break; }
      let handle;
      try {
        handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
        const before = await handle.stat();
        if (!before.isFile() || before.size > policy.maxFileBytes) { skip('file-size-limit'); continue; }
        if (totalBytes + before.size > policy.maxTotalBytes) { skip('total-size-limit'); stopped = true; break; }
        const digest = createHash('sha256'); let bytes = 0, excluded = false;
        for await (const chunk of handle.createReadStream({ autoClose: false, highWaterMark: 65536 })) {
          bytes += chunk.length;
          if (bytes > policy.maxFileBytes || totalBytes + bytes > policy.maxTotalBytes || chunk.includes(0)) { excluded = true; break; }
          digest.update(chunk);
        }
        const after = await handle.stat();
        if (excluded) { skip('binary-or-growing-over-limit'); continue; }
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || bytes !== after.size) { skip('changed-during-read'); continue; }
        totalBytes += bytes; files[relative(root, file)] = { sha256: digest.digest('hex'), bytes };
      } catch (error) {
        if (['ENOENT', 'ELOOP'].includes(error.code)) skip('changed-during-read'); else throw error;
      } finally { await handle?.close(); }
    }
  }
  await walk(root);
  return { schema: 'clawspine.generated-source-manifest.v1', files, omitted, totalBytes, limits: policy, contentStored: false };
}

function boxContactEvidence(snapshot) {
  const rows = Object.values(snapshot.contacts ?? {}).filter(row => row.object === 'brown_box'
    && row.available === true && row.source === 'actual-PhysX-contact-sensor');
  let handForceN = 0, binForceN = 0, handsSeen = false, binSeen = false;
  for (const row of rows) for (const sensedBody of row.forceMatrixWorldN ?? []) {
    for (let index = 0; index < (row.filterPrimPaths ?? []).length; index++) {
      const force = vector(sensedBody[index]); if (!force) continue;
      const path = row.filterPrimPaths[index], magnitude = Math.hypot(...force);
      if (/\/Robot\/(left|right)_hand/.test(path)) { handsSeen = true; handForceN += magnitude; }
      if (/\/blue_sorting_bin(?:\/|$)/.test(path)) { binSeen = true; binForceN += magnitude; }
    }
  }
  return { available: handsSeen && binSeen, handForceN, binForceN,
    releasedAndBinSupported: handsSeen && binSeen && handForceN < .1 && binForceN > .1 };
}

/** One AABB/speed sample is a candidate, not proof of placed/released success. */
export function measuredBoxGoal(snapshot) {
  const box = snapshot?.objects?.brown_box, bin = snapshot?.objects?.blue_sorting_bin;
  if (!box?.bounds || !bin?.bounds) return { passed: null, candidate: null, reason: 'measured-object-bounds-unavailable' };
  const low = vector(box.bounds.min), high = vector(box.bounds.max), binLow = vector(bin.bounds.min), binHigh = vector(bin.bounds.max);
  if (![low, high, binLow, binHigh].every(Boolean) || [0, 1, 2].some(axis => low[axis] > high[axis] || binLow[axis] > binHigh[axis]))
    return { passed: null, candidate: null, reason: 'invalid-measured-bounds' };
  const inside = [0, 1].every(axis => low[axis] >= binLow[axis] && high[axis] <= binHigh[axis])
    && low[2] >= binLow[2] - .015 && low[2] <= binHigh[2];
  const velocity = vector(box.linearVelocity), speed = velocity ? Math.hypot(...velocity) : null;
  const contact = boxContactEvidence(snapshot), candidate = speed === null ? null : inside && speed < .08;
  return { passed: candidate === false ? false : null, candidate, insideConservativeBinBounds: inside, objectSpeedMps: speed, contact,
    reason: candidate ? 'candidate-awaits-release-support-and-simulation-time-dwell' : candidate === false ? 'not-stably-contained' : 'velocity-unavailable',
    basis: 'live-PhysX-transported-AABB-and-rigid-velocity', limitation: 'AABB is not mesh-interior certification; a held box is not task success.' };
}

/** Only pre-cancellation evidence; identical paused snapshots do not add dwell. */
export function evaluateBoxDwell(samples, minimumDwellS = .5) {
  const latest = samples.at(-1); if (!latest) return measuredBoxGoal({});
  const goal = measuredBoxGoal(latest);
  if (goal.candidate !== true || !goal.contact.releasedAndBinSupported || !bodyQuiescent(latest)) return goal;
  if (typeof latest.runId !== 'string' || typeof latest.clock?.clockId !== 'string') return { ...goal, reason: 'simulation-identity-unavailable' };
  const stable = [];
  for (const sample of [...samples].reverse()) {
    const current = measuredBoxGoal(sample);
    if (sample.runId !== latest.runId || sample.clock?.clockId !== latest.clock?.clockId || current.candidate !== true
      || !current.contact?.releasedAndBinSupported || !bodyQuiescent(sample)) break;
    if (!Number.isFinite(sample.simTimeS) || !Number.isSafeInteger(sample.sequence)) break;
    if (!stable.some(row => row.sequence === sample.sequence)) stable.push(sample);
  }
  const dwellSimS = stable.length > 1 ? latest.simTimeS - stable.at(-1).simTimeS : 0;
  const passed = stable.length >= 3 && dwellSimS >= minimumDwellS;
  return { ...goal, passed: passed ? true : null, reason: passed ? 'released-bin-supported-with-measured-simulation-dwell' : goal.reason,
    dwellSimS, uniquePhysicsSamples: stable.length, minimumDwellS, beforeOuterCancellation: true };
}

/** Model provenance plus genuine native host results, including Code Mode/PTC. */
export function nativeTrialEvidence(snapshot, observed, expectedModel) {
  const events = (snapshot?.records ?? []).map(row => row.event).filter(event => event && observed?.observed
    && event.seq > observed.userSeq && (observed.turnEndSeq === undefined || event.seq <= observed.turnEndSeq));
  const models = events.filter(event => event.type === 'assistant/message' && event.data?.message?.source?.kind === 'model');
  const actualModels = [...new Map(models.map(event => { const { provider, model } = event.data.message.source;
    return [JSON.stringify([provider, model]), { provider, model }]; })).values()];
  const modelConfirmed = models.length > 0 && actualModels.every(source => source.provider === expectedModel.provider && source.model === expectedModel.model);
  const calls = events.filter(event => event.type === 'tool/call' && models.some(model => model.seq < event.seq
    && model.data.turn === event.data?.turn && model.data.step === event.data?.step
    && model.data.message.content?.some(block => block.type === 'tool-call' && block.id === event.data.callId && block.name === event.data.name)));
  const rootIds = new Set(calls.map(event => event.data.callId)), results = [];
  for (const event of events) {
    if (event.type === 'tool/result' && event.data?.message?.source?.kind === 'tool') {
      const call = calls.find(row => row.data.callId === event.data.message.source.callId && row.seq < event.seq);
      if (call) for (const block of event.data.message.content ?? []) if (block.type === 'tool-result' && block.toolCallId === call.data.callId)
        results.push({ seq: event.seq, callId: block.toolCallId, name: call.data.name, isError: block.isError, content: block.content ?? [] });
    }
    if (event.type === 'tool/ptc-dispatch' && rootIds.has(event.data?.rootCallId)
      && events.some(start => start.type === 'tool/ptc-dispatch-start' && start.seq < event.seq && start.data?.subCallId === event.data.subCallId))
      results.push({ seq: event.seq, callId: event.data.subCallId, name: event.data.name, isError: event.data.isError, content: event.data.content ?? [] });
  }
  const successful = results.filter(result => result.isError === false), images = [];
  for (const result of successful) {
    const imageCount = result.content.filter(block => block.type === 'image').length;
    const metadata = result.content.filter(block => block.type === 'text').map(block => parse(block.text)).find(value => value?.clock && Number.isFinite(value.simTimeS));
    if (imageCount) images.push({ callId: result.callId, name: result.name, seq: result.seq, count: imageCount,
      ...(metadata ? { clockId: metadata.clock.clockId, capturedMonotonicMs: metadata.clock.capturedMonotonicMs,
        simTimeS: metadata.simTimeS, sequence: metadata.sequence } : {}), modelContinuedAfterImage: models.some(model => model.seq > result.seq) });
  }
  return { actualModels, modelConfirmed, modelResponses: models.length, rootToolCalls: calls.length,
    nestedToolResults: results.filter(result => !rootIds.has(result.callId)).length,
    successfulToolResults: successful.length, failedToolResults: results.filter(result => result.isError === true).length,
    returnedImages: images.reduce((count, row) => count + row.count, 0), images,
    modelAfterObservation: images.some(image => image.modelContinuedAfterImage),
    countBasis: 'native model-source messages and correlated host tool/PTC results, not config or assistant prose' };
}

/** Body counters remain authoritative when commands came through model code. */
export function physicalTrialEvidence(events, initial, latest, sessionIds) {
  const admittedSessions = typeof sessionIds === 'string' ? new Set([sessionIds]) : new Set(sessionIds);
  const executions = new Map(), controls = new Set(); let firstAdmissionMonotonicMs = null;
  const epoch = initial.clock?.clockId;
  const belongs = execution => admittedSessions.has(execution?.identity?.sourceSessionId) && execution.identity.robotId === initial.robotId;
  for (const event of events) {
    if (event.clock?.clockId !== epoch || event.clock.capturedMonotonicMs > latest.clock?.capturedMonotonicMs) continue;
    const execution = event.execution;
    if (event.event === 'execution-admitted' && belongs(execution)) {
      executions.set(execution.executionId, execution); firstAdmissionMonotonicMs ??= event.clock.capturedMonotonicMs;
    } else if (execution && executions.has(execution.executionId)) executions.set(execution.executionId, execution);
    if (event.event === 'robot-control' && executions.has(event.executionId)) controls.add(`${event.executionId}:${event.nextPhysicsSequence}`);
  }
  if (belongs(latest.execution) && executions.has(latest.execution.executionId)) executions.set(latest.execution.executionId, latest.execution);
  const steps = [...executions.values()].reduce((total, execution) => total + ['nativeControlSteps', 'navigationControlSteps', 'wholeBodyControlSteps']
    .reduce((n, key) => n + (Number.isFinite(execution[key]) ? execution[key] : 0), 0), 0);
  const before = vector(initial.pose?.position), after = vector(latest.pose?.position);
  const baseDisplacementM = before && after ? Math.hypot(...after.map((v, i) => v - before[i])) : null;
  const jointDeltaRad = Object.entries(latest.joints ?? {}).map(([name, joint]) => Number.isFinite(initial.joints?.[name]?.position)
    && Number.isFinite(joint.position) ? Math.abs(joint.position - initial.joints[name].position) : 0);
  return { admissions: executions.size, executedControlSteps: steps, sampledControlRecords: controls.size, firstAdmissionMonotonicMs,
    clockId: epoch, changedPhysicsObservation: latest.sequence > initial.sequence && latest.simTimeS > initial.simTimeS,
    baseDisplacementM, maxJointDisplacementRad: Math.max(0, ...jointDeltaRad), executionIds: [...executions.keys()],
    executedLowReflexes: [...executions.values()].filter(row => row.lowReflex && row.lowReflexTicks > 0)
      .map(row => ({ name: row.lowReflex.name, version: row.lowReflex.version, sourceSha256: row.lowReflex.sourceSha256, ticks: row.lowReflexTicks })),
    sessionIds: [...admittedSessions],
    executionSessions: [...executions.values()].map(row => ({ executionId: row.executionId, sessionId: row.identity.sourceSessionId })),
    basis: 'owned body execution-admitted journal and measured control counters' };
}

/** Bounded outer observation of native ancestry, never a second agent protocol.
 * List.parentSessionId and follow.header.parentSession establish lineage; cwd
 * never does. DSH's public subagent catalog supplies each durable address mode. */
export class NativeTrialSessions {
  entries = new Map();
  unattributed = [];
  limitReached = false;
  constructor(client, rootSessionId, { maxSessions = 32, maxMessages = 2000 } = {}) {
    this.client = client; this.rootSessionId = rootSessionId; this.maxSessions = maxSessions; this.maxMessages = maxMessages;
    this.entries.set(rootSessionId, { sessionId: rootSessionId, baselineCursor: -1, address: { kind: 'session', sessionId: rootSessionId } });
  }
  ids() { return new Set(this.entries.keys()); }
  async refresh() {
    const { items } = await this.client.sessions();
    if (!Array.isArray(items)) throw new Error('NATIVE_SESSION_DIRECTORY_UNAVAILABLE');
    const add = (sessionId, parentSessionId, metadata) => {
      if (sessionId === this.rootSessionId || sessionId === parentSessionId || !this.entries.has(parentSessionId)) return;
      if (!this.entries.has(sessionId)) {
        if (this.entries.size >= this.maxSessions) { this.limitReached = true; return; }
        this.entries.set(sessionId, { sessionId, parentSessionId, baselineCursor: -1 });
      }
      const entry = this.entries.get(sessionId);
      if (entry.parentSessionId !== parentSessionId) { entry.error = 'NATIVE_ANCESTRY_CHANGED'; return; }
      Object.assign(entry, metadata);
    };
    // Unordered list rows can include grandchildren before their parents.
    for (let pass = 0, size = -1; pass < this.maxSessions && size !== this.entries.size; pass++) {
      size = this.entries.size;
      for (const row of items) if (row.parentSessionId) add(row.sessionId, row.parentSessionId, { origin: row.origin });
    }
    for (const entry of this.entries.values()) {
      entry.error = undefined;
      const row = items.find(row => row.sessionId === entry.sessionId);
      entry.running = row?.running;
      // Catalog covers persisted subagent children omitted by list when cwd is
      // absent, and validates mode against the child's own durable descriptor.
      try {
        const catalog = await this.client.subagents(entry.sessionId);
        entry.catalogError = undefined;
        for (const child of catalog.entries) {
          add(child.id, entry.sessionId, { origin: 'subagent', ...(child.kind === 'child'
            ? { mode: child.mode, catalogRunning: child.activity === 'running' }
            : { catalogDiagnostic: child.reason }) });
        }
      } catch (error) { entry.catalogError = error.code ?? error.name ?? 'Error'; }
    }
    this.unattributed = items.filter(row => !this.entries.has(row.sessionId)).map(row => ({ sessionId: row.sessionId,
      parentSessionId: row.parentSessionId ?? null, origin: row.origin ?? null, running: row.running,
      reason: row.parentSessionId ? 'parent-not-in-confirmed-root-lineage' : 'no-native-parent-metadata; cwd-is-not-lineage' }));
    const entries = [...this.entries.values()];
    // Bound concurrent public follow windows, not the inner agent's delegation.
    for (let start = 0; start < entries.length; start += 4) await Promise.all(entries.slice(start, start + 4).map(async entry => {
      const row = items.find(row => row.sessionId === entry.sessionId);
      entry.running = row?.running === true || entry.catalogRunning === true ? true : row?.running ?? entry.catalogRunning;
      entry.address = entry.origin === 'subagent' ? { kind: 'subagent', parentSessionId: entry.parentSessionId,
        childSessionId: entry.sessionId, mode: entry.mode ?? row?.projections?.values?.subagent?.mode }
        : { kind: 'session', sessionId: entry.sessionId };
      if (entry.origin === 'subagent' && !['one-shot', 'continuable'].includes(entry.address.mode)) { entry.error = 'NATIVE_CHILD_MODE_UNAVAILABLE'; return; }
      try {
        const snapshot = await this.client.snapshot(entry.sessionId, { address: entry.address, maxMessages: this.maxMessages, timeoutMs: 10000 });
        if (entry.parentSessionId && snapshot.header.parentSession !== entry.parentSessionId) throw new Error('NATIVE_CHILD_ANCESTRY_CHANGED');
        entry.snapshot = snapshot;
      } catch (error) { entry.error = error.code ?? error.name ?? 'Error'; }
    }));
    return this.summary();
  }
  freezeBaseline() { for (const entry of this.entries.values()) entry.baselineCursor = entry.snapshot?.cursor ?? -1; }
  capture() {
    const frozen = new NativeTrialSessions(this.client, this.rootSessionId, this);
    frozen.entries = new Map([...this.entries].map(([id, entry]) => [id, { ...entry }]));
    frozen.unattributed = this.unattributed; frozen.limitReached = this.limitReached;
    return frozen;
  }
  summary() {
    const sessions = [...this.entries.values()].map(entry => ({ sessionId: entry.sessionId, parentSessionId: entry.parentSessionId ?? null,
      origin: entry.origin ?? null, mode: entry.address?.mode ?? null, running: entry.running ?? null,
      cursor: entry.snapshot?.cursor ?? null, hasMore: entry.snapshot?.hasMore === true,
      snapshotError: entry.error ?? null, catalogError: entry.catalogError ?? null,
      sourceJournal: { sessionId: entry.sessionId, parentSessionId: entry.snapshot?.header?.parentSession ?? null } }));
    const missing = this.limitReached || sessions.some(row => row.snapshotError || row.catalogError)
      || this.unattributed.some(row => row.origin === 'subagent');
    const allIdle = !missing && sessions.every(row => row.running === false) && [...this.entries.values()].every(entry => {
      const events = entry.snapshot?.records?.map(row => row.event) ?? [];
      const start = events.filter(row => row.type === 'turn/start').at(-1), end = events.filter(row => row.type === 'turn/end').at(-1);
      return !start || end?.seq > start.seq;
    });
    return { rootSessionId: this.rootSessionId, sessions, unattributed: this.unattributed, missingAncestryOrSnapshot: missing,
      collectionLimit: this.maxSessions, limitReached: this.limitReached, allIdle,
      basis: 'native list parentSessionId / follow parentSession / subagents.list; cwd never confers membership' };
  }
  evidence(observed, expectedModel) {
    const sessions = [...this.entries.values()].map(entry => {
      const snapshot = entry.snapshot;
      let cut = entry.baselineCursor;
      if (entry.sessionId === this.rootSessionId) cut = observed?.userSeq ?? Infinity;
      else {
        const inherited = snapshot?.records?.map(row => row.event).filter(row => row.type === 'session/end-seed' && row.data?.inherited === true).at(-1)?.seq;
        const descriptor = snapshot?.projections?.values?.subagent?.seq;
        if (snapshot?.header?.isSeeded && inherited === undefined && !Number.isSafeInteger(descriptor)) return { sessionId: entry.sessionId, missingOwnSuffix: true };
        cut = Math.max(cut, inherited ?? -1, descriptor ?? -1);
      }
      const proof = nativeTrialEvidence(snapshot, { observed: entry.sessionId !== this.rootSessionId || observed?.observed, userSeq: cut }, expectedModel);
      return { sessionId: entry.sessionId, parentSessionId: entry.parentSessionId ?? null, ...proof };
    });
    const root = sessions.find(row => row.sessionId === this.rootSessionId);
    const images = sessions.flatMap(row => (row.images ?? []).map(image => ({ ...image, sessionId: row.sessionId })));
    return { modelConfirmed: root?.modelConfirmed === true, actualModels: root?.actualModels ?? [], rootModelResponses: root?.modelResponses ?? 0,
      ...Object.fromEntries(['modelResponses', 'rootToolCalls', 'nestedToolResults', 'successfulToolResults', 'failedToolResults', 'returnedImages']
        .map(key => [key, sessions.reduce((sum, row) => sum + (row[key] ?? 0), 0)])),
      images, modelAfterObservation: images.some(row => row.modelContinuedAfterImage), sessions,
      modelPolicy: 'root route verified; child routes recorded independently, not forced to match the root',
      missingEvidence: this.summary().missingAncestryOrSnapshot || sessions.some(row => row.missingOwnSuffix),
      countBasis: 'per-session native model-source and correlated host tool results, excluding fork-inherited prefixes' };
  }
  async cancel() {
    const receipts = [];
    await Promise.all([...this.entries.values()].map(async entry => {
      if (entry.address?.kind === 'subagent' && entry.address.mode !== 'continuable') {
        receipts.push({ sessionId: entry.sessionId, method: 'owning-ancestor-cancellation', accepted: null }); return;
      }
      try {
        const receipt = entry.address?.kind === 'subagent' ? await this.client.interruptSubagent(entry.address) : await this.client.cancel(entry.sessionId);
        receipts.push({ sessionId: entry.sessionId, method: entry.address?.kind === 'subagent' ? 'subagents/interruptByParent' : 'session/cancel', accepted: receipt.accepted === true });
      } catch (error) { receipts.push({ sessionId: entry.sessionId, accepted: false, errorCategory: error.code ?? error.name ?? 'Error' }); }
    }));
    return receipts;
  }
}

async function readJournal(path, offset = 0) {
  const stream = createReadStream(path, { start: offset, highWaterMark: 65536 });
  const lines = createInterface({ input: stream, crlfDelay: Infinity }); const rows = []; let bytes = 0;
  try {
    for await (const line of lines) {
      bytes += Buffer.byteLength(line);
      if (bytes > 64 * 1024 * 1024 || line.length > 2 * 1024 * 1024) throw new Error('BODY_JOURNAL_EVIDENCE_LIMIT');
      const row = parse(line);
      if (row && ['execution-admitted', 'controller-measured-quiescent', 'robot-control'].includes(row.event)) rows.push(row);
    }
  } finally { lines.close(); stream.destroy(); }
  return rows;
}

function compactSnapshot(snapshot) {
  const allowed = new Set(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'tool/ptc-dispatch', 'tool/ptc-dispatch-start', 'turn/start', 'turn/end', 'session/end-seed']);
  const records = (snapshot?.records ?? []).filter(row => allowed.has(row.event?.type)).map(({ event }) => ({ event: {
    seq: event.seq, type: event.type, time: event.time,
    data: event.type === 'assistant/message' ? { turn: event.data?.turn, step: event.data?.step, message: event.data?.message }
      : event.type === 'user/message' && event.data?.source?.kind !== 'user' ? { source: event.data.source, contentOmitted: true } : event.data } }));
  let text = JSON.stringify({ header: snapshot?.header, cursor: snapshot?.cursor, hasMore: snapshot?.hasMore, records,
    sourceJournal: { sessionId: snapshot?.header?.id }, omitted: ['provider request headers', 'raw streams', 'system/context snapshots'] });
  for (const [name, value] of Object.entries(process.env)) if (/(?:API_?KEY|TOKEN|PASSWORD|SECRET)/i.test(name) && value?.length >= 8)
    text = text.replaceAll(value, '[credential-redacted]');
  return JSON.parse(text);
}

export function classifyInfrastructure(result) {
  const communicationPassed = result.nativePromptAccepted && result.nativeUserObserved && result.native?.modelConfirmed
    && result.humanStopConfirmed && result.finalBodyQuiescent && !result.nativeEvidenceMissing;
  const postActionImage = result.native?.images.some(image => image.clockId === result.physical?.clockId
    && image.capturedMonotonicMs >= result.physical.firstAdmissionMonotonicMs && image.simTimeS > result.initialSimTimeS && image.modelContinuedAfterImage);
  const closedLoopCovered = communicationPassed && result.physical?.admissions > 0 && result.physical.executedControlSteps > 0
    && result.physical.changedPhysicsObservation && postActionImage;
  const failed = result.status === 'infrastructure-error' || result.nativeEvidenceMissing || result.physicalEvidenceMissing
    || result.artifactEvidenceMissing
    || result.nativeDescendantsStopped === false
    || result.native?.modelResponses > 0 && !result.native.modelConfirmed || !result.humanStopConfirmed || !result.finalBodyQuiescent;
  return { communicationPassed: Boolean(communicationPassed), closedLoopCovered: Boolean(closedLoopCovered),
    infrastructurePassed: Boolean(closedLoopCovered && !failed), infrastructureStatus: failed ? 'failed' : closedLoopCovered ? 'passed' : 'not-covered',
    coverageReason: failed ? 'transport-provenance-evidence-or-cleanup-failed' : closedLoopCovered ? 'native-model-image-action-physics-image-model-loop-observed'
      : result.physical?.admissions === 0 ? 'model-did-not-admit-robot-action; refusal-or-no-action-is-not-a-simulator-outage'
        : 'required-image-action-updated-observation-model-continuation-not-all-observed' };
}

/** Author-selected evaluator runs outside the actor on the pre-cancel boundary. */
export async function evaluateTrialGoal(samples, evaluator = evaluateBoxDwell) {
  if (typeof evaluator !== 'function') throw new TypeError('OUTER_EVALUATOR_REQUIRED');
  const goal = await evaluator(samples);
  if (!goal || typeof goal !== 'object' || ![true, false, null].includes(goal.passed))
    throw new TypeError('OUTER_EVALUATOR_RESULT_INVALID');
  return goal;
}

export async function executeNativeTrial({ state, trial, expectedModel, output, signal, evaluateGoal = evaluateBoxDwell }) {
  const client = await connectArenaDsh(state.webUrl), connection = await connectDshWeb(state.webUrl);
  const sessions = new NativeTrialSessions(client, state.sessionId);
  await connection.response.body?.cancel();
  const token = (await readFile(state.adminTokenFile, 'utf8')).trim();
  const audit = async () => {
    const response = await fetch('http://127.0.0.1:' + state.backendPort + '/v1/audit-snapshot', {
      headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(10000), redirect: 'error' });
    if (!response.ok) throw new Error('PRIVATE_PHYSICAL_EVIDENCE_HTTP_' + response.status);
    return response.json();
  };
  const requestId = randomUUID(), began = mono(), journal = join(state.runDir, 'physical/events.jsonl');
  const result = { schema: 'clawspine.native-trial.v1', trialId: trial.id, requestId, sessionId: state.sessionId,
    expectedModel, workerRunId: state.runId, startedAt: new Date().toISOString(), wallSeconds: trial.wallSeconds,
    nativePromptAttempted: false, nativePromptAccepted: false, nativeUserObserved: false,
    nativeTurnSettled: false, taskSuccess: null, infrastructurePassed: false, status: 'running' };
  let initial, latest, observed, latestNative, sourceBefore, journalOffset = 0, deadlineTimer, expired = false, idleCut, boundarySessions; const samples = [];
  const humanStop = async () => {
    const rpcId = randomUUID();
    const response = await connection.fetch('/clawspine-native/stop', { method: 'POST',
      headers: { 'content-type': 'application/json', origin: connection.origin },
      body: JSON.stringify({ type: 'client-request', rpcId, method: 'stop', payload: {} }), signal: AbortSignal.timeout(45000) });
    const stopped = await response.json(); return response.ok && stopped.rpcId === rpcId && stopped.result?.ok === true;
  };
  const persist = async (name, value) => { try { await save(output, name, value); } catch { result.artifactEvidenceMissing = true; } };
  try {
    initial = latest = await audit(); samples.push(initial); result.initialSimTimeS = initial.simTimeS;
    journalOffset = (await stat(journal)).size;
    await save(output, 'before-audit.json', initial);
    sourceBefore = await sourceManifest(state.workspace);
    await save(output, 'source-before.json', sourceBefore);
    await sessions.refresh(); sessions.freezeBaseline(); boundarySessions = sessions.capture();
    await save(output, 'dispatch.json', { ...result, missionText: trial.missionText });
    deadlineTimer = setTimeout(() => {
      expired = true;
      result.deadlineStopRequestedAt = new Date().toISOString();
      void sessions.cancel().catch(() => {});
      void humanStop().catch(() => {});
    }, Math.max(1, trial.wallSeconds * 1000 - (mono() - began)));
    result.nativePromptAttempted = true; // Never retry an ambiguous native admission.
    const receipt = await client.prompt(state.sessionId, trial.missionText, { requestId, signal });
    result.nativePromptAccepted = receipt.accepted === true;
    await save(output, 'prompt-receipt.json', receipt);
    while (!expired && mono() - began < trial.wallSeconds * 1000 && !signal?.aborted) {
      const lineage = await sessions.refresh();
      if (expired) break;
      latestNative = sessions.entries.get(state.sessionId)?.snapshot;
      observed = observeNativeUserTurn(latestNative, requestId, observed?.observed ? observed : null);
      result.nativeUserObserved ||= observed.observed;
      result.nativeTurnSettled = observed.settled && lineage.allIdle;
      const physical = await audit();
      if (expired) break;
      latest = physical;
      if (latest.runId !== initial.runId || latest.robotId !== initial.robotId || latest.clock?.clockId !== initial.clock?.clockId)
        throw new Error('PHYSICAL_INSTANCE_CHANGED_DURING_ADMITTED_TRIAL');
      samples.push(latest);
      boundarySessions = sessions.capture();
      result.nativeSessionLineage = lineage;
      const cut = result.nativeTurnSettled && bodyQuiescent(latest)
        ? JSON.stringify(lineage.sessions.map(row => [row.sessionId, row.cursor]).sort()) : undefined;
      // Observe a second stable native cut so a child created beside the root's
      // turn/end cannot be lost between directory and follow reads.
      if (cut && cut === idleCut) { result.status = 'settled'; break; }
      idleCut = cut;
      await delay(1000, undefined, signal ? { signal } : {});
    }
    if (result.status === 'running') result.status = signal?.aborted ? 'cancelled' : 'timeout';
    result.goal = await evaluateTrialGoal(samples, evaluateGoal);
    result.taskSuccess = result.goal.passed;
  } catch (error) {
    result.status = signal?.aborted ? 'cancelled' : 'infrastructure-error';
    // Arbitrary provider messages can contain credentials; report category only.
    result.errorCategory = error.code ?? error.name ?? 'Error';
  } finally {
    clearTimeout(deadlineTimer);
    result.elapsedSeconds = (mono() - began) / 1000;
    result.simulationSeconds = Number.isFinite(latest?.simTimeS) && Number.isFinite(initial?.simTimeS) ? latest.simTimeS - initial.simTimeS : null;
    if (latest) await persist('at-boundary-audit.json', latest);
    // Boundary is frozen before cancellation: cleanup cannot rescue a goal.
    await persist('boundary.json', { endedAt: new Date().toISOString(), elapsedSeconds: result.elapsedSeconds, status: result.status });
    try {
      const evidenceSessions = boundarySessions ?? sessions;
      result.native = evidenceSessions.evidence(observed, expectedModel);
      if (result.native.missingEvidence) result.nativeEvidenceMissing = true;
      result.nativeSourceJournals = { dshHome: state.dshHome, sessionIds: [...evidenceSessions.ids()], snapshotsAreBoundedWindows: true };
      await persist('native-lineage-at-boundary.json', evidenceSessions.summary());
      result.physical = physicalTrialEvidence(await readJournal(journal, journalOffset), initial, latest, evidenceSessions.ids());
      await persist('physical-evidence.json', result.physical);
    } catch { result.physicalEvidenceMissing = true; }
    try {
      result.nativeCancellation = await sessions.cancel();
      result.cancelRequested = result.nativeCancellation.some(row => row.sessionId === state.sessionId && row.accepted);
    } catch { result.cancelRequested = false; }
    try {
      result.humanStopConfirmed = await humanStop();
    } catch { result.humanStopConfirmed = false; }
    try { const final = await audit(); result.finalBodyQuiescent = bodyQuiescent(final); await persist('after-stop-audit.json', final); } catch { result.finalBodyQuiescent = false; }
    try {
      for (let pass = 0; pass < 3; pass++) {
        const lineage = await sessions.refresh();
        if (lineage.allIdle) break;
        result.nativeCancellation = [...(result.nativeCancellation ?? []), ...await sessions.cancel()];
        await delay(100);
      }
      const lineage = sessions.summary();
      result.nativeDescendantsStopped = lineage.sessions.every(row => row.running === false) && !lineage.missingAncestryOrSnapshot;
      await persist('native-session.json', compactSnapshot(sessions.entries.get(state.sessionId)?.snapshot));
      await persist('native-descendants.json', { lineage, sourceJournals: { dshHome: state.dshHome, sessionIds: [...sessions.ids()] },
        sessions: [...sessions.entries.values()].filter(entry => entry.sessionId !== state.sessionId)
          .map(entry => ({ sessionId: entry.sessionId, snapshot: entry.snapshot ? compactSnapshot(entry.snapshot) : null, error: entry.error ?? null })) });
      // Keep model/tool evidence fixed at the pre-cancel boundary above.
      if (!latestNative) result.nativeEvidenceMissing = true;
    } catch { result.nativeEvidenceMissing = true; }
    try {
      const after = await sourceManifest(state.workspace); await persist('source-after.json', after);
      result.sourceChanges = [...new Set([...Object.keys(sourceBefore?.files ?? {}), ...Object.keys(after.files)])]
        .filter(name => sourceBefore?.files[name]?.sha256 !== after.files[name]?.sha256)
        .map(name => ({ name, before: sourceBefore?.files[name]?.sha256 ?? null, after: after.files[name]?.sha256 ?? null }));
      result.sourceManifestComplete = !Object.keys(after.omitted).some(key => /limit|changed-during-read/.test(key));
    } catch { result.sourceEvidenceMissing = true; }
    client.close();
  }
  Object.assign(result, classifyInfrastructure(result));
  return result;
}
