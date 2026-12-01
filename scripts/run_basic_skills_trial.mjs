#!/usr/bin/env node
/** One local trial; native DSH supplies every task decision and robot action. */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { rsiOptions, launchRsi } from './launch_dsh_rsi.mjs';
import { executeNativeTrial } from './cluster/native-trial.mjs';
import { BOX_TASK } from './cluster/contract.mjs';

export function basicSkillsMission(wallSeconds, encouragePi05 = false) {
  return BOX_TASK + (encouragePi05
    ? ' 这次鼓励你积极调用已有的π0.5，把它的输出用于任务尝试，并根据相机、本体和接触等实际反馈，编写和迭代修正程序，使π0.5与当前机器人及SONIC配合达到目标。修正方案由你自己决定；请保留调用、修正代码和实际执行的证据。'
    : '') + ` 本次尝试的时间上限为${wallSeconds}秒；到时停止并说明实际结果。`;
}

export async function runBasicSkillsTrial({ output, wallSeconds = 900, smokeOnly = false, encouragePi05 = false, args = [] }) {
  if (!Number.isFinite(wallSeconds) || wallSeconds < 1 || wallSeconds > 1800) throw new Error('wallSeconds must be 1..1800');
  output = resolve(output);
  mkdirSync(output, { mode: 0o700 });
  const save = (file, value) => writeFileSync(join(output, file), JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  const cfg = rsiOptions([...args, '--run-dir', join(output, 'runtime'), '--settings-file', join(output, 'settings/native.json'), '--no-open', '--web-access', 'local']);
  if (cfg.robotWorkspace || cfg.resumeDshHome || cfg.resumeSessionId) throw new Error('A basic-skills trial starts with a new workspace and native session');
  if (cfg.controller !== 'sonic' || !cfg.pi05Endpoint) throw new Error('This trial requires a real SONIC controller and a pi05 endpoint');
  mkdirSync(join(output, 'settings'), { mode: 0o700 });
  // The current collector tracks one simulator epoch. No reset bypass of its evidence boundary.
  writeFileSync(join(output, 'settings/native.json'), JSON.stringify({ allowSimulationRestart: false, privilegedInfo: false }) + '\n', { mode: 0o600 });
  const expectedModel = { provider: cfg.modelProvider ?? 'codex', model: cfg.model ?? 'gpt-6-astra' };
  const trial = { id: 'basic-skills-' + randomUUID(), wallSeconds,
    missionText: basicSkillsMission(wallSeconds, encouragePi05) };
  save('experiment.json', { schema: 'clawspine.basic-skills-experiment.v1', trial, expectedModel,
    kind: smokeOnly ? 'infrastructure-preflight-no-task' : 'single-local-module-evolution-development',
    concurrency: 1, controller: 'sonic', checkpoint: 'pi05_base',
    additionalTraining: false, outerActionPlanProvided: false,
    policyUse: encouragePi05 ? 'explicitly-encouraged-pi05-with-agent-written-corrections' : 'optional-without-specific-encouragement',
    cleanStart: { freshWorkspace: true, freshNativeSession: true, previousGeneratedModules: false },
    mutableScope: 'native agent workspace modules and Low Reflexes',
    observation: 'default permitted cameras, kinematics, proprioception and robot contacts; no scene ground truth',
    retry: 'none after native admission', evaluator: 'existing Galileo physical box-transfer audit' });
  let result, state;
  try {
    state = await launchRsi(cfg, { onReady: async ({ state: ready, signal }) => {
      state = ready;
      const policyHealth = async () => {
        const response = await fetch(cfg.pi05Endpoint + '/health', { signal: AbortSignal.timeout(10000), redirect: 'error' });
        if (!response.ok) throw new Error('PI05_HEALTH_UNAVAILABLE');
        return response.json();
      };
      save('pi05-before.json', await policyHealth());
      if (smokeOnly) {
        result = { status: 'infrastructure-ready-no-task', taskSuccess: null, nativePromptAttempted: false };
        save('preflight.json', { ...result, runId: ready.runId, modelSelection: ready.modelSelection });
      } else result = await executeNativeTrial({ state: ready, signal, trial, expectedModel, output });
      try { save('pi05-after.json', await policyHealth()); } catch { result.policyFinalHealthMissing = true; }
    } });
  } catch (error) {
    result ??= { status: 'infrastructure-error-before-admission', taskSuccess: null, nativePromptAttempted: false };
    result.launchError = String(error.message).replace(/https?:\/\/[^\s"']+/g, '[private-url]');
  }
  try { state = JSON.parse(readFileSync(join(output, 'runtime/run.json'), 'utf8')); } catch {}
  result = { ...result, cleanup: state?.cleanup, completedAt: new Date().toISOString() };
  save('result.json', result);
  console.log(JSON.stringify({ output, status: result.status, taskSuccess: result.taskSuccess, error: result.launchError }));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const argv = process.argv.slice(2), options = { args: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--output') options.output = argv[++i];
    else if (argv[i] === '--wall-seconds') options.wallSeconds = Number(argv[++i]);
    else if (argv[i] === '--smoke-only') options.smokeOnly = true;
    else if (argv[i] === '--encourage-pi05') options.encouragePi05 = true;
    else options.args.push(argv[i]);
  }
  if (!options.output) throw new Error('Use --output NEW_DIRECTORY and native launcher controller/policy options');
  await runBasicSkillsTrial(options);
}
