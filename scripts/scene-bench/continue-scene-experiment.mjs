#!/usr/bin/env node
// OUTER continuation only. Do not modify the original frozen runner or SUT.
import { createHash, randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, rename, lstat } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual as equal } from 'node:util';
import { launchSim } from '../launch_dsh_sim.mjs';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { captureExperimentInputs, verifyExperimentInputs, dispatchExperimentalTask, sceneOnlyConfiguration } from './run-scene-experiment.mjs';
import { collectUnifiedNativeEvidence } from './unified-native-evidence.mjs';
import { loadUnifiedTrial } from './unified-audit-adapter.mjs';
import { auditRuntimeTrial, evaluateRuntimeTrial, runtimeSuiteSummary, renderRuntimeReport, validateRuntimeManifest } from './runtime-evaluator.mjs';

const MODULE_PATH = fileURLToPath(import.meta.url);
export const CONTINUATION_INPUT = 'main/scripts/scene-bench/continue-scene-experiment.mjs';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => `${JSON.stringify(value, null, 2)}\n`;
const need = (condition, message) => { if (!condition) throw new Error(message); };
const safeError = error => (error instanceof Error ? error.message : 'Continuation failed').replace(/https?:\/\/[^\s"']+/g, '[private-service-url]');
const help = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/scene-bench/continue-scene-experiment.mjs
  --source-batch ORIGINAL_BATCH --output-dir NEW_PRIVATE_DIRECTORY
  [--resume-from PREVIOUS_CONTINUATION] [--gpu-wait-seconds 900]
  [--port 37916] [--backend-port 28561] [--policy-port 28557]

Carry the original kitchen-01..04 failures unchanged. Retain original interrupted
kitchen-05 as an explicitly excluded, unscored attempt; preregister a fresh 05
and the previously unrun 06..10. Never rerun a completed failure or select another
scene/model/goal. The old manifest, model map, budgets, poses and evaluator bytes
are mandatory. Only this new OUTER continuation module may be an added input.
No rebuilding. No admitted trial retry. Ctrl-C preserves a checkpoint; resume
requires --resume-from that checkpoint AND a different new output directory.
`;

export function parseContinuationOptions(argv) {
  const value = { gpuWaitSeconds: 900, port: 37916, backendPort: 28561, policyPort: 28557 };
  const names = { '--source-batch': 'sourceBatch', '--output-dir': 'outputDir', '--resume-from': 'resumeFrom', '--gpu-wait-seconds': 'gpuWaitSeconds', '--port': 'port', '--backend-port': 'backendPort', '--policy-port': 'policyPort' };
  const seen = new Set();
  for (let index = 0; index < argv.length; index++) {
    const option = argv[index], name = names[option], item = argv[++index];
    need(name && item && !item.startsWith('--') && !seen.has(option), 'Invalid/duplicate continuation option; use --help'); seen.add(option);
    value[name] = ['sourceBatch', 'outputDir', 'resumeFrom'].includes(name) ? resolve(item) : Number(item);
  }
  need(value.sourceBatch && value.outputDir, 'Original source batch and NEW output directory required');
  need(value.outputDir !== value.sourceBatch && value.outputDir !== value.resumeFrom, 'Never overwrite an original batch or continuation checkpoint');
  need(Number.isInteger(value.gpuWaitSeconds) && value.gpuWaitSeconds >= 0 && value.gpuWaitSeconds <= 900, 'GPU wait must be 0..900 seconds');
  for (const key of ['port', 'backendPort', 'policyPort']) need(Number.isInteger(value[key]) && value[key] >= 1024 && value[key] <= 65535, 'Invalid continuation port');
  need(new Set([value.port, value.backendPort, value.policyPort]).size === 3, 'Continuation ports must differ');
  return value;
}

export function compareContinuationInputs(original, current, expectedModulePath = MODULE_PATH) {
  need(original.schemaVersion === 'clawspine.scene-experiment-inputs.v1' && original.hashes && current.hashes, 'Original/current frozen input manifests required');
  const changed = Object.keys(original.hashes).filter(key => current.hashes[key]?.sha256 !== original.hashes[key].sha256 || current.hashes[key]?.path !== original.hashes[key].path);
  const added = Object.keys(current.hashes).filter(key => !(key in original.hashes));
  const permittedAddition = added.length === 1 && added[0] === CONTINUATION_INPUT
    && current.hashes[CONTINUATION_INPUT].path === expectedModulePath && /^[a-f0-9]{64}$/.test(current.hashes[CONTINUATION_INPUT].sha256);
  return { valid: changed.length === 0 && permittedAddition, changed, added, originalInputCount: Object.keys(original.hashes).length,
    permittedAddedInput: CONTINUATION_INPUT, scope: 'Every existing frozen input must remain byte-identical; only the new outer continuation module is permitted.' };
}

const interrupted = row => row?.nativeDispatch?.endReason === 'outer-interrupted' && row.nativeDispatch.timedOut === false && row.fullChainPassed === false;
const clean = row => row?.cleanup?.ownedContainersCleaned === true && row.cleanup.dshStopped === true && row.cleanup.dshForced === false
  && (row.cleanup.noExecutionToDrain === true || row.cleanup.physicalDrainObserved === true);
const outcomeOnly = row => { const { continuation: _provenance, ...outcome } = row; return outcome; };

/** Pure selection policy; input rows are read from hash-bound real case files. */
export function buildContinuationSelection({ manifest, original, prior = [], inheritedExclusions = [], continuationId }) {
  validateRuntimeManifest(manifest);
  const ids = manifest.tasks.map(task => task.id);
  need(equal(ids, Array.from({ length: 10 }, (_, index) => `kitchen-${String(index + 1).padStart(2, '0')}`)), 'This explicit continuation is the original fixed kitchen-01..10 cohort');
  need(typeof continuationId === 'string' && continuationId.length > 0, 'New continuation attempt identity required');
  const carry = [], excluded = [...inheritedExclusions];
  for (const taskId of ids.slice(0, 4)) {
    const item = original.find(item => item.result.taskId === taskId);
    need(item && item.result.status === 'budget-exhausted' && item.result.fullChainPassed === false
      && !interrupted(item.result) && clean(item.result), 'Original 01..04 completed failures must be preserved, not rerun or reclassified');
    carry.push(item);
  }
  const oldFive = original.find(item => item.result.taskId === 'kitchen-05');
  need(oldFive && interrupted(oldFive.result) && clean(oldFive.result), 'Only the explicitly outer-interrupted original 05 can be replaced');
  if (!excluded.some(item => item.source.path === oldFive.source.path)) excluded.push({ taskId: 'kitchen-05', source: oldFive.source,
    originalAttemptId: oldFive.result.nativeDispatch.trialEpisodeId, reason: 'Explicit user-requested continuation after outer interruption; original physical attempt remains preserved, unscored in the resumed selection.' });
  need(!original.some(item => ids.slice(5).includes(item.result.taskId) && item.result.status !== 'not-run'), 'Original 06..10 already contain attempts; do not silently replace them');
  const seen = new Set();
  for (const item of prior) { need(ids.slice(4).includes(item.result.taskId) && !seen.has(item.result.taskId), 'Foreign or duplicate prior continuation result'); seen.add(item.result.taskId); }
  let pending = false;
  const execute = [];
  for (const taskId of ids.slice(4)) {
    const previous = prior.find(item => item.result.taskId === taskId);
    if (previous && previous.result.status !== 'not-run') {
      need(!pending, 'Continuation checkpoint has results after an unfinished earlier case');
      if (interrupted(previous.result)) {
        need(clean(previous.result), 'Interrupted continuation still has unverified cleanup');
        excluded.push({ taskId, source: previous.source, originalAttemptId: previous.result.nativeDispatch.trialEpisodeId,
          reason: 'Explicit new continuation of the captured outer-interrupted checkpoint; never an automatic admitted retry.' });
        pending = true;
      } else { carry.push(previous); continue; }
    } else pending = true;
    execute.push({ taskId, attemptId: `${continuationId}:${taskId}:new`, replacesInterruptedAttempt: excluded.filter(item => item.taskId === taskId).map(item => item.originalAttemptId) });
  }
  return { carry, excluded, execute, plannedTaskDenominator: 10, completedFailuresMayNotBeRetried: true,
    selectionPolicy: 'Preserve all completed outcomes, regardless of failure; replace only explicitly interrupted attempts with separately preregistered attempt IDs.' };
}

async function source(path, id) { const bytes = await readFile(path); return { id, path: resolve(path), sha256: sha(bytes), bytes, value: JSON.parse(bytes) }; }
const descriptor = item => ({ id: item.id, path: item.path, sha256: item.sha256 });
async function writeNew(path, value) { await writeFile(path, typeof value === 'string' || Buffer.isBuffer(value) ? value : json(value), { flag: 'wx', mode: 0o600 }); }
async function updatePrivate(path, value) { const tmp = path + '.' + randomUUID() + '.tmp'; await writeNew(tmp, value); await rename(tmp, path); }

/** Read immutable original artifacts; no source result or journal is modified. */
export async function loadContinuationSource(options) {
  const base = resolve(options.sourceBatch), bindings = [];
  const get = async (name, id = name) => { const item = await source(join(base, name), id); bindings.push(descriptor(item)); return item; };
  const freeze = await get('experiment-freeze.json'), manifest = await get('private-manifest.json'), models = await get('expected-models.json'), inputs = await get('frozen-inputs.json'), summary = await get('results.json');
  need(freeze.value.schemaVersion === 'clawspine.scene-experiment-freeze.v1' && freeze.value.plannedTasks === 10, 'Original experiment freeze required');
  need(manifest.sha256 === freeze.value.manifestSha256 && models.sha256 === freeze.value.expectedModelsSha256 && inputs.sha256 === freeze.value.frozenInputsSha256, 'Original task/model/input bytes differ from their freeze');
  validateRuntimeManifest(manifest.value);
  need(summary.value.stopReason === 'outer-interrupted', 'Original batch is not the declared interrupted experiment');
  const original = [];
  for (const task of manifest.value.tasks) {
    const row = summary.value.rows.find(row => row.taskId === task.id); need(row, 'Original fixed denominator row missing');
    if (row.status === 'not-run') {
      try { await lstat(join(base, task.id, 'result.json')); throw new Error('An allegedly not-run original task has an existing result'); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      continue;
    }
    const item = await get(`${task.id}/result.json`, `original-${task.id}`);
    need(equal(item.value, row), 'Original aggregate differs from its actual case result');
    need(item.value.nativeDispatch?.userText === task.missionText, 'Original task input differs from frozen spoken goal');
    original.push({ result: item.value, source: descriptor(item) });
  }
  const candidateScenes = Object.entries(inputs.value.hashes).filter(([key, value]) => key.startsWith('scene-package/') && /\.usd[ac]?$/.test(key) && value.sha256 === manifest.value.sceneSourceSha256);
  need(candidateScenes.length === 1, 'Original frozen scene source must be unique');
  const sceneUsd = candidateScenes[0][1].path;
  const launchOptions = { ...options, sceneUsd, spawn: freeze.value.sceneSetup.spawnFallback,
    observerEye: freeze.value.sceneSetup.observerEye, observerTarget: freeze.value.sceneSetup.observerTarget };
  const prior = []; let inheritedExclusions = [];
  if (options.resumeFrom) {
    const checkpoint = resolve(options.resumeFrom);
    const priorPlan = await source(join(checkpoint, 'continuation-plan.json'), 'previous-continuation-plan'); bindings.push(descriptor(priorPlan));
    need(priorPlan.value.originalBatch === base && priorPlan.value.originalManifestSha256 === manifest.sha256
      && priorPlan.value.originalFrozenInputsSha256 === inputs.sha256, 'Checkpoint belongs to a different original task/SUT cohort');
    const priorSummary = await source(join(checkpoint, 'results.json'), 'previous-continuation-summary'); bindings.push(descriptor(priorSummary));
    inheritedExclusions = priorPlan.value.excludedAttempts ?? [];
    for (const row of priorSummary.value.rows.filter(row => manifest.value.tasks.slice(4).some(task => task.id === row.taskId) && row.status !== 'not-run')) {
      const item = await source(row.continuation?.sourceResultPath ?? join(checkpoint, row.taskId, 'result.json'), `previous-${row.taskId}`);
      // New result rows carry provenance; aggregation never changes their goal or execution result.
      need(equal(outcomeOnly(item.value), outcomeOnly(row)), 'Checkpoint aggregate changes a recorded case outcome');
      if (row.continuation?.sourceResultSha256) need(item.sha256 === row.continuation.sourceResultSha256, 'Carried checkpoint source hash mismatch');
      bindings.push(descriptor(item)); prior.push({ result: item.value, source: descriptor(item) });
    }
  }
  const selection = buildContinuationSelection({ manifest: manifest.value, original, prior, inheritedExclusions, continuationId: randomUUID() });
  return { originalBatch: base, manifest, models, inputs, freeze, bindings, selection, launchOptions };
}

async function verifyBoundSources(bindings) { for (const item of bindings) need(sha(await readFile(item.path)) === item.sha256, 'Original/checkpoint evidence changed: ' + item.id); }

/** Real production path only: no dependency seam that fabricates carried trials. */
export async function continueSceneExperiment(options) {
  const context = await loadContinuationSource(options), { manifest, models, inputs, selection, launchOptions } = context;
  const output = resolve(options.outputDir);
  for (const parent of [context.originalBatch, options.resumeFrom].filter(Boolean)) {
    const rel = relative(resolve(parent), output); need(rel !== '' && (rel.startsWith('..') || isAbsolute(rel)), 'New output must be outside every preserved source batch');
  }
  const capture = () => captureExperimentInputs({ sceneUsd: launchOptions.sceneUsd });
  const currentInputs = await capture(), preflight = compareContinuationInputs(inputs.value, currentInputs);
  need(preflight.valid, 'Old frozen SUT/scene/evaluator inputs changed, or another added input exists: ' + [...preflight.changed, ...preflight.added.filter(key => key !== CONTINUATION_INPUT)].join(','));
  await verifyBoundSources(context.bindings);
  await mkdir(output, { recursive: false, mode: 0o700 });
  const plan = { schemaVersion: 'clawspine.scene-continuation-plan.v1', createdAt: new Date().toISOString(), originalBatch: context.originalBatch,
    previousContinuation: options.resumeFrom ?? null, originalManifestSha256: manifest.sha256, originalFrozenInputsSha256: inputs.sha256,
    originalExpectedModelsSha256: models.sha256, originalInputCount: preflight.originalInputCount, addedInput: currentInputs.hashes[CONTINUATION_INPUT],
    plannedTaskDenominator: 10, carriedOutcomes: selection.carry.map(item => ({ taskId: item.result.taskId, source: item.source, originalStatus: item.result.status, originalFullChainPassed: item.result.fullChainPassed })),
    excludedAttempts: selection.excluded, newAttempts: selection.execute, evidenceBindings: context.bindings,
    policy: selection.selectionPolicy, noAutomaticAdmittedRetry: true, experimentalOnly: true, benchmarkAdmissionCertified: false };
  await writeNew(join(output, 'continuation-plan.json'), plan);
  await writeNew(join(output, 'private-manifest.json'), manifest.bytes); await writeNew(join(output, 'expected-models.json'), models.bytes);
  await writeNew(join(output, 'frozen-inputs.json'), currentInputs); await writeNew(join(output, 'original-input-verification.json'), preflight);
  await mkdir(join(output, 'carryover'), { mode: 0o700 }); await mkdir(join(output, 'excluded-attempts'), { mode: 0o700 });
  const results = [];
  for (const item of selection.carry) {
    const bytes = await readFile(item.source.path); need(sha(bytes) === item.source.sha256, 'Carryover changed after preregistration');
    const path = join(output, 'carryover', `${item.result.taskId}.result.json`); await writeNew(path, bytes);
    results.push({ ...structuredClone(item.result), continuation: { ...(item.result.continuation ?? {}), selection: 'carried-unchanged',
      sourceResultPath: item.source.path, sourceResultSha256: item.source.sha256, sourceBatch: context.originalBatch, copiedEvidencePath: path } });
  }
  for (const [index, item] of selection.excluded.entries()) {
    const bytes = await readFile(item.source.path); need(sha(bytes) === item.source.sha256, 'Excluded interrupted evidence changed');
    await writeNew(join(output, 'excluded-attempts', `${index + 1}-${item.taskId}.result.json`), bytes);
  }
  let stopReason = null;
  const abort = new AbortController(), interruptedSignal = () => abort.abort(new Error('Continuation interrupted'));
  const report = async () => {
    const summary = { ...runtimeSuiteSummary(manifest.value, results), originalBatch: context.originalBatch, continuationPlan: join(output, 'continuation-plan.json'),
      carriedResultCount: selection.carry.length, newAttemptRecords: results.length - selection.carry.length, excludedInterruptedAttempts: selection.excluded,
      experimentalOnly: true, benchmarkAdmissionCertified: false, stopReason };
    await updatePrivate(join(output, 'results.json'), summary);
    await updatePrivate(join(output, 'REPORT.md'), '# Explicit continuation of the interrupted kitchen experiment\n\n'
      + `Original completed failures are unchanged. Fixed denominator: 10. ${selection.excluded.length} interrupted attempt(s) remain separately preserved and are not substituted silently.\n\n`
      + `[Preregistered continuation plan](continuation-plan.json). Original batch: ${context.originalBatch}. Strict native-reader coverage remains conservative; post-hoc descriptive coverage does not rescore outcomes.\n\n`
      + renderRuntimeReport(manifest.value, results));
    return summary;
  };
  const integrity = async () => {
    await verifyBoundSources(context.bindings);
    const checked = await verifyExperimentInputs(currentInputs, capture);
    need(checked.valid, 'Continuation frozen inputs changed: ' + checked.changed.join(',')); return checked;
  };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, interruptedSignal);
  await report();
  try {
    for (const planned of selection.execute) {
      if (abort.signal.aborted) break;
      const task = manifest.value.tasks.find(task => task.id === planned.taskId), taskDir = join(output, task.id);
      await mkdir(taskDir, { mode: 0o700 }); await writeNew(join(taskDir, 'input-integrity-before.json'), await integrity());
      const cfg = sceneOnlyConfiguration(launchOptions, manifest.value, task, join(taskDir, 'runtime'));
      await writeNew(join(taskDir, 'preregistered-attempt.json'), planned);
      await writeNew(join(taskDir, 'scene-preparation.json'), { taskId: task.id, seed: cfg.seed, spawn: cfg.spawn, observerEye: cfg.observerEye, observerTarget: cfg.observerTarget, phase: 'pre-admission-only' });
      let state, dispatch, failure;
      console.log(`[Scene continuation] ${task.id}: new preregistered attempt, fresh body/policy/DSH; completed earlier cases are not rerun.`);
      try {
        state = await launchSim(cfg, { onReady: async value => {
          state = value.state; await integrity();
          const signal = AbortSignal.any([abort.signal, value.signal]); signal.throwIfAborted();
          await writeNew(join(taskDir, 'attempt-runtime-binding.json'), { ...planned, backendRunId: state.runId, expectedTrialEpisodeId: `${state.runId}:${task.id}`, boundBeforeNativeSubmission: true });
          const token = (await readFile(state.adminTokenFile, 'utf8')).trim();
          const readAudit = async currentSignal => {
            const response = await fetch(`http://127.0.0.1:${state.backendPort}/v1/audit-snapshot`, { headers: { authorization: 'Bearer ' + token }, redirect: 'error',
              signal: AbortSignal.any([AbortSignal.timeout(3000), ...(currentSignal ? [currentSignal] : [])]) });
            need(response.ok, 'Private audit HTTP ' + response.status); return response.json();
          };
          const client = await connectArenaDsh(state.webUrl);
          try { dispatch = await dispatchExperimentalTask({ client, readAudit, task, state, signal, persist: (name, data) => writeNew(join(taskDir, name), data) }); }
          finally { client.close(); }
        } });
      } catch (error) { failure = safeError(error); }
      try { state = JSON.parse(await readFile(join(cfg.runDir, 'run.json'), 'utf8')); } catch { /* original launcher may fail before ready */ }
      let unchanged = true;
      try { await writeNew(join(taskDir, 'input-integrity-after.json'), await integrity()); }
      catch (error) { unchanged = false; stopReason = 'frozen-inputs-changed'; await writeNew(join(taskDir, 'input-integrity-error.json'), { error: safeError(error) }); }
      let row = { ...evaluateRuntimeTrial({ manifest: manifest.value, taskId: task.id, trial: null }),
        ...(dispatch ? { physicalTrial: null, robotExecutionCompleted: null } : {}), status: dispatch ? 'evidence-unavailable' : 'infrastructure-not-admitted', errors: [failure ?? 'Strict native/physics audit not available'] };
      if (dispatch && state?.dshHome) {
        try {
          const collected = await collectUnifiedNativeEvidence({ dshHome: state.dshHome, outputDir: join(taskDir, 'native-private'), robotId: manifest.value.robotId,
            requestId: dispatch.requestId, expectedUserText: task.missionText, trialEpisodeId: dispatch.trialEpisodeId, expectedModels: models.value, submissionMonotonicMs: dispatch.submissionMonotonicMs });
          const trial = await loadUnifiedTrial({ manifest: manifest.value, taskId: task.id, backendDir: join(cfg.runDir, 'physical'), nativeEvidencePath: collected.evidencePath, trialBoundaryPath: join(taskDir, 'trial-boundary.json') });
          row = await auditRuntimeTrial({ manifest: manifest.value, taskId: task.id, trial }); await writeNew(join(taskDir, 'derived-trial.json'), trial);
          Object.assign(row, { nativeModelRequestCount: collected.modelRequestCount, nativePhysicalCommandReceipts: collected.physicalHostReceipts,
            coveredAgentPlugins: collected.coveredAgentPlugins, missionAssessmentStates: collected.missionAssessmentStates ?? null, physicalCommandOutcomes: collected.physicalCommandOutcomes ?? null });
        } catch (error) { row.errors.push(safeError(error)); }
      }
      Object.assign(row, { nativeDispatch: dispatch ?? null, launchError: failure ?? null, cleanup: state?.cleanup ?? null, inputIntegrity: unchanged,
        continuation: { selection: 'new-preregistered-attempt', attemptId: planned.attemptId, sourceBatch: context.originalBatch, replacedInterruptedAttempts: planned.replacesInterruptedAttempt },
        fullChainDefinition: 'Original frozen evaluator/strict native evidence unchanged. Task goal, model assessment, Core/body outcome and cleanup are distinct.',
        executionBoundaryScope: 'Goal and in-boundary execution audit unchanged; later cleanup drain is reported separately and cannot rescue goals.' });
      if (dispatch?.timedOut) { row.fullChainPassed = false; row.status = 'budget-exhausted'; row.budgetExceeded = true; }
      if (dispatch?.error || dispatch?.endReason === 'outer-interrupted') { row.fullChainPassed = false; row.errors.push(dispatch.endReason); }
      if (failure || !unchanged || !clean(row)) { row.fullChainPassed = false; row.errors.push(...(failure ? ['launcher-failure'] : []), ...(!unchanged ? ['frozen-inputs-changed'] : []), ...(!clean(row) ? ['cleanup-not-verified'] : [])); }
      if (!clean(row) && state?.containers?.length) stopReason ??= 'owned-runtime-cleanup-not-verified';
      await writeNew(join(taskDir, 'result.json'), row); results.push(row); await report();
      console.log(`[Scene continuation] ${task.id}: ${row.status}; goal=${row.goalAchieved}; full-chain=${row.fullChainPassed}.`);
      if (stopReason) break;
    }
  } finally {
    if (abort.signal.aborted) stopReason ??= 'outer-interrupted';
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, interruptedSignal);
    await report();
  }
  return { outputDir: output, ...await report() };
}

if (process.argv[1] && resolve(process.argv[1]) === MODULE_PATH) {
  if (process.argv.includes('--help')) console.log(help);
  else continueSceneExperiment(parseContinuationOptions(process.argv.slice(2))).then(result => {
    console.log(`[Scene continuation] ${result.completedReports}/10 selected records; ${result.successes}/10 full-chain. ${join(result.outputDir, 'REPORT.md')}`);
    if (result.stopReason) process.exitCode = 1;
  }).catch(error => { console.error('[Scene continuation] ' + safeError(error)); process.exitCode = 1; });
}
