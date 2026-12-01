// OUTER-only mapping of measured backend artifacts. Never a simulator controller.
// All native evidence arguments must come from a separately persisted DSH trace
// reader, not the tested model's prose or a caller-set success boolean.
import { validateRuntimeManifest } from './runtime-evaluator.mjs';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { getHeapStatistics } from 'node:v8';

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const bodyControlSources = new Set(['native-gr00t-50d', 'navigation-homie-v2']);
const terminal = new Set(['stopped', 'failed', 'cancelled']);
const finite = Number.isFinite;

/** Infrastructure-only revision. Normalized trial and goal contracts are unchanged. */
export const UNIFIED_AUDIT_IO_VERSION = 'clawspine.unified-audit-stream-io.v1';
export const UNIFIED_AUDIT_IO_LIMITS = Object.freeze({
  maxLineBytes: 8 * 1024 ** 2, maxSourceBytes: 2 * 1024 ** 3,
  maxPhysicalRecords: 50000, maxEventRecords: 200000,
  maxMetadataBytes: 64 * 1024 ** 2, highWaterMark: 64 * 1024,
});

function sameFileVersion(before, after, bytes) {
  return before.isFile() && before.size === bytes && after.size === before.size
    && after.ino === before.ino && after.dev === before.dev
    && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs;
}

/**
 * Parse/hash each original JSONL record without building a whole-file string.
 * Retain exact parsed rows in original order: no projection, sorting, repairs or
 * sampling. Bounds fail explicitly rather than silently dropping evidence.
 */
export async function readUnifiedJsonl(path, {
  maxLineBytes = UNIFIED_AUDIT_IO_LIMITS.maxLineBytes,
  maxSourceBytes = UNIFIED_AUDIT_IO_LIMITS.maxSourceBytes,
  maxRecords = UNIFIED_AUDIT_IO_LIMITS.maxPhysicalRecords,
  highWaterMark = UNIFIED_AUDIT_IO_LIMITS.highWaterMark,
  maxRetainedHeapBytes = Math.min(6 * 1024 ** 3, Math.floor(getHeapStatistics().heap_size_limit * 0.6)),
} = {}) {
  if (![maxLineBytes, maxSourceBytes, maxRecords, highWaterMark, maxRetainedHeapBytes].every(value => Number.isSafeInteger(value) && value > 0)) throw new Error('Invalid positive bounded JSONL I/O limits');
  const before = await stat(path);
  if (!before.isFile() || before.size > maxSourceBytes) throw new Error('JSONL source is not a bounded regular file');
  const digest = createHash('sha256'), decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const records = [], pendingChunks = []; let pendingBytes = 0, bytes = 0, physicalLineCount = 0;
  const consume = fragment => {
    if (pendingBytes + fragment.length > maxLineBytes) throw new Error('JSONL line byte limit exceeded');
    const line = pendingChunks.length ? Buffer.concat([...pendingChunks, fragment], pendingBytes + fragment.length) : fragment;
    pendingChunks.length = 0; pendingBytes = 0; physicalLineCount++;
    if (line.length === 0) return; // Same empty-line handling as the original split/filter.
    if (physicalLineCount === 1 && line[0] === 0xef && line[1] === 0xbb && line[2] === 0xbf) throw new Error('Unexpected JSONL UTF-8 BOM');
    let value;
    try { value = JSON.parse(decoder.decode(line)); }
    catch { throw new Error(`Malformed JSON/UTF-8 on physical line ${physicalLineCount}`); }
    if (records.length >= maxRecords) throw new Error('JSONL record limit exceeded; no downsampling allowed');
    records.push(value);
    if (records.length % 100 === 0 && process.memoryUsage().heapUsed > maxRetainedHeapBytes) throw new Error('JSONL retained-heap limit exceeded; no records discarded');
  };
  for await (const chunk of createReadStream(path, { highWaterMark })) {
    digest.update(chunk); bytes += chunk.length;
    if (bytes > maxSourceBytes) throw new Error('JSONL grew beyond source byte limit');
    let start = 0;
    while (true) {
      const end = chunk.indexOf(10, start); if (end < 0) break;
      consume(chunk.subarray(start, end)); start = end + 1;
    }
    if (start < chunk.length) {
      const tail = chunk.subarray(start); pendingBytes += tail.length;
      if (pendingBytes > maxLineBytes) throw new Error('JSONL line byte limit exceeded');
      pendingChunks.push(tail);
    }
  }
  if (pendingBytes > 0 || bytes === 0) throw new Error('Incomplete non-newline-terminated JSONL source');
  if (!sameFileVersion(before, await stat(path), bytes)) throw new Error('JSONL source changed while streaming');
  return { records, recordCount: records.length, physicalLineCount, bytes, sha256: digest.digest('hex') };
}

/** Stream source hashes without a whole-file Buffer/string allocation. */
export async function hashUnifiedArtifact(path) {
  const before = await stat(path), hash = createHash('sha256'); let bytes = 0;
  if (!before.isFile()) throw new Error('Artifact is not a regular file');
  for await (const chunk of createReadStream(path)) { hash.update(chunk); bytes += chunk.length; }
  if (!sameFileVersion(before, await stat(path), bytes)) throw new Error('Artifact changed during streaming hash');
  return { sha256: hash.digest('hex'), bytes };
}

async function readUnifiedMetadata(path) {
  const before = await stat(path);
  if (!before.isFile() || before.size > UNIFIED_AUDIT_IO_LIMITS.maxMetadataBytes) throw new Error('Metadata source exceeds the bounded regular-file limit');
  const bytes = await readFile(path);
  if (!sameFileVersion(before, await stat(path), bytes.length)) throw new Error('Metadata source changed while reading');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  return { value, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function checkedJointMapping(row, manifest, runtimeRoot, sourceRoot) {
  const result = {};
  for (const binding of Object.values(manifest.privateJointBindings ?? {})) {
    if (!binding.jointPath.startsWith(sourceRoot + '/')) throw new Error('Joint is outside the frozen source root');
    const runtimePath = runtimeRoot + binding.jointPath.slice(sourceRoot.length);
    const measured = row.sceneJoints?.[runtimePath];
    if (!measured || measured.source !== 'live-PhysX-articulation-tensor' || measured.path !== runtimePath || measured.unit !== binding.unit) throw new Error(`Missing actual joint measurement: ${binding.jointPath}`);
    if (!finite(measured.position) || !finite(measured.velocity) || !finite(measured.lower) || !finite(measured.upper) || Math.abs(measured.lower - binding.lower) > 1e-5 || Math.abs(measured.upper - binding.upper) > 1e-5) throw new Error(`Invalid or changed measured joint limits: ${binding.jointPath}`);
    result[binding.jointPath] = { position: measured.position, velocity: measured.velocity, unit: measured.unit, sourceRuntimePath: runtimePath, source: measured.source };
  }
  return result;
}

/**
 * nativeEvidence = {
 *   submission:{ingress,text,sessionId,messageId,sourceArtifactId},
 *   trialEpisodeId, sourceArtifactId,
 *   executionTerminals:[{physicalInvocationId,resourcesReleased,
 *       controllerQuiescent,terminalRecorded,sourceArtifactId}],
 *   userEvents:[], semanticReviews:[]
 * }
 * submit occurs after backendReady.initial. initial and the raw audit are kept
 * untouched. Derived sequence numbers index actual observations, not physics;
 * sourceSequence/physicsSteps retain the original physical step counter.
 */
export function normalizeUnifiedTrial({ manifest, taskId, backendReady, auditSamples, backendEvents, nativeEvidence, sourceArtifacts, trialBoundary, authoringInterventions = [], runtimeRoot = '/World/envs/env_0/scene', sourceRoot = '/world' }) {
  validateRuntimeManifest(manifest);
  const initial = backendReady?.initial, description = backendReady?.description;
  if (!initial || description?.protocol !== 'clawspine.unified-sim.v1' || description.scene?.assetSha256 !== manifest.sceneSourceSha256 || description.scene?.id !== manifest.sceneId || description.robotId !== manifest.robotId || description.embodiment !== 'g1_wbc_joint_43dof') throw new Error('Actual prepared backend does not match frozen scene/embodiment');
  if (backendReady.automaticTaskResets !== false || backendReady.sceneOrObjectWritesAfterSpawn !== 0) throw new Error('Backend preparation does not attest isolated immutable trial');
  if (typeof nativeEvidence?.trialEpisodeId !== 'string' || !nativeEvidence.trialEpisodeId) throw new Error('Need outer fixed trial identity');
  if (!Array.isArray(auditSamples) || !Array.isArray(backendEvents)) throw new Error('Complete measured audit and backend events required');
  if (typeof initial.clock?.clockId !== 'string' || initial.clock.kind !== 'linux-monotonic') throw new Error('Missing actual simulator monotonic clock');
  const identity = { runId: initial.runId, episodeId: nativeEvidence.trialEpisodeId, sceneId: manifest.sceneId, robotId: manifest.robotId, sceneSourceSha256: manifest.sceneSourceSha256 };
  if (trialBoundary && (trialBoundary.schemaVersion !== 'clawspine.scene-trial-boundary.v1' || trialBoundary.taskId !== taskId
    || trialBoundary.runId !== initial.runId || trialBoundary.requestId !== nativeEvidence.submission?.messageId
    || !finite(trialBoundary.startMonotonicMs) || !finite(trialBoundary.endMonotonicMs)
    || trialBoundary.endMonotonicMs < trialBoundary.startMonotonicMs || trialBoundary.startMonotonicMs < initial.clock.capturedMonotonicMs)) throw new Error('Invalid frozen outer trial boundary');
  const withinBoundary = row => !trialBoundary || row.clock?.capturedMonotonicMs <= trialBoundary.endMonotonicMs;
  const rows = [initial];
  for (const row of auditSamples) {
    // Earlier authoring physics stays in the raw artifact, not the trial. A
    // repeated same-step observation is valid while GPU inference pauses physics.
    if (row.sequence < initial.sequence || row.clock?.capturedMonotonicMs < initial.clock.capturedMonotonicMs) continue;
    if (!withinBoundary(row)) continue;
    if (same(row, initial)) continue;
    rows.push(row);
  }
  const executions = new Map(), acknowledged = [];
  for (const event of backendEvents) {
    if (trialBoundary && (!finite(event.clock?.capturedMonotonicMs) || event.clock?.clockId !== initial.clock.clockId)) throw new Error('Unbound backend event clock in bounded trial');
    if (!withinBoundary(event)) continue;
    if (event.event === 'execution-admitted') {
      const e = event.execution;
      if (!e?.executionId || executions.has(e.executionId) || e.identity?.robotId !== manifest.robotId) throw new Error('Malformed/replayed actual admission');
      executions.set(e.executionId, e);
    }
    if (event.event === 'core-release-acknowledged') acknowledged.push(event.identity);
  }
  let previous = null;
  for (const row of rows) {
    if (row.schema !== 'clawspine.unified-sim-sample.v1' || row.runId !== identity.runId || row.sceneId !== identity.sceneId || row.robotId !== identity.robotId || row.embodiment !== description.embodiment || row.clock?.kind !== 'linux-monotonic' || row.clock?.clockId !== initial.clock.clockId) throw new Error('Mixed simulator/source identity or clock');
    if (!Number.isSafeInteger(row.sequence) || !finite(row.simTimeS) || !finite(row.clock.capturedMonotonicMs)) throw new Error('Malformed actual physics clock');
    if (previous && (row.sequence < previous.sequence || row.simTimeS < previous.simTimeS || row.clock.capturedMonotonicMs < previous.clock.capturedMonotonicMs)) throw new Error('Measured physics or monotonic clock regressed');
    if (row.phase === 'authoring' && row.sequence > initial.sequence) throw new Error('Authoring physics resumed during admitted experiment');
    if (row.execution?.executionId) {
      const old = executions.get(row.execution.executionId);
      if (!old || !same(old.identity, row.execution.identity)) throw new Error('Measured command lacks an exact admission');
      for (const key of ['nativeControlSteps', 'navigationControlSteps', 'holdControlSteps', 'physicsSteps', 'policyQueriesCompleted']) {
        if (!Number.isSafeInteger(row.execution[key]) || row.execution[key] < 0 || row.execution[key] < (old[key] ?? 0)) throw new Error('Actual command counters regressed or are malformed');
      }
      executions.set(row.execution.executionId, row.execution);
    }
    previous = row;
  }
  const terminals = nativeEvidence.executionTerminals ?? [];
  const all = [...executions.values()];
  const allNativeTerminals = all.length > 0 && all.every(e => terminals.some(proof => proof.physicalInvocationId === e.identity.physicalInvocationId && proof.controllerQuiescent === true && proof.resourcesReleased === true && proof.terminalRecorded === true && sourceArtifacts.some(source => source.id === proof.sourceArtifactId)));
  const allPhysicallyQuiet = all.length > 0 && all.every(e => terminal.has(e.status) && e.controllerQuiescent === true);
  const allReleased = all.length > 0 && all.every(e => e.resourcesReleased === true || acknowledged.some(value => same(value, e.identity)));
  const actuallyControlled = rows.some(row => bodyControlSources.has(row.controlSource) && row.sequence > initial.sequence);
  const controlSteps = actuallyControlled ? all.reduce((sum, e) => sum + e.nativeControlSteps + e.navigationControlSteps, 0) : 0;
  const samples = rows.map((row, index) => ({
    identity, sequence: index, sourceSequence: row.sequence, sourcePhase: row.phase,
    simTimeSeconds: row.simTimeS, monotonicMs: row.clock.capturedMonotonicMs,
    physicsSteps: row.sequence, phase: index === 0 ? 'prepared' : index === rows.length - 1 && allPhysicallyQuiet && allReleased ? 'closed' : 'admitted',
    joints: checkedJointMapping(row, manifest, runtimeRoot, sourceRoot),
    robotPose: row.pose, baseLinearVelocity: row.baseLinearVelocity, baseAngularVelocity: row.baseAngularVelocity,
    robotMeasurements: row.measurements, sourceExecutionId: row.execution?.executionId ?? null, controlSource: row.controlSource,
  }));
  const nativeUserEvents = (nativeEvidence.userEvents ?? []).map(event => {
    if (event.physicsSampleBindingRequired !== true) return event; // Legacy explicitly bound outer records remain readable.
    if (event.kind !== 'user-release' || event.ingress !== 'native-dsh-user'
      || event.sessionId !== nativeEvidence.submission?.sessionId || !Number.isSafeInteger(event.nativeUserSeq)
      || !finite(event.monotonicMs) || !sourceArtifacts.some(source => source.id === event.sourceArtifactId)) throw new Error('Invalid actual neutral user-release evidence');
    const before = samples.findLast(sample => sample.monotonicMs <= event.monotonicMs);
    const after = samples.find(sample => sample.monotonicMs >= event.monotonicMs);
    if (!before || !after || before.phase !== 'admitted') throw new Error('Native user release is outside the measured admitted trial');
    return { ...event, identity, sampleSequence: before.sequence, sourcePhysicsSequence: before.sourceSequence,
      physicsSampleBindingRequired: false, physicsBinding: 'last-actual-observation-at-or-before-native-user-dispatch-monotonic-time' };
  });
  return {
    schemaVersion: 'clawspine.scene-runtime-trial.v1', taskId, simulator: 'isaac-sim', identity,
    normalizedFrom: { schema: initial.schema, runtimeRoot, sourceRoot, sourceClockId: initial.clock.clockId, sourceSequenceIsPhysicsStep: true, derivedSequenceIsObservationIndex: true,
      trialBoundary: trialBoundary ?? null, rawArtifactsPreservedUntrimmed: true,
      postBoundaryObservationsExcluded: auditSamples.filter(row => !withinBoundary(row)).length,
      postBoundaryAdmissionsExcluded: backendEvents.filter(row => row.event === 'execution-admitted' && !withinBoundary(row)).length },
    samples, sourceArtifacts, authoringInterventions,
    nativeSubmission: nativeEvidence.submission,
    execution: {
      commandAdmissions: all.length, robotJointControlSteps: controlSteps,
      nativePolicyControlSteps: all.reduce((sum, e) => sum + e.nativeControlSteps, 0),
      navigationControlSteps: all.reduce((sum, e) => sum + e.navigationControlSteps, 0),
      policyQueriesCompleted: all.reduce((sum, e) => sum + e.policyQueriesCompleted, 0),
      controllerQuiescent: allPhysicallyQuiet, resourcesReleased: allReleased,
      nativeTerminalRecorded: allNativeTerminals, sourceArtifactId: nativeEvidence.sourceArtifactId,
      executionIdentities: all.map(e => e.identity),
      safetyViolation: all.some(e => e.reason === 'robot-base-height-fall'),
    },
    nativeUserEvents, semanticReviews: nativeEvidence.semanticReviews ?? [],
  };
}

/** Load immutable completed artifacts, compute their hashes, then normalize.
 * Native evidence is a derived OUTER trace-reader artifact; its sourceArtifacts
 * must additionally bind the actual native DSH trajectory files it read.
 */
export async function loadUnifiedTrial({ manifest, taskId, backendDir, nativeEvidencePath, trialBoundaryPath, authoringInterventions = [] }) {
  const artifacts = [], files = {};
  for (const [id, path] of [
    ['backend-ready', join(resolve(backendDir), 'ready.json')],
    ['backend-audit', join(resolve(backendDir), 'audit.jsonl')],
    ['backend-events', join(resolve(backendDir), 'events.jsonl')],
    ['native-evidence', resolve(nativeEvidencePath)],
    ...(trialBoundaryPath ? [['trial-boundary', resolve(trialBoundaryPath)]] : []),
  ]) {
    if (id === 'backend-audit' || id === 'backend-events') {
      const parsed = await readUnifiedJsonl(path, { maxRecords: id === 'backend-audit'
        ? UNIFIED_AUDIT_IO_LIMITS.maxPhysicalRecords : UNIFIED_AUDIT_IO_LIMITS.maxEventRecords });
      artifacts.push({ id, path, sha256: parsed.sha256 }); files[id] = parsed.records;
    } else {
      const parsed = await readUnifiedMetadata(path);
      artifacts.push({ id, path, sha256: parsed.sha256 }); files[id] = parsed.value;
    }
  }
  const nativeEvidence = files['native-evidence'];
  if (nativeEvidence.schemaVersion !== 'clawspine.scene-native-evidence.v1') throw new Error('Native evidence must be a versioned outer trace-reader artifact');
  if (!Array.isArray(nativeEvidence.sourceArtifacts) || nativeEvidence.sourceArtifacts.length === 0) throw new Error('Native evidence lacks original DSH trace bindings');
  const existing = new Set(artifacts.map(item => item.id));
  for (const artifact of nativeEvidence.sourceArtifacts) {
    if (existing.has(artifact.id)) throw new Error('Native raw evidence cannot shadow backend artifact identity');
    existing.add(artifact.id); artifacts.push(artifact);
  }
  return normalizeUnifiedTrial({ manifest, taskId, backendReady: files['backend-ready'], auditSamples: files['backend-audit'], backendEvents: files['backend-events'], nativeEvidence, sourceArtifacts: artifacts, authoringInterventions,
    ...(trialBoundaryPath ? { trialBoundary: files['trial-boundary'] } : {}) });
}
