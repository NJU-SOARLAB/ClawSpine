#!/usr/bin/env node
// OUTER experimental runner. Private judges never enter the scene launcher or DSH.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, readdir, lstat, realpath } from 'node:fs/promises';
import { resolve, join, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { launchSim, parseSimOptions } from '../launch_dsh_sim.mjs';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { collectUnifiedNativeEvidence, UNIFIED_NATIVE_PLUGINS } from './unified-native-evidence.mjs';
import { loadUnifiedTrial } from './unified-audit-adapter.mjs';
import { auditRuntimeTrial, evaluateRuntimeTrial, runtimeSuiteSummary, renderRuntimeReport, publicRuntimeMissions, validateRuntimeManifest } from './runtime-evaluator.mjs';

const mainRepo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const playground = resolve(mainRepo, 'playground');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const monotonicMs = () => Number(process.hrtime.bigint() / 1000000n);
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/scene-bench/run-scene-experiment.mjs
  --manifest PRIVATE_JSON --scene-usd LOCAL_USD --spawn X,Y,FLOOR_Z,YAW
  --observer-eye X,Y,Z --observer-target X,Y,Z --output-dir NEW_PRIVATE_DIRECTORY
  [--models EXPECTED_MODEL_MAP_JSON] [--port 37916] [--backend-port 28561]
  [--policy-port 28557] [--gpu-wait-seconds 900] [--skip-build]

Build both workspaces BEFORE this command. All ten cases use frozen compiled
inputs and fresh DSH/body/policy processes; no rebuilding or admitted retry.
Per-task initialConditions.robotSpawn arrays override --spawn before admission.
This is an experimental capability audit, NOT certification of 80% feasibility.
Each user message is exactly the public spoken mission. No private goal, route,
object whitelist or evaluator enters the robot's launcher/profile/tool context.
No human-wait tasks are supported by this unattended single-message runner.
`;

async function writeNew(path, value) { await writeFile(path, typeof value === 'string' ? value : json(value), { flag: 'wx', mode: 0o600 }); }
async function updatePrivate(path, value) { const temporary = path + '.' + randomUUID() + '.tmp'; await writeNew(temporary, value); await rename(temporary, path); }
async function readJson(path) { return JSON.parse(await readFile(path, 'utf8')); }
function safeError(error) { return error instanceof Error ? error.message.replace(/(?:https?:\/\/)[^\s"']+/g, '[private-service-url]') : 'Unknown experiment error'; }

export function parseSceneExperimentOptions(argv) {
  const options = { port: 37916, backendPort: 28561, policyPort: 28557, gpuWaitSeconds: 900 };
  const names = { '--manifest': 'manifestPath', '--scene-usd': 'sceneUsd', '--spawn': 'spawn', '--observer-eye': 'observerEye', '--observer-target': 'observerTarget', '--output-dir': 'outputDir', '--models': 'modelsPath', '--port': 'port', '--backend-port': 'backendPort', '--policy-port': 'policyPort', '--gpu-wait-seconds': 'gpuWaitSeconds' };
  const used = new Set();
  for (let index = 0; index < argv.length; index++) {
    const option = argv[index]; if (used.has(option)) throw new Error('Duplicate runner option'); used.add(option);
    if (option === '--skip-build') continue; // Always skip: a frozen run must not rebuild.
    const name = names[option], value = argv[++index];
    if (!name || value === undefined || value.startsWith('--')) throw new Error('Invalid experiment option; use --help');
    options[name] = ['port', 'backendPort', 'policyPort', 'gpuWaitSeconds'].includes(name) ? Number(value) : value;
  }
  for (const name of ['manifestPath', 'sceneUsd', 'spawn', 'observerEye', 'observerTarget', 'outputDir']) if (!options[name]) throw new Error('Missing required experiment option: ' + name);
  for (const name of ['manifestPath', 'sceneUsd', 'outputDir', 'modelsPath']) if (options[name]) options[name] = resolve(options[name]);
  // Reuse the exact scene-only launcher's bounds, never invent a second backend CLI.
  parseSimOptions(sceneLauncherArguments(options, 'validate-scene', 42, options.spawn));
  return options;
}

function sceneLauncherArguments(options, sceneId, seed, spawn) {
  return ['--scene-usd', options.sceneUsd, '--scene-id', sceneId, '--spawn', spawn,
    '--observer-eye', options.observerEye, '--observer-target', options.observerTarget,
    '--port', String(options.port), '--backend-port', String(options.backendPort), '--policy-port', String(options.policyPort),
    '--seed', String(seed), '--gpu-wait-seconds', String(options.gpuWaitSeconds), '--skip-build'];
}

export function sceneOnlyConfiguration(options, manifest, task, runDir) {
  let spawn = options.spawn;
  if (task.initialConditions?.robotSpawn !== null && task.initialConditions?.robotSpawn !== undefined) {
    const value = task.initialConditions.robotSpawn;
    if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) throw new Error('Per-task robotSpawn must be four finite pretrial coordinates');
    spawn = value.join(',');
  }
  const seed = task.initialConditions?.seed;
  if (!Number.isSafeInteger(seed)) throw new Error('Every experimental case needs a preregistered seed');
  return { ...parseSimOptions(sceneLauncherArguments(options, manifest.sceneId, seed, spawn)), runDir };
}

async function walkHashes(root, prefix, output) {
  const info = await lstat(root);
  if (info.isSymbolicLink()) throw new Error('Freeze input cannot be an unresolved symlink: ' + prefix);
  if (info.isFile()) { output[prefix] = { path: root, sha256: sha(await readFile(root)) }; return; }
  if (!info.isDirectory()) throw new Error('Unsupported freeze input: ' + prefix);
  for (const entry of (await readdir(root)).sort()) {
    if (['node_modules', '__pycache__', '.git', '.DS_Store'].includes(entry) || entry.endsWith('.pyc')) continue;
    await walkHashes(join(root, entry), `${prefix}/${entry}`, output);
  }
}

/** Hash current code and a bounded scene package, never credentials/user state. */
export async function captureExperimentInputs({ sceneUsd, repository = mainRepo, playgroundRepository = playground }) {
  const hashes = {}, actualScene = await realpath(sceneUsd), sceneRoot = dirname(actualScene);
  if (['/', process.env.HOME, repository, playgroundRepository].includes(sceneRoot)) throw new Error('Scene package root is too broad for an experiment freeze');
  await walkHashes(sceneRoot, 'scene-package', hashes);
  for (const [label, root] of [['main', repository], ['playground', playgroundRepository]]) {
    for (const name of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml']) await walkHashes(join(root, name), `${label}/${name}`, hashes);
    for (const entry of (await readdir(join(root, 'packages'))).sort()) {
      for (const name of ['package.json', 'src', 'dist']) {
        const path = join(root, 'packages', entry, name);
        try { await lstat(path); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
        await walkHashes(path, `${label}/packages/${entry}/${name}`, hashes);
      }
    }
  }
  await walkHashes(join(repository, 'scripts'), 'main/scripts', hashes);
  for (const name of ['docker', 'vla_isaac']) await walkHashes(join(playgroundRepository, 'tools/vla_isaac', name), `playground/tools/vla_isaac/${name}`, hashes);
  return { schemaVersion: 'clawspine.scene-experiment-inputs.v1', capturedAt: new Date().toISOString(), hashes,
    scope: 'Bounded local scene package; workspace source/deployed dist, locks and scripts; simulator source. No API credentials or user session state.',
    limitations: 'Pinned dependency versions/integrity remain in lockfiles. Pinned model shard and Docker-image verification is performed by the launcher for every case.' };
}

export async function verifyExperimentInputs(frozen, capture) {
  const current = await capture(), before = frozen.hashes, after = current.hashes;
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(key => before[key]?.sha256 !== after[key]?.sha256);
  return { valid: changed.length === 0, changed, checkedAt: new Date().toISOString() };
}

/** Match actual journal turn boundaries; idle before queued prompt is not completion. */
export function observeNativeUserTurn(snapshot, requestId, previous = null) {
  if (!snapshot?.header?.id || !Array.isArray(snapshot.records)) throw new Error('Native follow snapshot missing');
  const events = snapshot.records.map(record => record.event).filter(Boolean);
  const matches = events.filter(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.data.source.rpcId === requestId);
  if (matches.length > 1) throw new Error('One fixed task has duplicate native user records');
  let observed = previous;
  if (matches.length) {
    const user = matches[0], start = events.filter(event => event.type === 'turn/start' && event.seq < user.seq).at(-1);
    if (!Number.isSafeInteger(start?.data?.turn)) throw new Error('Actual native user has no containing turn');
    observed = { observed: true, sessionId: snapshot.header.id, userSeq: user.seq, turn: start.data.turn,
      userText: (user.data.content ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n') };
    if (previous && (previous.userSeq !== observed.userSeq || previous.turn !== observed.turn || previous.sessionId !== observed.sessionId)) throw new Error('Native user correlation changed');
  }
  if (!observed) return { observed: false, settled: false };
  const ends = events.filter(event => event.type === 'turn/end' && event.data?.turn === observed.turn && event.seq > observed.userSeq);
  if (ends.length > 1) throw new Error('Duplicate matching native turn end');
  const end = ends[0];
  if (events.some(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && event.seq > observed.userSeq && (!end || event.seq < end.seq))) throw new Error('Unlisted user instruction entered admitted experiment');
  return { ...observed, settled: Boolean(end) || observed.settled === true, turnEndSeq: end?.seq ?? observed.turnEndSeq };
}

const allIdle = (directory, robotId) => {
  const agents = directory?.agents?.filter(agent => agent.robotId === robotId) ?? [];
  return agents.length > 0 && agents.every(agent => agent.status === 'idle' && !agent.activeRunId);
};
const bodyQuiet = snapshot => !snapshot.execution || snapshot.execution.status === 'idle'
  || snapshot.execution.controllerQuiescent === true && snapshot.execution.resourcesReleased === true;

/** One user dispatch only, with actual native-start/end and simulator budget monitoring. */
export async function dispatchExperimentalTask({ client, readAudit, task, state, signal, persist, now = monotonicMs, sleep = delay, pollMs = 500, drainGraceMs = 30000 }) {
  const requestId = randomUUID(), trialEpisodeId = `${state.runId}:${task.id}`;
  const operator = await client.agent(state.robotId, 'mission-operator', signal);
  if (operator.idleConversation !== 'operator-command') throw new Error('Actual native Operator ingress unavailable');
  const initial = await readAudit(signal);
  if (initial.runId !== state.runId || initial.robotId !== state.robotId || initial.sceneId !== state.scene.id || !finiteClock(initial)) throw new Error('Private initial simulator evidence identity mismatch');
  const start = now();
  const dispatch = { schemaVersion: 'clawspine.scene-task-dispatch.v1', taskId: task.id, trialEpisodeId, requestId, sessionId: operator.sessionId,
    userText: task.missionText, submissionMonotonicMs: start, initialSimTimeS: initial.simTimeS, nativePromptAttempted: true, nativePromptAccepted: false,
    actualUserObserved: false, actualTurnSettled: false, timedOut: false, cancellationRequested: false, startedAt: new Date().toISOString() };
  await persist('dispatch-start.json', dispatch); await persist('pre-submission-audit.json', initial);
  let observed = null, latest = initial, reason = null;
  try {
    dispatch.promptReceipt = await client.prompt(operator.sessionId, task.missionText, { requestId, signal });
    dispatch.nativePromptAccepted = dispatch.promptReceipt.accepted === true;
    await persist('prompt-receipt.json', dispatch.promptReceipt);
    while (true) {
      signal?.throwIfAborted();
      const [snapshot, directory, physical] = await Promise.all([client.snapshot(operator.sessionId, { maxMessages: 500, signal }), client.agents(signal), readAudit(signal)]);
      if (physical.runId !== state.runId || physical.robotId !== state.robotId || physical.sceneId !== state.scene.id || !finiteClock(physical)
        || physical.clock.clockId !== initial.clock.clockId || physical.simTimeS < latest.simTimeS || physical.clock.capturedMonotonicMs < latest.clock.capturedMonotonicMs) throw new Error('Private simulator observation identity/clock mismatch');
      latest = physical;
      observed = observeNativeUserTurn(snapshot, requestId, observed?.observed ? observed : null);
      if (observed.observed && observed.userText !== task.missionText) throw new Error('Native user text is not the frozen task');
      dispatch.actualUserObserved ||= observed.observed;
      dispatch.actualTurnSettled = observed.settled === true;
      dispatch.observedRunning ||= !allIdle(directory, state.robotId);
      dispatch.latestSimTimeS = physical.simTimeS;
      const wallExceeded = now() - start >= task.budget.wallSeconds * 1000;
      const simExceeded = physical.simTimeS - initial.simTimeS >= task.budget.simulationSeconds;
      if (wallExceeded || simExceeded) { dispatch.timedOut = true; reason = wallExceeded ? 'task-wall-budget-exhausted' : 'task-simulation-budget-exhausted'; break; }
      if (observed.settled && allIdle(directory, state.robotId) && bodyQuiet(physical)) { reason = 'actual-native-turn-settled-and-body-quiescent'; break; }
      await sleep(pollMs, undefined, { signal });
    }
  } catch (error) { reason = signal?.aborted ? 'outer-interrupted' : 'dispatch-or-observation-error'; dispatch.error = safeError(error); }
  dispatch.endMonotonicMs = now(); dispatch.endSimTimeS = latest.simTimeS; dispatch.endReason = reason;
  // Goal authority ends here, before cleanup cancellation/drain. Raw logs retain
  // all later stopping samples, but they cannot rescue a timed-out goal.
  await persist('trial-boundary.json', { schemaVersion: 'clawspine.scene-trial-boundary.v1', taskId: task.id, runId: state.runId,
    requestId, startMonotonicMs: start, endMonotonicMs: dispatch.endMonotonicMs, endReason: reason });
  await persist('trial-end-audit.json', latest);
  if (!dispatch.actualTurnSettled || !bodyQuiet(latest) || dispatch.timedOut || dispatch.error) {
    dispatch.cancellationRequested = true;
    try { dispatch.cancelReceipt = await client.cancel(operator.sessionId); }
    catch (error) { dispatch.cancelError = safeError(error); }
    const until = now() + drainGraceMs;
    while (now() < until) {
      try {
        const [directory, physical] = await Promise.all([client.agents(), readAudit()]);
        if (allIdle(directory, state.robotId) && bodyQuiet(physical)) { dispatch.postBoundaryDrainObserved = true; break; }
      } catch { break; }
      await sleep(pollMs);
    }
  }
  await persist('dispatch-result.json', dispatch);
  return dispatch;
}
function finiteClock(value) { return Number.isFinite(value.simTimeS) && value.clock?.kind === 'linux-monotonic' && typeof value.clock.clockId === 'string' && value.clock.clockId.length > 0 && Number.isFinite(value.clock.capturedMonotonicMs); }

function expectedModelMap(value) {
  const models = value ?? Object.fromEntries(UNIFIED_NATIVE_PLUGINS.map(plugin => [plugin, { provider: 'deepseek-official', model: 'deepseek-flash' }]));
  for (const plugin of UNIFIED_NATIVE_PLUGINS) if (!models[plugin] || Object.keys(models[plugin]).some(key => !['provider', 'model'].includes(key)) || !['provider', 'model'].every(key => typeof models[plugin][key] === 'string' && models[plugin][key])) throw new Error('Explicit model expectation map requires provider/model for every native Agent, including Vision');
  return models;
}

/** Serial fresh-instance experiment. All helper seams are for offline tests only. */
export async function runSceneExperiment(options, dependencies = {}) {
  const launch = dependencies.launchSim ?? launchSim, connect = dependencies.connectDsh ?? connectArenaDsh;
  const collect = dependencies.collectNative ?? collectUnifiedNativeEvidence, load = dependencies.loadTrial ?? loadUnifiedTrial, audit = dependencies.auditTrial ?? auditRuntimeTrial;
  const manifestBytes = await readFile(options.manifestPath), manifest = JSON.parse(manifestBytes);
  validateRuntimeManifest(manifest);
  if (manifest.robotId !== 'g1-sim') throw new Error('The current scene-neutral body is exactly g1-sim; do not silently change embodiment');
  if (manifest.tasks.some(task => task.humanRelease || task.holdUntil?.length || task.goals.some(goal => goal.predicate.op === 'native-user-release'))) throw new Error('Unattended runner requires preregistered single-message tasks without human waits');
  if (sha(await readFile(options.sceneUsd)) !== manifest.sceneSourceSha256) throw new Error('Manifest and actual local scene source differ');
  const models = expectedModelMap(options.modelsPath ? await readJson(options.modelsPath) : manifest.expectedModels);
  const output = resolve(options.outputDir); await mkdir(output, { recursive: false, mode: 0o700 });
  const capture = dependencies.captureInputs ?? (() => captureExperimentInputs(options));
  const frozenInputs = await capture();
  await writeNew(join(output, 'private-manifest.json'), manifestBytes.toString('utf8'));
  await writeNew(join(output, 'public-missions.json'), publicRuntimeMissions(manifest));
  await writeNew(join(output, 'expected-models.json'), models);
  await writeNew(join(output, 'frozen-inputs.json'), frozenInputs);
  await writeNew(join(output, 'experiment-freeze.json'), { schemaVersion: 'clawspine.scene-experiment-freeze.v1', createdAt: new Date().toISOString(),
    manifestSha256: sha(manifestBytes), expectedModelsSha256: sha(json(models)), frozenInputsSha256: sha(json(frozenInputs)),
    taskIds: manifest.tasks.map(task => task.id), sceneId: manifest.sceneId, robotId: manifest.robotId, plannedTasks: 10,
    experimentalOnly: true, benchmarkAdmissionCertified: false, sourceManifestStatus: manifest.status,
    sceneSetup: { spawnFallback: options.spawn, observerEye: options.observerEye, observerTarget: options.observerTarget },
    modelPolicy: 'Actual native request provider/model must match frozen expectations; no outer assistant substitution.' });
  const aborted = new AbortController(), interrupt = () => aborted.abort(new Error('Outer experiment interrupted'));
  const results = []; let stopReason = null;
  const progress = dependencies.progress ?? (message => console.log('[Scene experiment] ' + message));
  const writeReport = async () => {
    const summary = { ...runtimeSuiteSummary(manifest, results), experimentalOnly: true, benchmarkAdmissionCertified: false, stopReason };
    await updatePrivate(join(output, 'results.json'), summary);
    await updatePrivate(join(output, 'REPORT.md'), '# Experimental zero-shot capability audit\n\nThis is not certification of world-feasibility quotas or a general mobile-manipulation benchmark.\n\n' + renderRuntimeReport(manifest, results));
    return summary;
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, interrupt);
  try {
    for (const task of manifest.tasks) {
      if (aborted.signal.aborted || stopReason) break;
      const integrity = await verifyExperimentInputs(frozenInputs, capture);
      if (!integrity.valid) { stopReason = 'frozen-inputs-changed'; await writeNew(join(output, 'integrity-failure.json'), integrity); break; }
      const taskDir = join(output, task.id); await mkdir(taskDir, { mode: 0o700 });
      await writeNew(join(taskDir, 'input-integrity-before.json'), integrity);
      const runDir = join(taskDir, 'runtime'), cfg = sceneOnlyConfiguration(options, manifest, task, runDir);
      await writeNew(join(taskDir, 'scene-preparation.json'), { taskId: task.id, sceneSourceSha256: manifest.sceneSourceSha256, seed: cfg.seed, spawn: cfg.spawn, observerEye: cfg.observerEye, observerTarget: cfg.observerTarget, phase: 'pre-admission-only' });
      let launchState, dispatch, failure;
      progress(`Starting ${task.id} (${results.length + 1}/10), fresh DSH/body/policy.`);
      try {
        launchState = await launch(cfg, { onReady: async ({ state, signal }) => {
          launchState = state;
          const before = await verifyExperimentInputs(frozenInputs, capture);
          if (!before.valid) { stopReason = 'frozen-inputs-changed-before-admission'; throw new Error(stopReason); }
          const combined = AbortSignal.any([aborted.signal, signal]);
          const adminToken = dependencies.readAudit ? undefined : (await readFile(state.adminTokenFile, 'utf8')).trim();
          const readAudit = dependencies.readAudit ? currentSignal => dependencies.readAudit(state, currentSignal) : async currentSignal => {
            const response = await fetch(`http://127.0.0.1:${state.backendPort}/v1/audit-snapshot`, { headers: { authorization: 'Bearer ' + adminToken },
              signal: AbortSignal.any([AbortSignal.timeout(3000), ...(currentSignal ? [currentSignal] : [])]), redirect: 'error' });
            if (!response.ok) throw new Error('Private simulator audit HTTP ' + response.status);
            return response.json();
          };
          const client = await connect(state.webUrl);
          try { dispatch = await dispatchExperimentalTask({ client, readAudit, task, state, signal: combined,
            persist: (name, value) => writeNew(join(taskDir, name), value), ...(dependencies.dispatchOptions ?? {}) }); }
          finally { client.close(); }
        } });
      } catch (error) { failure = safeError(error); }
      // The launcher's finally has run before any strict read/export. No running
      // service is held just to make an outcome look better.
      try { launchState = await readJson(join(runDir, 'run.json')); } catch { /* launch may fail before creating state */ }
      const after = await verifyExperimentInputs(frozenInputs, capture); await writeNew(join(taskDir, 'input-integrity-after.json'), after);
      if (!after.valid) stopReason = 'frozen-inputs-changed-during-trial';
      const base = evaluateRuntimeTrial({ manifest, taskId: task.id, trial: null });
      let result = { ...base, ...(dispatch ? { physicalTrial: null, robotExecutionCompleted: null } : {}),
        status: dispatch ? 'evidence-unavailable' : 'infrastructure-not-admitted', errors: [failure ?? (dispatch ? 'native/physics evidence did not complete strict audit' : 'native dispatch unavailable')], nativeDispatch: dispatch ?? null };
      if (dispatch && launchState?.dshHome) {
        try {
          const collected = await collect({ dshHome: launchState.dshHome, outputDir: join(taskDir, 'native-private'), robotId: manifest.robotId, requestId: dispatch.requestId,
            expectedUserText: task.missionText, trialEpisodeId: dispatch.trialEpisodeId, expectedModels: models, submissionMonotonicMs: dispatch.submissionMonotonicMs });
          const trial = await load({ manifest, taskId: task.id, backendDir: join(runDir, 'physical'), nativeEvidencePath: collected.evidencePath, trialBoundaryPath: join(taskDir, 'trial-boundary.json') });
          result = await audit({ manifest, taskId: task.id, trial });
          await writeNew(join(taskDir, 'derived-trial.json'), trial);
          result.nativeModelRequestCount = collected.modelRequestCount; result.nativePhysicalCommandReceipts = collected.physicalHostReceipts;
          result.coveredAgentPlugins = collected.coveredAgentPlugins;
          result.missionAssessmentStates = collected.missionAssessmentStates ?? null;
          result.physicalCommandOutcomes = collected.physicalCommandOutcomes ?? null;
        } catch (error) { result.errors.push(safeError(error)); }
      }
      result.nativeDispatch = dispatch ?? null; result.launchError = failure ?? null; result.cleanup = launchState?.cleanup ?? null;
      result.inputIntegrity = after.valid;
      result.fullChainDefinition = 'Measured goal plus genuine native robot command/stop/Core evidence within the trial boundary; Mission assessment and individual failed/cancelled skill attempts are reported separately, not treated as semantic truth.';
      result.executionBoundaryScope = 'robotExecutionCompleted describes evidence inside the goal-authority boundary. cleanup reports actual later measured drain separately; raw post-boundary stopping evidence is preserved.';
      const cleanupOkay = launchState?.cleanup?.ownedContainersCleaned === true && launchState.cleanup.dshStopped === true
        && launchState.cleanup.dshForced === false && (launchState.cleanup.noExecutionToDrain === true || launchState.cleanup.physicalDrainObserved === true);
      if (dispatch?.timedOut) { result.fullChainPassed = false; result.status = 'budget-exhausted'; result.budgetExceeded = true; }
      if (dispatch?.error || dispatch?.endReason === 'outer-interrupted') { result.fullChainPassed = false; result.errors = [...(result.errors ?? []), dispatch.endReason]; }
      if (failure || !after.valid || !cleanupOkay) { result.fullChainPassed = false; result.errors = [...(result.errors ?? []), ...(failure ? ['launcher-failure'] : []), ...(!after.valid ? ['frozen-inputs-changed'] : []), ...(!cleanupOkay ? ['cleanup-not-verified'] : [])]; }
      if (!cleanupOkay && launchState?.containers?.length) stopReason = 'owned-runtime-cleanup-not-verified';
      await writeNew(join(taskDir, 'result.json'), result); results.push(result); await writeReport();
      progress(`${task.id}: ${result.status}; physical trial=${result.physicalTrial}, goal=${result.goalAchieved}, full-chain=${result.fullChainPassed}.`);
    }
  } finally {
    if (aborted.signal.aborted) stopReason ??= 'outer-interrupted';
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, interrupt);
    await writeReport();
  }
  return { outputDir: output, ...await writeReport() };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log(usage);
  else runSceneExperiment(parseSceneExperimentOptions(process.argv.slice(2))).then(result => {
    console.log(`[Scene experiment] Recorded ${result.completedReports}/10 outcomes; full-chain ${result.successes}/10. Private report: ${join(result.outputDir, 'REPORT.md')}`);
    if (result.stopReason) process.exitCode = 1;
  }).catch(error => { console.error('[Scene experiment] ' + safeError(error)); process.exitCode = 1; });
}
