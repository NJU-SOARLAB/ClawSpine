#!/usr/bin/env node
// OUTER developer experiment; never a robot skill, VLA substitute or goal oracle.
import { createReadStream, existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchSim, parseSimOptions } from '../launch_dsh_sim.mjs';
import { requirePrivateDirectory, writePrivateJson } from '../arena/launch-support.mjs';
import { connectArenaDsh } from '../arena/dsh-client.mjs';
import { captureExperimentInputs, verifyExperimentInputs, dispatchExperimentalTask } from './run-scene-experiment.mjs';
import { collectUnifiedNativeEvidence, WHOLE_BODY_NATIVE_PLUGINS } from './unified-native-evidence.mjs';

export const WHOLE_BODY_SMOKE_GOAL = '往前走一小段，停下来抬起右手打个招呼，再把手放下。';
export const smokeModels = () => Object.fromEntries(WHOLE_BODY_NATIVE_PLUGINS.map(plugin => [plugin,
  ['hr-safeguard', 'hr-maintenance'].includes(plugin)
    ? { provider: 'deepseek-official', model: 'deepseek-flash' }
    : { provider: 'codex', model: 'gpt-6-astra' }]));

export function smokeConfiguration(argv) {
  // Scene and camera are ordinary launch data. The spoken request is fixed;
  // private joint trajectories, object goals and extra replies cannot be injected.
  const defaults = ['--scene-usd', join(homedir(), '.cache/clawspine/scene-assets/lightwheel/robocasa-kitchen-layout1-style1/robocasakitchen-1-1/scene.usd'),
    '--scene-id', 'lightwheel-robocasa-kitchen-layout1-style1', '--spawn', '2.5,-2,0,1.5707963267948966',
    '--observer-eye', '2.75,-4.4,2.2', '--observer-target', '2.75,-0.4,1.2'];
  if (argv.includes('--prepare-only') || argv.includes('--control-mode')) throw new Error('This one-shot smoke requires whole_body mode and a real run');
  const sceneArgs = argv.includes('--scene-usd') ? [] : defaults;
  return parseSimOptions([...sceneArgs, ...argv, '--control-mode', 'whole_body', ...(argv.includes('--skip-build') ? [] : ['--skip-build'])]);
}

const identityKey = identity => JSON.stringify(['robotId', 'ownerId', 'runId', 'sourceSessionId', 'episodeId', 'physicalInvocationId'].map(key => identity?.[key]));
async function* lines(path) {
  const stream = createReadStream(path);
  try { for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) if (line.trim()) yield JSON.parse(line); }
  finally { stream.destroy(); }
}

/** Independent measured facts; neither word 'finished' nor an ACK earns goal success. */
export async function readWholeBodyFacts(physicalDir) {
  const executions = new Map(), acknowledgements = new Set();
  let nativeClientInstantiated = null, first, last, sampleCount = 0;
  const ranges = {};
  for await (const event of lines(join(physicalDir, 'events.jsonl'))) {
    if (event.event === 'core-release-acknowledged') acknowledgements.add(identityKey(event.identity));
    if (event.event === 'whole-body-segment-started') {
      nativeClientInstantiated = nativeClientInstantiated === true || event.vlaClientInstantiated !== false;
    }
  }
  for await (const sample of lines(join(physicalDir, 'audit.jsonl'))) {
    const execution = sample.execution;
    if (!execution?.executionId) continue;
    sampleCount++;
    first ??= sample; last = sample;
    const key = identityKey(execution.identity), previous = executions.get(key);
    if (previous && previous.executionId !== execution.executionId) throw new Error('Body reused a physical identity');
    const counters = {};
    for (const name of ['wholeBodyControlSteps', 'navigationControlSteps', 'nativeControlSteps', 'physicsSteps', 'holdControlSteps', 'policyQueriesAttempted', 'policyQueriesCompleted']) {
      const value = execution[name] ?? 0;
      if (!Number.isSafeInteger(value) || value < (previous?.[name] ?? 0)) throw new Error('Invalid or regressing physical counter: ' + name);
      counters[name] = value;
    }
    executions.set(key, { identity: execution.identity, executionId: execution.executionId, skill: execution.skill, request: execution.request,
      status: execution.status, reason: execution.reason ?? null, controllerQuiescent: execution.controllerQuiescent === true,
      ...counters, coreReleaseAcknowledged: acknowledgements.has(key) });
    for (const [name, joint] of Object.entries(sample.joints ?? {})) {
      const q = joint.position;
      if (!Number.isFinite(q)) throw new Error('Non-finite measured joint');
      const range = ranges[name] ?? { min: q, max: q, first: q, last: q };
      range.min = Math.min(range.min, q); range.max = Math.max(range.max, q); range.last = q; ranges[name] = range;
    }
  }
  const rows = [...executions.values()];
  const totals = Object.fromEntries(['wholeBodyControlSteps', 'navigationControlSteps', 'nativeControlSteps', 'physicsSteps', 'holdControlSteps', 'policyQueriesAttempted', 'policyQueriesCompleted'].map(name => [name, rows.reduce((sum, row) => sum + row[name], 0)]));
  return { measuredSamples: sampleCount, executions: rows, totals, nativeClientInstantiated,
    nonzeroWholeBodyVelocityExecutions: rows.filter(row => row.skill === 'whole_body' && row.wholeBodyControlSteps > 0
      && Math.hypot(row.request.velocity.vx, row.request.velocity.vy, row.request.velocity.wz) > 0).length,
    firstMeasuredPose: first?.pose ?? null, lastMeasuredPose: last?.pose ?? null,
    netPlanarDisplacementM: first && last ? Math.hypot(last.pose.position.x - first.pose.position.x, last.pose.position.y - first.pose.position.y) : null,
    jointRanges: ranges, semanticGoalJudgment: null, samplesIncludePostBoundaryStop: true };
}

export async function runWholeBodySmoke(cfg) {
  const outputDir = mkdtempSync(join(requirePrivateDirectory(join(homedir(), '.local/state/clawspine/whole-body-smoke')), 'run.'));
  const save = (name, value) => writePrivateJson(join(outputDir, name), value, true);
  const task = { id: 'direct-whole-body-move-and-greet', missionText: WHOLE_BODY_SMOKE_GOAL, budget: { wallSeconds: 600, simulationSeconds: 120 } };
  const definition = { schema: 'clawspine.whole-body-smoke.v1', scope: 'single-unscored-native-development-trial', task, expectedModels: smokeModels(),
    directOuterRobotCalls: false, privilegedTaskDataDispatched: false, retriesAllowed: false, goalSuccessJudged: false };
  save('definition.json', definition);
  const frozen = await captureExperimentInputs({ sceneUsd: cfg.sceneUsd }); save('frozen-inputs.json', frozen);
  console.log('[Whole body smoke] Private artifacts: ' + outputDir);
  const runDir = join(outputDir, 'runtime');
  let state, dispatch, launchError;
  try {
    state = await launchSim({ ...cfg, runDir }, { onReady: async ({ state: ready, signal }) => {
      state = ready;
      const unchanged = await verifyExperimentInputs(frozen, () => captureExperimentInputs({ sceneUsd: cfg.sceneUsd }));
      save('pre-dispatch-input-check.json', unchanged);
      if (!unchanged.valid) throw new Error('Code/scene inputs changed before the single prompt');
      const token = readFileSync(ready.adminTokenFile, 'utf8').trim();
      const readAudit = async currentSignal => {
        const response = await fetch('http://127.0.0.1:' + ready.backendPort + '/v1/audit-snapshot', {
          headers: { authorization: 'Bearer ' + token }, redirect: 'error',
          signal: AbortSignal.any([AbortSignal.timeout(5000), ...(currentSignal ? [currentSignal] : [])]),
        });
        if (!response.ok) throw new Error('Private measured-audit endpoint failed');
        return response.json();
      };
      const client = await connectArenaDsh(ready.webUrl);
      try { dispatch = await dispatchExperimentalTask({ client, readAudit, task, state: ready, signal,
        persist: async (name, value) => save(name, value) }); }
      finally { client.close(); }
    } });
  } catch (error) { launchError = String(error.message).replace(/https?:\/\/[^\s"']+/g, '[private-service-url]'); }
  if (existsSync(join(runDir, 'run.json'))) state = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
  const result = { ...definition, outputDir, runDir, dispatch: dispatch ?? null, launchError: launchError ?? null, cleanup: state?.cleanup ?? null,
    nativeEvidence: null, physicalFacts: null, errors: [] };
  if (dispatch) {
    try { result.nativeEvidence = await collectUnifiedNativeEvidence({ dshHome: state.dshHome, outputDir: join(outputDir, 'native-private'),
      plugins: WHOLE_BODY_NATIVE_PLUGINS, robotId: state.robotId, requestId: dispatch.requestId, expectedUserText: task.missionText,
      trialEpisodeId: dispatch.trialEpisodeId, submissionMonotonicMs: dispatch.submissionMonotonicMs, expectedModels: smokeModels() }); }
    catch (error) { result.errors.push('Native reader: ' + error.message); }
    try { result.physicalFacts = await readWholeBodyFacts(join(runDir, 'physical')); save('physical-facts.json', result.physicalFacts); }
    catch (error) { result.errors.push('Physical reader: ' + error.message); }
  }
  result.inputCheck = await verifyExperimentInputs(frozen, () => captureExperimentInputs({ sceneUsd: cfg.sceneUsd }));
  save('result.json', result);
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log('Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/scene-bench/run-whole-body-smoke.mjs [scene launcher options]\nBuild first and complete plugin OAuth login, then stop the login host. Default: verified Lightwheel kitchen spawn. One native spoken goal, 600s wall/120s simulation, no retries; no task-success claim.');
  else runWholeBodySmoke(smokeConfiguration(process.argv.slice(2))).then(result => {
    console.log(JSON.stringify({ outputDir: result.outputDir, launchError: result.launchError, actualUserObserved: result.dispatch?.actualUserObserved ?? false,
      nativeModelRequests: result.nativeEvidence?.modelRequestCount ?? null, physicalHostReceipts: result.nativeEvidence?.physicalHostReceipts ?? null,
      wholeBodyControlSteps: result.physicalFacts?.totals?.wholeBodyControlSteps ?? null, policyQueries: result.physicalFacts?.totals?.policyQueriesCompleted ?? null,
      cleanup: result.cleanup, inputsUnchanged: result.inputCheck.valid, errors: result.errors, semanticGoalJudgment: null }));
    if (result.launchError || result.errors.length || !result.inputCheck.valid || !result.cleanup?.ownedContainersCleaned || !result.cleanup.dshStopped || result.cleanup.dshForced || result.cleanup.physicalDrainObserved === false) process.exitCode = 1;
  }).catch(error => { console.error(String(error.message).replace(/https?:\/\/[^\s"']+/g, '[private-service-url]')); process.exitCode = 1; });
}
