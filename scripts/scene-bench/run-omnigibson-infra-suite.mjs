#!/usr/bin/env node
// OUTER one-pass infrastructure audit. Never import into a Mission/HR plugin.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, lstat, realpath } from 'node:fs/promises';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { launchOmniGibson, parseOgOptions, defaultOgRoot, maintainedOgRuntimeRoot, ogRuntimeFiles, liveProcessGroupMembers } from '../launch_dsh_omnigibson.mjs';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { dispatchExperimentalTask, captureExperimentInputs, verifyExperimentInputs } from './run-scene-experiment.mjs';
import { collectUnifiedNativeEvidence, UNIFIED_NATIVE_PLUGINS } from './unified-native-evidence.mjs';
import { readUnifiedJsonl, hashUnifiedArtifact } from './unified-audit-adapter.mjs';

const mainRepo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const sha = value => createHash('sha256').update(value).digest('hex');
const json = value => JSON.stringify(value, null, 2) + '\n';
const safeError = error => String(error?.message ?? 'Unknown infrastructure error').replace(/https?:\/\/[^\s"']+/g, '[private-service-url]');
async function writeNew(path, value) { await writeFile(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : json(value), { flag: 'wx', mode: 0o600 }); }
async function update(path, value) { const temporary = path + '.' + randomUUID() + '.tmp'; await writeNew(temporary, value); await rename(temporary, path); }
async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }

export const INFRA_BRIEF_SCHEMA = 'clawspine.og-infrastructure-briefs.v1';
export const INFRA_BRIEF_STATUS = 'candidate-briefs-not-formal-benchmark';
const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/scene-bench/run-omnigibson-infra-suite.mjs
  --briefs PRIVATE_JSON --output-dir NEW_PRIVATE_DIRECTORY
  [--continue-from PREVIOUS_STOPPED_OUTPUT]
  [--port 37918] [--backend-port 28565] [--policy-port 28557]
  [--gpu-wait-seconds 900]

Exactly ten authored human messages, one attempt each, fresh native DSH/OG/GR00T
per case. Build/freeze inputs before starting; this runner never rebuilds, retries,
edits the scene or operates an HR tool. Only the exact missionText enters native
DSH user ingress. Private authoring metadata never reaches the tested harness.
This is an infrastructure usability round, NOT a scored task benchmark: goal
success remains unjudged. Unsafe/unverified cleanup or source changes halt it.
Continuation preserves prior submitted attempts and only requeues a prior
startup with proven absence of native dispatch. It records a new code freeze
and mixed deployment versions; it is never relabeled a single-version benchmark.
`;

export function validateInfraBriefs(value) {
  const object = item => item && typeof item === 'object' && !Array.isArray(item);
  const fields = (item, allowed) => object(item) && Object.keys(item).every(key => allowed.includes(key));
  if (!fields(value, ['schemaVersion', 'status', 'sceneId', 'sceneSourceSha256', 'robotId', 'expectedModels', 'tasks', 'authoringNotes'])
    || value.schemaVersion !== INFRA_BRIEF_SCHEMA || value.status !== INFRA_BRIEF_STATUS) throw new Error('Explicit candidate infrastructure brief schema/status required; no formal task judge is inferred');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/.test(value.sceneId ?? '') || value.robotId !== 'g1-sim'
    || !/^[a-f0-9]{64}$/.test(value.sceneSourceSha256 ?? '')) throw new Error('Exact native scene source hash and G1 identity required');
  if (!Array.isArray(value.tasks) || value.tasks.length !== 10) throw new Error('Exactly ten preregistered briefs required; no task selection/retry CLI');
  const ids = new Set();
  for (const task of value.tasks) {
    if (!fields(task, ['id', 'missionText', 'budget', 'initialConditions', 'authoringNotes'])
      || !/^[a-z][a-z0-9_-]{0,63}$/.test(task.id ?? '') || ids.has(task.id)) throw new Error('Unique safe task identifiers and bounded brief fields required');
    ids.add(task.id);
    if (typeof task.missionText !== 'string' || !task.missionText.trim() || task.missionText.length > 4000) throw new Error('A nonempty bounded human missionText is required');
    if (!fields(task.budget, ['wallSeconds', 'simulationSeconds']) || !Number.isFinite(task.budget.wallSeconds) || task.budget.wallSeconds < 1 || task.budget.wallSeconds > 900
      || !Number.isFinite(task.budget.simulationSeconds) || task.budget.simulationSeconds < .02 || task.budget.simulationSeconds > 600) throw new Error('Explicit bounded wall/simulation budgets required');
    if (!fields(task.initialConditions, ['seed', 'robotSpawn']) || !Number.isSafeInteger(task.initialConditions.seed)) throw new Error('Explicit authoring seed and robot spawn required');
    const spawn = task.initialConditions.robotSpawn;
    if (!Array.isArray(spawn) || spawn.length !== 4 || spawn.some(number => !Number.isFinite(number))) throw new Error('Four finite authoring spawn coordinates required');
    parseOgOptions(['--scene', value.sceneId, '--seed', String(task.initialConditions.seed), '--spawn', spawn.join(',')]);
  }
  return value;
}

export function infraModelExpectations(value) {
  if (value !== undefined && (!value || typeof value !== 'object' || Array.isArray(value))) throw new Error('Expected model map must be an object; null is not an implicit model substitution');
  const expected = value ?? Object.fromEntries(UNIFIED_NATIVE_PLUGINS.map(plugin => [plugin, { provider: 'deepseek-official', model: 'deepseek-flash' }]));
  if (Object.keys(expected).some(plugin => !UNIFIED_NATIVE_PLUGINS.includes(plugin))) throw new Error('Unexpected model role');
  for (const plugin of UNIFIED_NATIVE_PLUGINS) {
    const model = expected[plugin];
    if (!model || Object.keys(model).some(key => !['provider', 'model'].includes(key))
      || !['provider', 'model'].every(key => typeof model[key] === 'string' && model[key].trim())) throw new Error('Frozen provider/model required for each of seven native agents');
  }
  return structuredClone(expected);
}

export function parseInfraOptions(argv) {
  const value = { port: 37918, backendPort: 28565, policyPort: 28557, gpuWaitSeconds: 900 };
  const names = { '--briefs': 'briefsPath', '--output-dir': 'outputDir', '--continue-from': 'continueFrom', '--port': 'port', '--backend-port': 'backendPort', '--policy-port': 'policyPort', '--gpu-wait-seconds': 'gpuWaitSeconds' };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i], name = names[option], text = argv[++i];
    if (!name || seen.has(option) || !text || text.startsWith('--')) throw new Error('Invalid/duplicate one-pass infrastructure option');
    seen.add(option); value[name] = name.endsWith('Path') || ['outputDir', 'continueFrom'].includes(name) ? resolve(text) : Number(text);
  }
  if (!value.briefsPath || !value.outputDir) throw new Error('Brief file and fresh output directory required');
  infraLaunchConfiguration(value, { sceneId: 'Rs_int' }, { initialConditions: { seed: 42, robotSpawn: [0, 0, 0, 0] } }, '/validation-only');
  return value;
}

export function infraLaunchConfiguration(options, briefs, task, runDir) {
  return { ...parseOgOptions(['--scene', briefs.sceneId, '--spawn', task.initialConditions.robotSpawn.join(','),
    '--seed', String(task.initialConditions.seed), '--port', String(options.port), '--backend-port', String(options.backendPort),
    '--policy-port', String(options.policyPort), '--gpu-wait-seconds', String(options.gpuWaitSeconds), '--skip-build']), runDir };
}

export async function captureOgInfraInputs({ sceneJson, repository = mainRepo, ogRoot = defaultOgRoot,
  runtimeRoot = maintainedOgRuntimeRoot, captureWorkspaceInputs = captureExperimentInputs }) {
  const result = await captureWorkspaceInputs({ sceneUsd: sceneJson, repository });
  const walk = async (path, label) => {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) throw new Error('Unresolved link in executable OG freeze input');
    if (stat.isFile()) { result.hashes[label] = { path, ...(await hashUnifiedArtifact(path)) }; return; }
    if (!stat.isDirectory()) throw new Error('Nonregular OG freeze input');
    for (const name of (await readdir(path)).sort()) if (name !== '__pycache__' && !name.endsWith('.pyc')) await walk(join(path, name), label + '/' + name);
  };
  // Match the launcher's actual source split: maintained executable code,
  // independently installed private assets and environment. Unused private
  // runtime copies must not stand in for the code the launcher will snapshot.
  for (const file of ogRuntimeFiles) await walk(join(runtimeRoot, 'runtime', file), 'maintained-og/runtime/' + file);
  for (const directory of ['g1-adapter/g1_bridge', 'arena-policy-client/arena_policy_client']) await walk(join(runtimeRoot, directory), 'maintained-og/' + directory);
  for (const file of ['promotion-manifest.json', 'NOTICE.md', 'runtime/og-body-source-manifest.json',
    'g1-adapter/source-manifest.json', 'g1-adapter/LICENSE-ARENA.md', 'g1-adapter/LICENSE-ISAACLAB.txt',
    'arena-policy-client/source-manifest.json', 'arena-policy-client/LICENSE-ARENA.md']) await walk(join(runtimeRoot, file), 'maintained-og/provenance/' + file);
  await walk(join(ogRoot, 'g1-adapter/assets'), 'private-og/g1-adapter/assets');
  // The loaded model YAML retains canonical public asset paths, and the loader
  // compares its private definition spec with the frozen controller spec.
  await walk(join(ogRoot, 'g1-adapter/g1_bridge/robot-spec.json'), 'private-og/canonical-model-definition/robot-spec.json');
  await walk(join(ogRoot, 'data/omnigibson-robot-assets/models/clawspine_g1_native_v1/clawspine_g1_native_v1.yaml'), 'private-og/canonical-model-definition/clawspine_g1_native_v1.yaml');
  for (const file of ['run-in-behavior.mjs', 'installation-readiness.json', 'public-g1-assets/manifest.json', 'public-g1-assets/g1_29dof_with_hand_rev_1_0.usd']) await walk(join(ogRoot, file), 'private-og/' + file);
  const installation = await readJson(join(ogRoot, 'installation-readiness.json'));
  for (const [kind, lock] of Object.entries(installation.locks ?? {})) await walk(lock.path, 'private-og/environment-lock/' + kind);
  return { ...result, schemaVersion: 'clawspine.og-infrastructure-inputs.v1',
    runtimeSource: runtimeRoot, externalInstallationRoot: ogRoot,
    scope: 'Frozen workspace/deployed source and model config, scene JSON package, ACTUAL maintained OG/controller/client source and provenance, external public G1 assets/canonical model definition and installed environment locks; no credentials or task oracles.',
    limitations: 'The predownloaded encrypted dataset inventory is external; source JSON identity is checked, not all 35GB encrypted assets rehashed on every case. Pinned GR00T image/weights are independently checked by every launch.' };
}

export function cleanupVerified(state) {
  const value = state?.cleanup;
  return value?.ownedContainersCleaned === true && value.snapshotsUnchanged === true
    && value.dsh?.gone === true && value.dsh.forced === false && value.body?.gone === true && value.body.forced === false
    && Array.isArray(value.auxiliaryGroups) && value.auxiliaryGroups.every(group => group.gone === true && group.forced === false)
    && (value.noExecutionToDrain === true || value.physicalDrainObserved === true || !state.bodyPid && !state.webUrl);
}

async function exists(path) {
  try { await lstat(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

/** Read-only continuation audit. Missing/ambiguous admission never licenses a retry. */
export async function loadInfraContinuation({ previousOutput, briefBytes, models, processGroupMembers = liveProcessGroupMembers }) {
  const sourceDir = await realpath(previousOutput), sourceArtifacts = new Map();
  const readSource = async path => {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Prior evidence must be a regular nonsymlink file');
    const bytes = await readFile(path), hash = await hashUnifiedArtifact(path);
    if (sha(bytes) !== hash.sha256) throw new Error('Prior evidence changed while reading');
    sourceArtifacts.set(path, { path, ...hash }); return bytes;
  };
  const originalBriefBytes = await readSource(join(sourceDir, 'private-briefs.json'));
  if (!originalBriefBytes.equals(briefBytes)) throw new Error('Continuation requires EXACT same brief bytes; changed missions/notes/budgets are forbidden');
  const briefs = validateInfraBriefs(JSON.parse(originalBriefBytes));
  const priorModels = JSON.parse(await readSource(join(sourceDir, 'expected-models.json')));
  if (!isDeepStrictEqual(priorModels, models)) throw new Error('Continuation cannot silently change the expected model map');
  const freezeBytes = await readSource(join(sourceDir, 'freeze.json')), freeze = JSON.parse(freezeBytes);
  const inputsBytes = await readSource(join(sourceDir, 'frozen-inputs.json'));
  if (freeze.briefSha256 !== sha(briefBytes) || freeze.frozenInputsSha256 !== sha(inputsBytes)
    || freeze.expectedModelsSha256 !== sha(json(priorModels)) || !isDeepStrictEqual(freeze.taskIds, briefs.tasks.map(task => task.id))) throw new Error('Prior freeze and source artifacts disagree');
  const summary = JSON.parse(await readSource(join(sourceDir, 'results.json')));
  if (summary.schemaVersion !== 'clawspine.og-infrastructure-suite-result.v1' || summary.plannedTasks !== 10
    || summary.sceneId !== briefs.sceneId || summary.robotId !== briefs.robotId || !Array.isArray(summary.results)) throw new Error('Invalid prior infrastructure results');
  const seen = new Set(), carryovers = [], excludedUnadmittedAttempts = [];
  for (const row of summary.results) {
    const task = briefs.tasks.find(task => task.id === row.taskId);
    if (!task || seen.has(row.taskId) || row.missionText !== task.missionText) throw new Error('Prior result has foreign/duplicate/changed task identity');
    seen.add(row.taskId);
    const caseDir = join(sourceDir, task.id), resultPath = join(caseDir, 'result.json'), resultBytes = await readSource(resultPath);
    if (!isDeepStrictEqual(JSON.parse(resultBytes), row)) throw new Error('Prior summary and original per-case result disagree');
    let evidenceDir = caseDir;
    if (await exists(join(caseDir, 'carryover-source.json'))) {
      const inherited = JSON.parse(await readSource(join(caseDir, 'carryover-source.json')));
      if (inherited.sourceResultSha256 !== sha(resultBytes) || typeof inherited.sourceCaseDir !== 'string') throw new Error('Invalid inherited attempt provenance');
      evidenceDir = await realpath(inherited.sourceCaseDir);
      if (sha(await readSource(join(evidenceDir, 'result.json'))) !== sha(resultBytes)) throw new Error('Inherited original result bytes changed');
    }
    const runtimePath = join(evidenceDir, 'runtime/run.json'), runtime = JSON.parse(await readSource(runtimePath));
    if (runtime.stage !== 'stopped' || row.cleanupVerified !== true || !cleanupVerified(runtime)
      || !isDeepStrictEqual(runtime.cleanup, row.cleanup)) throw new Error('Unsafe or unverified prior cleanup; refusing continuation');
    for (const pgid of [runtime.dshProcessGroup, runtime.bodyProcessGroup]) {
      if (Number.isSafeInteger(pgid) && processGroupMembers(pgid).length) throw new Error('Prior owned process group is still live');
    }
    for (const name of ['omnigibson-inputs.json', 'code-inputs.json']) if (await exists(join(evidenceDir, 'runtime', name))) await readSource(join(evidenceDir, 'runtime', name));
    const attempted = row.dispatch !== null && row.dispatch !== undefined;
    if (attempted) {
      const d = row.dispatch;
      const start = JSON.parse(await readSource(join(evidenceDir, 'dispatch-start.json')));
      const end = JSON.parse(await readSource(join(evidenceDir, 'dispatch-result.json')));
      if (!Number.isSafeInteger(runtime.dshPid) || runtime.dshPid <= 1 || typeof runtime.webUrl !== 'string'
        || d.nativePromptAttempted !== true || typeof d.requestId !== 'string' || !d.requestId
        || d.taskId !== task.id || d.userText !== task.missionText || start.requestId !== d.requestId
        || start.userText !== task.missionText || !isDeepStrictEqual(end, d)) throw new Error('Dubious prior native admission/correlation; no retry permitted');
      for (const name of ['prompt-receipt.json', 'trial-boundary.json', 'pre-submission-audit.json', 'trial-end-audit.json']) {
        if (await exists(join(evidenceDir, name))) await readSource(join(evidenceDir, name));
      }
      for (const artifact of row.nativeEvidence?.sourceArtifacts ?? []) {
        if (sha(await readSource(artifact.path)) !== artifact.sha256) throw new Error('Prior native source hash changed');
      }
      if (row.nativeEvidence?.evidencePath) await readSource(row.nativeEvidence.evidencePath);
      carryovers.push({ taskId: task.id, result: row, resultBytes,
        source: { sourceCaseDir: evidenceDir, sourceResultPath: resultPath, sourceResultSha256: sha(resultBytes),
          sourceFreezePath: join(sourceDir, 'freeze.json'), sourceFreezeSha256: sha(freezeBytes),
          disposition: 'prior-native-attempt-preserved-no-retry',
          certainty: d.actualUserObserved === true ? 'native-user-observed' : 'native-submission-attempt-only' } });
    } else {
      const forbidden = ['dispatch-start.json', 'dispatch-result.json', 'prompt-receipt.json', 'trial-boundary.json', 'pre-submission-audit.json', 'native-private'];
      if (row.dispatch !== null || runtime.dshPid != null || runtime.dshProcessGroup != null || runtime.webUrl != null
        || row.nativeUserObserved === true || row.realLlmObserved === true || runtime.taskSubmitted !== false) throw new Error('No proof of absent native dispatch; refusing to requeue');
      for (const name of forbidden) if (await exists(join(evidenceDir, name))) throw new Error('Ambiguous prior dispatch artifacts; refusing to requeue');
      const sessions = join(evidenceDir, 'runtime/dsh-home/sessions');
      if (await exists(sessions) && (await readdir(sessions)).length) throw new Error('Prior native sessions exist; cannot prove no native dispatch');
      excludedUnadmittedAttempts.push({ taskId: task.id, sourceCaseDir: evidenceDir, sourceResultPath: resultPath,
        sourceResultSha256: sha(resultBytes), sourceRuntimePath: runtimePath,
        sourceRuntimeSha256: sourceArtifacts.get(runtimePath).sha256,
        disposition: 'startup-only-no-native-dispatch-requeued-in-new-version',
        proof: { dispatchNull: true, noDispatchArtifacts: true, noDshProcessEverRecorded: true,
          noNativeSessions: true, priorStageStopped: true, cleanupVerified: true }, goalAttempt: false });
    }
  }
  for (const task of briefs.tasks) if (!seen.has(task.id) && await exists(join(sourceDir, task.id))) throw new Error('Unrecorded prior case directory; admission is ambiguous');
  return { sourceDir, carryovers, excludedUnadmittedAttempts, sourceArtifacts: [...sourceArtifacts.values()],
    previousFrozenInputs: JSON.parse(inputsBytes), previousFreezeSha256: sha(freezeBytes),
    previousFrozenInputsSha256: sha(inputsBytes), previousStopReason: summary.stopReason ?? null };
}

async function verifyPriorArtifacts(continuation) {
  for (const artifact of continuation?.sourceArtifacts ?? []) if ((await hashUnifiedArtifact(artifact.path)).sha256 !== artifact.sha256) throw new Error('Preserved prior evidence changed after continuation audit');
}

export async function collectOgBodyCounters(backendDir) {
  const eventsPath = join(backendDir, 'events.jsonl'), eventSource = await readUnifiedJsonl(eventsPath, { maxRecords: 200000 });
  const artifacts = [{ path: eventsPath, sha256: eventSource.sha256, bytes: eventSource.bytes }];
  const executions = new Map(), commands = new Map(), commandStarts = new Map(), releaseAcks = new Map(), valueSources = new Map();
  const identityKey = value => {
    const required = ['robotId', 'ownerId', 'runId', 'sourceSessionId', 'episodeId', 'physicalInvocationId'];
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !required.every(key => typeof value[key] === 'string' && value[key])) throw new Error('Complete backend authority identity required');
    return JSON.stringify(Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])));
  };
  const addExecution = (value, source) => {
    if (!value?.executionId) return;
    const old = executions.get(value.executionId);
    if (old && identityKey(old.identity) !== identityKey(value.identity)) throw new Error('Backend execution identity changed');
    identityKey(value.identity);
    executions.set(value.executionId, value);
    valueSources.set(value.executionId, source);
  };
  for (const [eventIndex, event] of eventSource.records.entries()) {
    addExecution(event.execution, 'events.jsonl');
    if (event.event === 'core-release-acknowledged') {
      const key = identityKey(event.identity), evidence = releaseAcks.get(key) ?? [];
      evidence.push({ source: 'events.jsonl', zeroBasedRecordIndex: eventIndex,
        capturedAtMs: event.capturedAtMs, clock: event.clock });
      releaseAcks.set(key, evidence);
    }
    if (event.event === 'robot-control') {
      if (!event.identity?.physicalInvocationId || !Array.isArray(event.action50d) || event.action50d.length !== 50
        || !Number.isSafeInteger(event.nextPhysicsSequence) || event.nextPhysicsSequence < 1) throw new Error('Malformed real robot-control event');
      const id = event.executionId, value = commands.get(id) ?? { navigation: 0, native: 0, hold: 0 };
      if (event.controlSource === 'navigation-homie-v2') value.navigation++;
      else if (event.controlSource === 'native-gr00t-50d') value.native++;
      else if (event.controlSource === 'measured-hold') value.hold++;
      else throw new Error('Unrecognized robot control source');
      commands.set(id, value);
      if (commandStarts.has(event.nextPhysicsSequence)) throw new Error('Duplicate next-physics command correlation');
      commandStarts.set(event.nextPhysicsSequence, { executionId: id, source: event.controlSource });
    }
  }
  for (const name of (await readdir(backendDir)).filter(name => /^execution-[a-f0-9-]+\.json$/.test(name))) {
    const path = join(backendDir, name); addExecution(await readJson(path), name); artifacts.push({ path, ...(await hashUnifiedArtifact(path)) });
  }
  const finalPath = join(backendDir, 'backend-final.json');
  let final = null;
  try { final = await readJson(finalPath); addExecution(final.execution, 'backend-final.json'); artifacts.push({ path: finalPath, ...(await hashUnifiedArtifact(finalPath)) }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  // Successful torque application is independently recorded by SceneSession's
  // actual post-physics callback, not inferred from command submission counters.
  const physicsPath = join(backendDir, 'scene/physics.jsonl');
  const physics = await readUnifiedJsonl(physicsPath, { maxRecords: 150000 });
  artifacts.push({ path: physicsPath, sha256: physics.sha256, bytes: physics.bytes });
  const applied = new Map(); let current = null, previous = null;
  for (const sample of physics.records) {
    if (!Number.isSafeInteger(sample.sequence) || !Number.isSafeInteger(sample.effortApplications)
      || sample.effortApplications < 1 || previous && (sample.sequence !== previous.sequence + 1 || sample.effortApplications !== previous.effortApplications + 1)) throw new Error('Invalid actual physics/effort callback sequence');
    if (commandStarts.has(sample.sequence)) current = { ...commandStarts.get(sample.sequence), start: sample.sequence };
    if (current && sample.sequence >= current.start && sample.sequence < current.start + 4) {
      if (sample.controlSource !== current.source) throw new Error('Actual physics source differs from submitted command correlation');
      const value = applied.get(current.executionId) ?? { all: 0, native: 0, navigation: 0, hold: 0 };
      value.all++;
      if (sample.controlSource === 'native-gr00t-50d') value.native++;
      else if (sample.controlSource === 'navigation-homie-v2') value.navigation++;
      else if (sample.controlSource === 'measured-hold') value.hold++;
      applied.set(current.executionId, value);
    }
    previous = sample;
  }
  const counters = ['navigationControlSteps', 'nativeControlSteps', 'holdControlSteps', 'physicsSteps', 'policyQueriesAttempted', 'policyQueriesCompleted'];
  const rows = [...executions.values()].map(value => {
    for (const key of counters) if (!Number.isSafeInteger(value[key]) || value[key] < 0) throw new Error('Invalid factual body execution counter: ' + key);
    const controlEvents = commands.get(value.executionId) ?? { navigation: 0, native: 0, hold: 0 };
    return { executionId: value.executionId, identity: value.identity, skill: value.skill, status: value.status ?? value.state,
      reason: value.reason ?? null, controllerQuiescent: value.controllerQuiescent === true,
      resourcesReleased: value.resourcesReleased === true, resourcesReleasedValueSource: valueSources.get(value.executionId),
      coreReleaseAckObserved: releaseAcks.has(identityKey(value.identity)),
      coreReleaseAckEvidence: releaseAcks.get(identityKey(value.identity)) ?? [], controlEvents,
      appliedPhysicsSteps: applied.get(value.executionId)?.all ?? 0,
      nativeAppliedPhysicsSteps: applied.get(value.executionId)?.native ?? 0,
      navigationAppliedPhysicsSteps: applied.get(value.executionId)?.navigation ?? 0,
      holdAppliedPhysicsSteps: applied.get(value.executionId)?.hold ?? 0,
      ...Object.fromEntries(counters.map(key => [key, value[key]])), semanticGoalJudgment: null };
  });
  return { schemaVersion: 'clawspine.og-raw-execution-counters.v1', executions: rows, sourceArtifacts: artifacts,
    totals: Object.fromEntries(counters.map(key => [key, rows.reduce((sum, row) => sum + row[key], 0)])),
    finalArtifactPresent: final !== null, controlEventsAreSubmissionsNotProofOfAppliedEffort: true,
    includesPostBoundaryStopping: true, semanticGoalJudgment: null };
}

export function summarizeInfraSuite(briefs, results, stopReason = null) {
  const count = key => results.filter(result => result[key] === true).length;
  return { schemaVersion: 'clawspine.og-infrastructure-suite-result.v1', sceneId: briefs.sceneId, robotId: briefs.robotId,
    plannedTasks: 10, completedReports: results.length, notAttemptedTaskIds: briefs.tasks.map(task => task.id).filter(id => !results.some(result => result.taskId === id)),
    nativeUserObservedCases: count('nativeUserObserved'), realLlmObservedCases: count('realLlmObserved'),
    physicalCommandReceiptCases: count('physicalCommandReceiptObserved'), realVlaActionCases: count('realVlaActionObserved'),
    cleanupVerifiedCases: count('cleanupVerified'), stopReason, results,
    formalBenchmark: false, benchmarkAdmissionCertified: false, semanticGoalJudgment: null, goalSuccessRate: null,
    interpretation: 'Observed infrastructure evidence only. Counts are not semantic task success and failed/cancelled robot attempts remain in the denominator.' };
}

export function renderInfraReport(summary) {
  const yn = value => value ? 'yes' : 'no';
  const cell = value => String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
  return '# OmniGibson one-pass infrastructure round\n\n'
    + `Scene: ${cell(summary.sceneId)}. Recorded ${summary.completedReports}/10 cases. No automatic retries.\n\n`
    + (summary.mixedDeploymentVersions ? `Mixed-deployment continuation: ${summary.carriedOverTaskIds.length} prior native attempts preserved unchanged; ${summary.newReports} newly recorded cases. Prior startup-only records remain in continuation.json and are not erased. This is NOT a single-version benchmark.\n\n` : '')
    + 'This is not a formal task benchmark. Semantic goal success is **unjudged**, not inferred from a model saying “done” or from a stopped controller.\n\n'
    + `Real LLM evidence: ${summary.realLlmObservedCases}/10; correlated physical receipts: ${summary.physicalCommandReceiptCases}/10; real VLA action evidence: ${summary.realVlaActionCases}/10; verified cleanup: ${summary.cleanupVerifiedCases}/10.\n\n`
    + '| Case | Native user | LLM | Physical receipt | VLA action | Cleanup | Outcome / errors |\n|---|---|---|---|---|---|---|\n'
    + summary.results.map(row => `| ${cell(row.taskId)} | ${yn(row.nativeUserObserved)} | ${yn(row.realLlmObserved)} | ${yn(row.physicalCommandReceiptObserved)} | ${yn(row.realVlaActionObserved)} | ${yn(row.cleanupVerified)} | ${cell(row.dispatch?.endReason ?? row.launchError ?? 'not dispatched')}; ${cell(row.errors.join('; '))} |`).join('\n')
    + '\n\n' + (summary.stopReason ? 'Round halted: ' + cell(summary.stopReason) + '. Remaining cases were not attempted.\n' : 'Every recorded case retains its raw DSH/body logs, boundaries and cleanup evidence.\n');
}

export async function runOmniGibsonInfraSuite(options, dependencies = {}) {
  const launch = dependencies.launch ?? launchOmniGibson, connect = dependencies.connect ?? connectArenaDsh;
  const collect = dependencies.collect ?? collectUnifiedNativeEvidence, bodyCounters = dependencies.bodyCounters ?? collectOgBodyCounters;
  const briefBytes = await readFile(options.briefsPath), briefs = validateInfraBriefs(JSON.parse(briefBytes));
  const models = infraModelExpectations(briefs.expectedModels);
  const continuation = options.continueFrom ? await loadInfraContinuation({ previousOutput: options.continueFrom, briefBytes, models,
    ...(dependencies.continuationOptions ?? {}) }) : null;
  const sceneJson = dependencies.sceneJson ?? join(defaultOgRoot, 'data/behavior-1k-assets/scenes', briefs.sceneId, 'json', briefs.sceneId + '_best.json');
  if (sha(await readFile(sceneJson)) !== briefs.sceneSourceSha256) throw new Error('Frozen brief and actual native scene JSON differ');
  const capture = dependencies.captureInputs ?? (() => captureOgInfraInputs({ sceneJson }));
  const frozen = await capture(), output = resolve(options.outputDir);
  if (continuation && (output === continuation.sourceDir || output.startsWith(continuation.sourceDir + '/'))) throw new Error('Continuation output must be new and outside the preserved prior output');
  await mkdir(output, { recursive: false, mode: 0o700 });
  await writeNew(join(output, 'private-briefs.json'), briefBytes);
  await writeNew(join(output, 'public-messages.json'), briefs.tasks.map(({ id, missionText }) => ({ id, missionText })));
  await writeNew(join(output, 'expected-models.json'), models); await writeNew(join(output, 'frozen-inputs.json'), frozen);
  const freeze = { schemaVersion: 'clawspine.og-infrastructure-freeze.v1', createdAt: new Date().toISOString(),
    briefSha256: sha(briefBytes), expectedModelsSha256: sha(json(models)), frozenInputsSha256: sha(json(frozen)),
    taskIds: briefs.tasks.map(task => task.id), plannedTasks: 10, formalBenchmark: false, benchmarkAdmissionCertified: false,
    semanticGoalJudgment: null, automaticRetries: 0, nativeIngress: 'mission-operator exact user message',
    mutationPolicy: 'Build before freeze; no source/model/scene edits or pilot controls during this one-pass round.',
    mixedDeploymentContinuation: continuation !== null };
  await writeNew(join(output, 'freeze.json'), freeze);
  const results = [], carriedOverTaskIds = [], resultOrigins = {};
  let continuationRecord = null;
  if (continuation) {
    for (const item of continuation.carryovers) {
      const path = join(output, item.taskId); await mkdir(path, { mode: 0o700 });
      await writeNew(join(path, 'result.json'), item.resultBytes);
      await writeNew(join(path, 'carryover-source.json'), item.source);
      results.push(item.result); carriedOverTaskIds.push(item.taskId); resultOrigins[item.taskId] = item.source;
    }
    const old = continuation.previousFrozenInputs.hashes, next = frozen.hashes;
    const changedInputKeys = [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(key => old[key]?.sha256 !== next[key]?.sha256);
    continuationRecord = { schemaVersion: 'clawspine.og-infrastructure-continuation.v1',
      previousOutput: continuation.sourceDir, previousStopReason: continuation.previousStopReason,
      exactBriefBytesPreserved: true, carriedOverTaskIds, excludedUnadmittedAttempts: continuation.excludedUnadmittedAttempts,
      sourceArtifacts: continuation.sourceArtifacts, mixedDeploymentVersions: true, singleVersionBenchmark: false,
      previousFreezeSha256: continuation.previousFreezeSha256, previousFrozenInputsSha256: continuation.previousFrozenInputsSha256,
      currentFreezeSha256: sha(json(freeze)), currentFrozenInputsSha256: sha(json(frozen)), changedInputKeys,
      interpretation: 'Infrastructure version boundary; no prior native user attempt retried. Only proved no-dispatch startup may be requeued.' };
    await writeNew(join(output, 'continuation.json'), continuationRecord);
  }
  const aborted = new AbortController(); let stopReason = null;
  const interrupt = () => aborted.abort(new Error('Outer infrastructure round interrupted'));
  const progress = dependencies.progress ?? (message => console.log('[OG infrastructure] ' + message));
  const writeReport = async () => {
    const summary = { ...summarizeInfraSuite(briefs, results, stopReason), mixedDeploymentVersions: continuation !== null,
      carriedOverTaskIds, newReports: results.length-carriedOverTaskIds.length, resultOrigins,
      excludedUnadmittedAttempts: continuation?.excludedUnadmittedAttempts ?? [], continuationSource: continuation?.sourceDir ?? null };
    await update(join(output, 'results.json'), summary); await update(join(output, 'REPORT.md'), renderInfraReport(summary)); return summary;
  };
  const check = () => verifyExperimentInputs(frozen, capture);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, interrupt);
  try {
    for (const task of briefs.tasks) {
      if (stopReason || aborted.signal.aborted) break;
      if (carriedOverTaskIds.includes(task.id)) continue;
      await verifyPriorArtifacts(continuation);
      const before = await check();
      if (!before.valid) { stopReason = 'frozen-inputs-changed-before-case'; await writeNew(join(output, 'integrity-failure.json'), before); break; }
      const caseDir = join(output, task.id), runDir = join(caseDir, 'runtime'); await mkdir(caseDir, { mode: 0o700 });
      const oldStartup = continuation?.excludedUnadmittedAttempts.find(row => row.taskId === task.id);
      if (oldStartup) await writeNew(join(caseDir, 'prior-unadmitted-startup.json'), oldStartup);
      await writeNew(join(caseDir, 'input-integrity-before.json'), before);
      const cfg = infraLaunchConfiguration(options, briefs, task, runDir);
      await writeNew(join(caseDir, 'preparation.json'), { taskId: task.id, sceneId: briefs.sceneId,
        sceneSourceSha256: briefs.sceneSourceSha256, seed: cfg.seed, spawn: cfg.spawn,
        phase: 'pre-native-user-authoring-only', formalBenchmarkAdmission: false });
      let launchState = null, dispatch = null, launchError = null;
      progress(`${task.id}: fresh instance ${results.length + 1}/10, one native user submission.`);
      try {
        launchState = await launch(cfg, { onReady: async ({ state, signal }) => {
          launchState = state;
          const integrity = await check(); await writeNew(join(caseDir, 'input-integrity-before-user.json'), integrity);
          if (!integrity.valid) { stopReason = 'frozen-inputs-changed-before-native-user'; throw new Error(stopReason); }
          const combined = AbortSignal.any([aborted.signal, signal]);
          const adminToken = dependencies.readAudit ? null : (await readFile(state.adminTokenFile, 'utf8')).trim();
          const readAudit = dependencies.readAudit ? currentSignal => dependencies.readAudit(state, currentSignal) : async currentSignal => {
            const response = await fetch(`http://127.0.0.1:${state.backendPort}/v1/audit-snapshot`, { headers: { authorization: 'Bearer ' + adminToken },
              signal: AbortSignal.any([AbortSignal.timeout(3000), ...(currentSignal ? [currentSignal] : [])]), redirect: 'error' });
            if (!response.ok) throw new Error('Private native audit HTTP ' + response.status);
            return response.json();
          };
          const client = await connect(state.webUrl);
          try {
            // Explicit projection: never pass authoringNotes or a private oracle.
            dispatch = await dispatchExperimentalTask({ client, readAudit, task: { id: task.id, missionText: task.missionText, budget: task.budget },
              state, signal: combined, persist: (name, value) => writeNew(join(caseDir, name), value), ...(dependencies.dispatchOptions ?? {}) });
          } finally { client.close(); }
        } });
      } catch (error) { launchError = safeError(error); }
      // No strict source export while services are deliberately kept alive.
      try { launchState = await readJson(join(runDir, 'run.json')); } catch { /* retain direct mock/early-failure state */ }
      const after = await check(); await writeNew(join(caseDir, 'input-integrity-after.json'), after);
      const result = { taskId: task.id, missionText: task.missionText, formalBenchmark: false, semanticGoalJudgment: null,
        nativeUserObserved: dispatch?.actualUserObserved === true, realLlmObserved: false,
        physicalCommandReceiptObserved: false, realVlaActionObserved: false, dispatch, launchError,
        cleanup: launchState?.cleanup ?? null, cleanupVerified: cleanupVerified(launchState), inputIntegrity: after.valid, errors: [] };
      let collected = null, raw = null;
      if (dispatch && launchState?.dshHome) {
        try {
          collected = await collect({ dshHome: launchState.dshHome, outputDir: join(caseDir, 'native-private'), robotId: briefs.robotId,
            requestId: dispatch.requestId, expectedUserText: task.missionText, trialEpisodeId: dispatch.trialEpisodeId,
            expectedModels: models, submissionMonotonicMs: dispatch.submissionMonotonicMs });
          result.nativeEvidence = collected; result.realLlmObserved = collected.modelRequestCount > 0;
        } catch (error) { result.errors.push('native-evidence-rejected: ' + safeError(error)); }
      }
      if (launchState?.bodyPid || dispatch) {
        try { raw = await bodyCounters(join(runDir, 'physical')); await writeNew(join(caseDir, 'raw-body-counters.json'), raw); result.bodyCounters = raw.totals; }
        catch (error) { result.errors.push('body-evidence-unavailable: ' + safeError(error)); }
      }
      if (collected && raw) {
        const receipts = new Set((collected.physicalCommandOutcomes ?? []).map(row => row.physicalInvocationId));
        const correlated = raw.executions.filter(row => receipts.has(row.identity?.physicalInvocationId));
        result.physicalCommandReceiptObserved = correlated.some(row => row.appliedPhysicsSteps > 0 && row.controllerQuiescent);
        result.realVlaActionObserved = correlated.some(row => row.skill === 'manipulate' && row.nativeAppliedPhysicsSteps > 0 && row.policyQueriesCompleted > 0);
      }
      if (launchError) result.errors.push('launcher-failed');
      if (dispatch?.error) result.errors.push('native-dispatch-or-observation-error');
      if (!after.valid) { result.errors.push('frozen-inputs-changed'); stopReason = 'frozen-inputs-changed'; }
      if (!result.cleanupVerified) { result.errors.push('cleanup-not-verified'); stopReason = 'unsafe-or-unverified-owned-cleanup'; }
      if (launchError && !dispatch) stopReason ??= 'runtime-startup-failed-no-retry';
      await writeNew(join(caseDir, 'result.json'), result);
      resultOrigins[task.id] = { sourceCaseDir: caseDir, sourceResultPath: join(caseDir, 'result.json'), sourceResultSha256: sha(json(result)),
        sourceFreezePath: join(output, 'freeze.json'), sourceFreezeSha256: sha(json(freeze)), disposition: 'new-version-native-attempt-or-startup' };
      results.push(result); await writeReport();
      progress(`${task.id}: LLM=${result.realLlmObserved}, physical receipt=${result.physicalCommandReceiptObserved}, VLA=${result.realVlaActionObserved}, cleanup=${result.cleanupVerified}; goals unjudged.`);
    }
  } finally {
    if (aborted.signal.aborted) stopReason ??= 'outer-interrupted';
    try { await verifyPriorArtifacts(continuation); } catch { stopReason = 'preserved-prior-evidence-changed'; }
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, interrupt);
    await writeReport();
  }
  return { outputDir: output, ...await writeReport() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log(usage);
  else Promise.resolve().then(() => runOmniGibsonInfraSuite(parseInfraOptions(process.argv.slice(2)))).then(result => {
    console.log(`[OG infrastructure] Recorded ${result.completedReports}/10; semantic goals unjudged. ${join(result.outputDir, 'REPORT.md')}`);
    if (result.stopReason) process.exitCode = 1;
  }).catch(error => { console.error('[OG infrastructure] ' + safeError(error)); process.exitCode = 1; });
}
