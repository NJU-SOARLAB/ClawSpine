#!/usr/bin/env node
/** Launch one official RoboDojo episode with an ordinary native DSH session. */
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { copyFileSync, cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createBackendToken, requireFreePort, writePrivateJson } from './arena/launch-support.mjs';
import { connectArenaDsh } from './arena/dsh-client.mjs';
import { connectDshWeb, dshWebUrlFromOutput, redactDshWebTokens } from './dsh/web-auth.mjs';
import { prepareProviderInheritance } from './dsh/provider-inheritance.mjs';
import { resolveWebNetwork, webNetworkPatch, browserEntries, printBrowserEntries } from './dsh/web-network.mjs';
import { openDashboard } from './dsh/open-dashboard.mjs';
import { startNativeDshWindow } from './dsh/native-window-recording.mjs';
import { createNativeRobotSession } from './rsi/native-session.mjs';
import { observeNativeUserTurn } from './scene-bench/run-scene-experiment.mjs';
import { NativeTrialSessions } from './cluster/native-trial.mjs';
import { resolveDojoModel, snapshotNativePackages } from './robodojo/launch-support.mjs';
import { ROBOT_GUIDANCE } from '../playground/tools/robodojo/dsh-plugin.mjs';
import { SUBSCRIPTION_PROVIDER_PIN, DEFAULT_SUBSCRIPTION_DSH_HOME, inspectSubscriptionAuthHome, attachSubscriptionStore, makeSubscriptionLoginOverlay, subscriptionUltraCompatibilityRow } from './ai/subscription-provider.mjs';
import { applySubscriptionCatalogPatch } from './ai/subscription-catalog-patch.mjs';

const mainRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const integration = join(mainRepo, 'playground/tools/robodojo');
const pin = JSON.parse(readFileSync(join(integration, 'upstream.json'), 'utf8'));
export const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 corepack pnpm@11.7.0 dsh:dojo
  [--task stack_bowls] [--seed 0] [--layout 0] [--record-ui]
  [--evaluate --wall-seconds 600] [--run-dir NEW_DIRECTORY]
  [--task-context PUBLIC_GUIDANCE]
  [--port 8891] [--backend-port 28581] [--policy-port 28582]
  [--cache DIRECTORY] [--gpu 0] [--gpu-wait-seconds 900]
  [--model-provider PROVIDER --model MODEL] [--reasoning-effort EFFORT]
  [--provider-dsh-home DSH_HOME] [--subscription-dsh-home DSH_HOME]
  [--no-auto-title]
  [--joint-only] [--record-video] [--skip-build] [--prepare-only]
  [--open | --no-open] [--list]

Official RoboDojo dual_x5 robot; this does not replace G1. All upstream task
configurations share one platform adapter. Default opens an interactive native
DSH session. --evaluate submits the official instruction once and saves the
outer official judge result on completion/deadline. Task success is independent
of integration success. --record-ui records the actual native DSH browser window.
The current DSH model/provider settings inherit; there is no silent model fallback.
Ctrl-C stops only this run, drains robot commands, and preserves all evidence.
`;

export function parseDojoOptions(argv) {
  const cfg = { task: 'stack_bowls', seed: 0, layout: 0, port: 8891, backendPort: 28581, policyPort: 28582,
    wallSeconds: 600, gpu: '0', gpuWaitSeconds: 900, cache: join(homedir(), '.cache/clawspine/robodojo'),
    policyPython: join(homedir(), '.cache/clawspine/robodojo-protocol-venv/bin/python'),
    image: 'clawspine/robodojo:isaac5.1-ee67a1468510-planner2', browserOpen: 'auto' };
  const flags = { '--evaluate': 'evaluate', '--record-ui': 'recordUi', '--record-video': 'recordVideo', '--joint-only': 'jointOnly',
    '--skip-build': 'skipBuild', '--prepare-only': 'prepareOnly', '--list': 'list', '--no-auto-title': 'noAutoTitle' };
  const values = { '--task': 'task', '--seed': 'seed', '--layout': 'layout', '--port': 'port', '--backend-port': 'backendPort',
    '--policy-port': 'policyPort', '--wall-seconds': 'wallSeconds', '--run-dir': 'runDir', '--cache': 'cache', '--gpu': 'gpu',
    '--gpu-wait-seconds': 'gpuWaitSeconds', '--policy-python': 'policyPython', '--image': 'image', '--model-provider': 'modelProvider',
    '--model': 'model', '--reasoning-effort': 'reasoningEffort', '--provider-dsh-home': 'providerDshHome', '--subscription-dsh-home': 'subscriptionDshHome',
    '--task-context': 'taskContext' };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    if (seen.has(key)) throw new Error('Duplicate option: ' + key);
    seen.add(key);
    if (flags[key]) { cfg[flags[key]] = true; continue; }
    if (key === '--open' || key === '--no-open') {
      if (cfg.browserOpen !== 'auto') throw new Error('--open and --no-open are mutually exclusive');
      cfg.browserOpen = key === '--open' ? 'always' : 'never'; continue;
    }
    const name = values[key], value = argv[++i];
    if (!name || !value || value.startsWith('--')) throw new Error('Unknown/missing option; use --help');
    cfg[name] = ['seed', 'layout', 'port', 'backendPort', 'policyPort', 'wallSeconds', 'gpuWaitSeconds'].includes(name) ? Number(value) : value;
  }
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(cfg.task)) throw new Error('Select an official task configuration name');
  if (![0, 1, 2].includes(cfg.seed) || !Number.isSafeInteger(cfg.layout) || cfg.layout < 0) throw new Error('Official seeds are 0, 1, 2; layout must be a nonnegative integer');
  if (!Number.isInteger(cfg.wallSeconds) || cfg.wallSeconds < 1 || cfg.wallSeconds > 1800) throw new Error('wall-seconds must be 1..1800');
  if (cfg.taskContext !== undefined && (!cfg.evaluate || !cfg.taskContext.trim())) throw new Error('task-context requires --evaluate and nonempty public guidance');
  if (!Number.isInteger(cfg.gpuWaitSeconds) || cfg.gpuWaitSeconds < 0 || cfg.gpuWaitSeconds > 900) throw new Error('gpu-wait-seconds must be 0..900');
  if (!/^(?:\d+|GPU-[A-Za-z0-9-]+)$/.test(cfg.gpu)) throw new Error('Select one GPU');
  const ports = [cfg.port, cfg.backendPort, cfg.policyPort];
  if (ports.some(p => !Number.isInteger(p) || p < 1024 || p > 65535) || new Set(ports).size !== 3) throw new Error('Select three different valid ports');
  for (const name of ['runDir', 'cache', 'providerDshHome', 'subscriptionDshHome']) if (cfg[name]) cfg[name] = resolve(cfg[name]);
  return cfg;
}

export function dojoPatch({ workspace, pluginPath, tokenFile, backendPort, robotId, sessionId, selection, settingsPath, noAutoTitle = false }) {
  const rows = [{ id: 'tools', config: { mode: 'both' } }, { id: 'agent-default-model', config: selection },
    ...(noAutoTitle ? [{ id: 'session-title-llm', disabled: true }] : []),
    { insert: [
      ...(selection.provider === 'codex' ? [subscriptionUltraCompatibilityRow()] : []),
      { id: 'clawspine-native-robot', name: '@clawspine/dsh-runtime/native', config: { robotId, workspace,
        defaultSessionId: sessionId, environment: 'simulation', instructionsPath: 'ROBOT_CONTEXT.md', platformGuidance: ROBOT_GUIDANCE, settingsPath } },
      { id: 'clawspine-dual-arm-sim', name: pluginPath, config: { robotId, baseURL: 'http://127.0.0.1:' + backendPort, tokenFile } },
      { id: 'clawspine-dsh-ui', name: '@clawspine/dsh-ui' },
    ] }];
  return (selection.provider === 'codex' ? makeSubscriptionLoginOverlay() : '') + rows.map(row => '- ' + JSON.stringify(row)).join('\n') + '\n';
}

/** The outer dispatcher submits only a spoken task; it never calls action tools. */
export async function evaluateDojo({ client, sessionId, selection, instruction, taskContext, wallSeconds, api, runDir, signal,
  scope = 'official-single-episode' }) {
  if (!['official-single-episode', 'development-interface-acceptance'].includes(scope)) throw new Error('Unknown outer experiment scope');
  if (typeof instruction !== 'string' || !instruction.trim()) throw new Error('Official task instruction missing');
  if (taskContext !== undefined && (typeof taskContext !== 'string' || !taskContext.trim())) throw new Error('Public task context must be nonempty text');
  const sessions = new NativeTrialSessions(client, sessionId);
  await sessions.refresh(); sessions.freezeBaseline();
  const requestId = randomUUID();
  const mission = [instruction, ...(taskContext === undefined ? [] : [taskContext]),
    `The wall-clock budget for this attempt is ${wallSeconds} seconds. Stop at the deadline and report what actually happened.`].join('\n');
  const experiment = { schema: 'clawspine.robodojo-native-trial.v1', scope, taskInstruction: instruction, mission, requestId,
    ...(taskContext === undefined ? {} : { taskContext }),
    sessionId, modelSelection: selection, wallSeconds, nativeIngress: true, outerRobotActions: 0, taskSuccess: null,
    observations: 'official cameras and robot proprioception', evaluator: 'private official RoboDojo reward/score', denominator: 1 };
  writePrivateJson(join(runDir, 'experiment.json'), experiment, true);
  const began = performance.now();
  experiment.admission = await client.prompt(sessionId, mission, { requestId, signal });
  writePrivateJson(join(runDir, 'experiment.json'), experiment);
  let observed, timedOut = false, lastError;
  while (!signal.aborted && performance.now() - began < wallSeconds * 1000) {
    try {
      await sessions.refresh();
      observed = observeNativeUserTurn(sessions.entries.get(sessionId).snapshot, requestId, observed?.observed ? observed : null);
      if (observed.settled && sessions.summary().allIdle) break;
      lastError = undefined;
    } catch (error) { lastError = redactDshWebTokens(error.message); }
    await delay(1000);
  }
  timedOut = !observed?.settled || !sessions.summary().allIdle;
  if (timedOut || signal.aborted) experiment.cancellation = await sessions.cancel();
  experiment.stopReceipt = await api('/stop', { reason: timedOut ? 'Outer trial deadline' : 'Native trial settled' });
  await sessions.refresh();
  const evidence = sessions.evidence(observed, selection);
  for (const entry of sessions.entries.values()) if (entry.snapshot) writePrivateJson(join(runDir, 'native-session-' + entry.sessionId + '.json'), entry.snapshot);
  const finish = await api('/finish', { reason: timedOut ? 'wall-budget' : 'native-turn-ended', admitted: true }, true);
  // /finish acknowledges drain; the main simulation thread writes the official
  // judge result afterward. An HTTP acknowledgement is never a benchmark score.
  const resultPath = join(runDir, 'physical/result.json');
  let evaluation;
  const finishDeadline = Date.now() + 60000;
  while (Date.now() < finishDeadline) {
    if (existsSync(resultPath)) { const value = JSON.parse(readFileSync(resultPath, 'utf8')); if (value.finalized) { evaluation = value; break; } }
    await delay(200);
  }
  if (!evaluation) throw new Error('Official evaluator produced no finalized result');
  const result = { ...experiment, completedAt: new Date().toISOString(), timedOut, interrupted: signal.aborted, nativeUser: observed,
    nativeEvidence: evidence, sessions: sessions.summary(), finish, evaluation,
    taskSuccess: scope === 'official-single-episode' && evidence.modelConfirmed ? evaluation.taskSuccess ?? null : null,
    actualWallSeconds: (performance.now() - began) / 1000, ...(lastError ? { observationError: lastError } : {}) };
  writePrivateJson(join(runDir, 'trial-result.json'), result, true);
  return result;
}

export async function launchDojo(cfg, hooks = {}) {
  if (cfg.list) {
    const child = spawn('python3', [join(integration, 'robodojo.py'), 'list', '--cache', cfg.cache], { stdio: 'inherit' });
    return await new Promise((done, fail) => { child.once('error', fail); child.once('exit', code => code === 0 ? done({ listed: true }) : fail(new Error('Inventory failed'))); });
  }
  if (process.env.ACCEPT_EULA !== 'Y') throw new Error('Set ACCEPT_EULA=Y for the already installed Isaac runtime');
  process.umask(0o077);
  const parent = join(homedir(), '.local/state/clawspine/robodojo-dsh');
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const runDir = cfg.runDir ?? mkdtempSync(join(parent, 'run-'));
  if (cfg.runDir) mkdirSync(runDir, { mode: 0o700 });
  const runId = 'cs-dojo-' + randomBytes(6).toString('hex'), robotId = 'dual-x5-dojo', sessionId = randomUUID();
  const { selection, source: modelSource } = resolveDojoModel(cfg);
  const source = join(cfg.cache, 'RoboDojo-' + pin.revision.slice(0, 12));
  const folders = ['integration', 'physical', 'actor-auth', 'admin-auth', 'agent-workspace', 'settings'];
  for (const dir of folders) mkdirSync(join(runDir, dir), { mode: 0o700 });
  const actorTokenFile = join(runDir, 'actor-auth/token'), adminTokenFile = join(runDir, 'admin-auth/token');
  const actorToken = createBackendToken(actorTokenFile), adminToken = createBackendToken(adminTokenFile);
  const workspace = join(runDir, 'agent-workspace'), snapshot = join(runDir, 'integration');
  cpSync(integration, snapshot, { recursive: true, filter: path => !path.includes('__pycache__') && !path.includes('node_modules') });
  const frozenFiles = {};
  const hashFiles = (dir, label = '') => { for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.isSymbolicLink()) continue;
    const path = join(dir, item.name), key = join(label, item.name);
    if (item.isDirectory()) hashFiles(path, key); else if (item.isFile()) frozenFiles[key] = createHash('sha256').update(readFileSync(path)).digest('hex');
  } };
  hashFiles(snapshot);
  writePrivateJson(join(runDir, 'integration-manifest.json'), { sourceRevision: pin.revision, assetRevision: pin.assets.revision, files: frozenFiles }, true);
  const outerSources = {};
  for (const path of ['launch_dsh_robodojo.mjs', 'robodojo/launch-support.mjs', 'cluster/native-trial.mjs',
    'scene-bench/run-scene-experiment.mjs', 'dsh/native-window-recording.mjs']) {
    const target = join(runDir, 'outer-source', path);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(join(mainRepo, 'scripts', path), target);
    outerSources[path] = createHash('sha256').update(readFileSync(target)).digest('hex');
  }
  let state = { schema: 'clawspine.robodojo-dsh-launch.v1', runId, runDir, robotId, embodiment: 'dual_x5', sessionId,
    modelSelection: selection, modelSelectionSource: modelSource, task: cfg.task, seed: cfg.seed, layout: cfg.layout,
    taskSuccess: null, taskJudgeLocation: 'outer-orchestrator', nativeDshTested: false, sourceRevision: pin.revision, assetRevision: pin.assets.revision,
    startedAt: new Date().toISOString(), stage: 'preparing', workspace, actorTokenFile, adminTokenFile, backendPort: cfg.backendPort,
    outerSources, automaticTitleGeneration: !cfg.noAutoTitle };
  const save = patch => {
    if (patch.stage && patch.stage !== state.stage) console.log('[RoboDojo] ' + patch.stage);
    state = { ...state, ...patch }; writePrivateJson(join(runDir, 'run.json'), state);
  };
  save({});
  console.log('[RoboDojo] Private artifacts: ' + runDir);
  console.log('[RoboDojo] Official dual_x5; model ' + selection.provider + '/' + selection.model + ' (' + modelSource + ')');
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)));
  const dshHome = join(runDir, 'dsh-home'), profile = 'robodojo';
  const env = { ...environment, DSH_HOME: dshHome, DSH_PERMISSION_MODE: 'danger-full-access', PATH: join(mainRepo, 'scripts/dsh-bin') + ':' + environment.PATH };
  const sudo = process.env.CLAWSPINE_DOCKER_SUDO === '1';
  const abort = new AbortController();
  let dsh, policy, recorder, bodyOwned = false, backendReady = false, client, failure, trial;
  const running = child => child && child.exitCode === null && child.signalCode === null;
  const interrupted = () => abort.abort(new Error('Launcher interrupted'));
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, interrupted);
  const command = (program, args, logName, timeoutMs = 180000, childEnv = environment) => new Promise((done, fail) => {
    const child = spawn(program, args, { cwd: mainRepo, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    const log = createWriteStream(join(runDir, logName), { flags: 'a', mode: 0o600 });
    let text = '', expired = false;
    const append = data => { log.write(data); if (text.length < 4_000_000) text += data.toString(); };
    child.stdout.on('data', append); child.stderr.on('data', append);
    const stop = () => child.kill('SIGTERM');
    abort.signal.addEventListener('abort', stop, { once: true });
    const timer = setTimeout(() => { expired = true; stop(); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }, timeoutMs);
    child.once('error', error => { clearTimeout(timer); abort.signal.removeEventListener('abort', stop); log.end(); fail(error); });
    child.once('close', code => { clearTimeout(timer); abort.signal.removeEventListener('abort', stop); log.end(); code === 0 && !expired ? done(text) : fail(new Error(program + ' failed; see ' + logName)); });
  });
  const docker = (args, log = 'docker.log', timeout = 60000) => command(sudo ? 'sudo' : 'docker', [...(sudo ? ['-n', 'docker'] : []), ...args], log, timeout);
  const api = async (path, body, admin = false) => {
    const response = await fetch('http://127.0.0.1:' + cfg.backendPort + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + (admin ? adminToken : actorToken), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(90000), redirect: 'error' });
    const value = await response.json();
    if (!response.ok) throw new Error('RoboDojo backend ' + path + ': HTTP ' + response.status + ' ' + (value.error ?? ''));
    return value;
  };
  const until = async (check, ms, label) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { abort.signal.throwIfAborted(); if (await check()) return; await delay(500); }
    throw new Error(label + ' timed out');
  };
  const startLogged = (program, args, logName, childEnv) => {
    const log = createWriteStream(join(runDir, logName), { flags: 'a', mode: 0o600 });
    const child = spawn(program, args, { cwd: mainRepo, env: childEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(log); child.stderr.pipe(log);
    child.once('error', error => { failure = error; interrupted(); }); child.once('close', () => log.end()); return child;
  };
  try {
    for (const port of [cfg.port, cfg.backendPort, cfg.policyPort]) await requireFreePort(port);
    const inheritance = prepareProviderInheritance({ targetDshHome: dshHome, sourceDshHome: cfg.providerDshHome });
    save({ providerInheritance: inheritance.summary, dshHome });
    if (!cfg.skipBuild) await command('corepack', ['pnpm@11.7.0', 'build'], 'build.log', 240000, env);
    const nativePackages = snapshotNativePackages(mainRepo, join(runDir, 'packages'));
    writePrivateJson(join(runDir, 'native-packages.json'), nativePackages, true);
    await command('corepack', ['pnpm@11.7.0', 'exec', 'dsh', '--profile', profile, '--from-default-profile', 'web', '--dump-config'], 'bootstrap.log', 180000, env);
    await command('corepack', ['pnpm@11.7.0', 'exec', 'dsh', 'plugin', '--profile', profile, 'add', ...Object.values(nativePackages.paths)], 'plugins.log', 180000, env);
    const modules = join(dshHome, 'profiles', profile, 'node_modules');
    symlinkSync(modules, join(workspace, 'node_modules'), 'dir');
    symlinkSync(modules, join(snapshot, 'node_modules'), 'dir');
    writeFileSync(join(workspace, 'ROBOT_CONTEXT.md'), '# RoboDojo robot\n\n' + ROBOT_GUIDANCE + '\n\nTask results are evaluated externally. Use only the published sensor and robot interfaces. Do not inspect external benchmark sources, layout files, judge or authentication files.\n', { mode: 0o600 });
    const settingsPath = join(runDir, 'settings/native.json');
    writePrivateJson(settingsPath, { privilegedInfo: false, allowSimulationRestart: false, dashboard: { showDepth: false } }, true);
    const patch = join(runDir, 'dojo.patch.yml');
    writeFileSync(patch, dojoPatch({ workspace, pluginPath: join(snapshot, 'dsh-plugin.mjs'), tokenFile: actorTokenFile,
      backendPort: cfg.backendPort, robotId, sessionId, selection, settingsPath, noAutoTitle: cfg.noAutoTitle }), { mode: 0o600 });
    const patchArgs = ['--patch', patch];
    if (inheritance.patch) { const path = join(runDir, 'providers.patch.yml'); writeFileSync(path, inheritance.patch, { mode: 0o600 }); patchArgs.push('--patch', path); }
    const network = resolveWebNetwork({ port: cfg.port });
    const networkPath = join(runDir, 'network.patch.yml'); writeFileSync(networkPath, webNetworkPatch(network), { mode: 0o600 }); patchArgs.push('--patch', networkPath);
    if (selection.provider === 'codex') {
      const home = cfg.subscriptionDshHome ?? DEFAULT_SUBSCRIPTION_DSH_HOME;
      const subscription = inspectSubscriptionAuthHome({ dshHome: home });
      if (!cfg.prepareOnly && !subscription.credentialFileAvailable) throw new Error('Selected Codex subscription has no existing login; no fallback model is used');
      await command('corepack', ['pnpm@11.7.0', 'exec', 'dsh', 'plugin', '--profile', profile, 'add', SUBSCRIPTION_PROVIDER_PIN.packageSpec], 'subscription-install.log', 180000, env);
      save({ subscriptionCatalogPatch: applySubscriptionCatalogPatch(join(modules, SUBSCRIPTION_PROVIDER_PIN.packageName)) });
      if (!cfg.prepareOnly) save({ subscriptionStore: attachSubscriptionStore({ dshHome, sourceDshHome: home }) });
    }
    await command('corepack', ['pnpm@11.7.0', 'exec', 'dsh', '--profile', profile, ...patchArgs, '--dump-config'], 'profile.log', 180000, env);
    save({ stage: 'profile-ready' });
    if (cfg.prepareOnly) return state;
    save({ stage: 'verifying-source-and-assets' });
    await command('python3', [join(snapshot, 'robodojo.py'), 'doctor', '--cache', cfg.cache, '--output', join(runDir, 'preflight.json')], 'preflight.log', 300000);
    await command('python3', ['-c', 'import sys; from pathlib import Path; sys.path.insert(0,sys.argv[1]); from sim_backend import select_layout; p,i=select_layout(Path(sys.argv[2]),sys.argv[3],int(sys.argv[4]),int(sys.argv[5])); print(p.name,i)', snapshot, source, cfg.task, String(cfg.seed), String(cfg.layout)], 'layout-preflight.log');
    for (const [folder, expected] of [['IsaacLab', pin.isaaclab], ['curobo', pin.curobo]]) {
      const root = join(source, 'third_party', folder), manifest = JSON.parse(readFileSync(join(root, '.clawspine-source.json'), 'utf8'));
      if (manifest.revision !== expected.revision) throw new Error('Pinned runtime source revision mismatch: ' + folder);
      for (const row of manifest.files) if (row.path.startsWith('/') || row.path.split('/').includes('..')
        || createHash('sha256').update(readFileSync(join(root, row.path))).digest('hex') !== row.sha256) throw new Error('Changed runtime source: ' + folder);
    }
    const imageId = (await docker(['image', 'inspect', '--format', '{{.Id}}', cfg.image])).trim();
    save({ imageId, stage: 'waiting-for-gpu' });
    await until(async () => Number((await command('nvidia-smi', ['-i', cfg.gpu, '--query-gpu=memory.free', '--format=csv,noheader,nounits'], 'gpu.log', 10000)).trim()) >= (cfg.jointOnly ? 6000 : 10000), Math.max(1000, cfg.gpuWaitSeconds * 1000), 'GPU capacity; foreign workloads untouched');
    policy = startLogged(cfg.policyPython, [join(snapshot, 'lifecycle_server.py'), '--cache', cfg.cache, '--port', String(cfg.policyPort)], 'lifecycle.log', environment);
    await until(async () => { if (!running(policy)) throw new Error('Lifecycle server exited'); return existsSync(join(runDir, 'lifecycle.log')) && /"url"/.test(readFileSync(join(runDir, 'lifecycle.log'), 'utf8')); }, 30000, 'Official lifecycle connection');
    const args = ['run', '--detach', '--name', runId, '--label', 'clawspine.dojo.run=' + runId, '--device', 'nvidia.com/gpu=' + cfg.gpu,
      '--network', 'host', '--shm-size', '4g', '-e', 'ACCEPT_EULA=Y', '-e', 'OMNI_KIT_ACCEPT_EULA=YES', '-e', 'PYTHONUNBUFFERED=1',
      '-e', 'PYTHONDONTWRITEBYTECODE=1', '-e', 'CUDA_VISIBLE_DEVICES=0', '-v', source + ':/robodojo:ro', '-v', snapshot + ':/integration:ro',
      '-v', join(runDir, 'physical') + ':/output', '-v', join(runDir, 'actor-auth') + ':/actor-auth:ro', '-v', join(runDir, 'admin-auth') + ':/admin-auth:ro',
      imageId, '/integration/sim_backend.py', '--headless', '--enable_cameras', '--device', 'cpu', '--task', cfg.task, '--seed', String(cfg.seed),
      '--layout', String(cfg.layout), '--port', String(cfg.backendPort), '--policy-port', String(cfg.policyPort), '--token-file', '/actor-auth/token',
      '--admin-token-file', '/admin-auth/token', '--max-wall-seconds', String(cfg.evaluate ? cfg.wallSeconds + 300 : 86400),
      ...(cfg.jointOnly ? ['--joint-only'] : []), ...(cfg.recordVideo ? ['--record-video'] : []),
      '--kit_args', '--/renderer/multiGpu/enabled=false --/renderer/activeGpu=0'];
    bodyOwned = true;
    await docker(args, 'body-launch.log'); save({ stage: 'simulator-starting', container: runId, command: args });
    await until(async () => {
      if ((await docker(['inspect', '--format', '{{.State.Running}}', runId])).trim() !== 'true') throw new Error('Simulator exited before readiness');
      try { const health = await api('/health'); if (health.error) throw new Error(health.error); if (health.ready) { save({ backendHealth: health }); return true; } } catch { return false; }
      return false;
    }, 900000, 'Official task, robot, cameras and controller');
    backendReady = true;
    const initial = await api('/observation');
    writePrivateJson(join(runDir, 'initial-observation.json'), initial, true);
    // Interactive users can ask to perform the current task without finding
    // its instruction in the upstream source or any private evaluator file.
    writeFileSync(join(workspace, 'TASK.md'), `# Current RoboDojo task\n\nConfiguration: ${cfg.task}; seed ${cfg.seed}; layout ${cfg.layout}.\nEmbodiment: official dual_x5.\n\n${initial.instruction}\n`, { mode: 0o600 });
    if (!cfg.evaluate && !hooks.onReady) {
      const contextPath = join(workspace, 'ROBOT_CONTEXT.md');
      writeFileSync(contextPath, readFileSync(contextPath, 'utf8') + '\nThe public goal for the loaded episode is in TASK.md. When the user asks to perform the current task, read that file. Task selection does not itself authorize starting a model turn.\n', { mode: 0o600 });
    }
    // Outer deployment coordination only: e.g. quiesce another idle host that
    // shares a subscription store before this provider process starts.
    if (hooks.beforeDshStart) await hooks.beforeDshStart({ state: { ...state }, signal: abort.signal });
    dsh = startLogged('corepack', ['pnpm@11.7.0', 'exec', 'dsh', '--profile', profile, ...patchArgs, '--port', String(cfg.port), '--no-open'], 'dsh.log', { ...env, ...inheritance.environment });
    save({ stage: 'dsh-starting' });
    await until(async () => {
      if (!running(dsh)) throw new Error('Native DSH exited');
      const logPath = join(runDir, 'dsh.log');
      if (!existsSync(logPath)) return false;
      const url = dshWebUrlFromOutput(readFileSync(logPath, 'utf8')); if (!url) return false;
      try { const c = await connectDshWeb(url); await c.response.body?.cancel(); save({ webUrl: url }); return true; } catch { return false; }
    }, 120000, 'Native DSH');
    const native = await createNativeRobotSession({ launchUrl: state.webUrl, workspace, sessionId, selection });
    writePrivateJson(join(runDir, 'native-session.json'), native, true);
    client = await connectArenaDsh(state.webUrl);
    await until(async () => { const t = await client.telemetry(robotId); if (t.telemetryAvailable && t.snapshot?.synchronized) { writePrivateJson(join(runDir, 'readiness.json'), t); return true; } return false; }, 60000, 'Native robot telemetry');
    save({ stage: 'interactive', readyAt: new Date().toISOString(), nativeDshConnected: true, browserEntries: browserEntries(network, state.webUrl) });
    if (cfg.recordUi) {
      recorder = await startNativeDshWindow({ launchUrl: state.webUrl, allowedOrigins: [new URL(state.webUrl).origin],
        sessionId, robotId, output: join(runDir, 'browser') });
      // Fresh recorder profiles can show the native informational beta notice
      // and optional key setup even though this deployment already inherits
      // credentials. Use the visible controls; never write a key into the UI.
      for (let attempt = 0; attempt < 20; attempt++) {
        const view = await recorder.inspect();
        if (view.bodyText.includes('内测声明')) {
          if (!(await recorder.clickVisibleButton('继续')).clicked) throw new Error('Native beta notice could not be dismissed');
        } else if (view.bodyText.includes('添加一个 API Key 开始使用')) {
          if (!(await recorder.clickVisibleButton('稍后配置')).clicked) throw new Error('Native optional setup could not be skipped');
        } else if (view.editors.some(editor => !editor.disabled)) break;
        await delay(300);
      }
      await until(async () => { const view = await recorder.inspect(); return view.dashboards.some(d => d.visible) && view.cameras.some(c => c.visible && c.complete && c.naturalWidth > 0); }, 60000, 'Visible native DSH with actual camera');
      writePrivateJson(join(runDir, 'ui-before.json'), await recorder.inspect(), true);
      await recorder.screenshot('before-task.png');
      await recorder.startRecording({ taskId: cfg.task, durationS: cfg.evaluate ? Math.min(2100, cfg.wallSeconds + 120) : 2100, fps: 15 });
      save({ uiRecordingStarted: true });
      const cameraViews = [];
      for (const camera of ['cam_head', 'cam_left_wrist', 'cam_right_wrist', 'cam_head']) {
        const selected = await recorder.selectVisibleOption('RGB camera', camera);
        if (!selected.selected) throw new Error('Native RGB camera selector unavailable');
        await until(async () => (await recorder.inspect()).cameras.some(c => c.visible && c.cameraId === camera && c.complete && c.naturalWidth > 0), 10000, 'Decoded selected camera ' + camera);
        await delay(750);
        cameraViews.push({ camera, screenshot: await recorder.screenshot(camera + '.png'), decoded: true });
      }
      writePrivateJson(join(runDir, 'ui-camera-checks.json'), cameraViews, true);
    }
    printBrowserEntries(state.browserEntries);
    save({ browserOpen: await openDashboard(state.browserEntries, { mode: cfg.browserOpen }) });
    if (hooks.onReady) {
      const outcome = await hooks.onReady({ state, api, client, recorder, signal: abort.signal });
      if (outcome?.trial) {
        trial = outcome.trial;
        save({ stage: 'outer-check-complete', taskSuccess: trial.taskSuccess, nativeDshTested: trial.nativeEvidence.modelConfirmed,
          nativeEvidence: trial.nativeEvidence, evaluation: trial.evaluation, experimentScope: trial.scope });
      }
    }
    if (cfg.evaluate) {
      save({ stage: 'evaluating' });
      trial = await evaluateDojo({ client, sessionId, selection, instruction: initial.instruction, taskContext: cfg.taskContext,
        wallSeconds: cfg.wallSeconds, api, runDir, signal: abort.signal });
      save({ stage: 'evaluation-complete', taskSuccess: trial.taskSuccess, nativeDshTested: trial.nativeEvidence.modelConfirmed,
        nativeEvidence: trial.nativeEvidence, evaluation: trial.evaluation });
    } else if (!hooks.onReady) {
      while (!abort.signal.aborted) { if (!running(dsh) || (await docker(['inspect', '--format', '{{.State.Running}}', runId])).trim() !== 'true') throw new Error('An owned service exited'); await delay(1000); }
    }
    if (recorder) { await recorder.screenshot('after-task.png'); writePrivateJson(join(runDir, 'ui-after.json'), await recorder.inspect(), true); save({ recording: await recorder.stopRecording() }); }
  } catch (error) { failure = error; save({ error: redactDshWebTokens(error.message) }); }
  finally {
    const cleanup = {};
    if (trial) cleanup.stop = trial.stopReceipt;
    if (backendReady && !trial) {
      try { cleanup.stop = await api('/stop', { reason: 'Launcher cleanup' }); } catch (error) { cleanup.stopError = error.message; }
      if (!trial) try { save({ evaluation: await api('/finish', { reason: failure ? 'infrastructure-error' : 'interactive-closed' }, true) }); } catch (error) { cleanup.evaluationError = error.message; }
    }
    if (client) { try { if (!trial) await client.cancel(sessionId); } catch {} client.close(); }
    if (recorder) try { save({ window: await recorder.close() }); } catch (error) { cleanup.recordingError = error.message; }
    for (const [name, child] of [['dsh', dsh], ['lifecycle', policy]]) {
      if (running(child)) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} for (let i = 0; i < 100 && running(child); i++) await delay(100); }
      if (running(child)) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} await delay(500); cleanup[name + 'Forced'] = true; }
      cleanup[name + 'Stopped'] = !running(child);
    }
    if (bodyOwned) try {
      const names = (await docker(['ps', '-aq', '--filter', 'name=^/' + runId + '$'])).trim();
      if (names) {
        if ((await docker(['inspect', '--format', '{{index .Config.Labels "clawspine.dojo.run"}}', runId])).trim() !== runId) throw new Error('Container owner mismatch');
        await docker(['logs', runId], 'simulator.log');
        await docker(['stop', '--time', '20', runId], 'cleanup.log', 45000);
        await docker(['rm', runId], 'cleanup.log');
      }
      cleanup.containerRemoved = !(await docker(['ps', '-aq', '--filter', 'name=^/' + runId + '$'])).trim();
    } catch (error) { cleanup.containerError = error.message; cleanup.containerRemoved = false; }
    const finalPath = join(runDir, 'physical/result.json');
    if (existsSync(finalPath)) {
      const evaluation = JSON.parse(readFileSync(finalPath, 'utf8'));
      save({ evaluation, ...(failure && evaluation.error ? { backendError: evaluation.error } : {}) });
      if (cfg.recordVideo && evaluation.video?.captured) {
        if (evaluation.video.frames < 2) save({ cameraRecording: { requested: true, encoded: false,
          reason: 'No executed control samples; initial PNG and native DSH window recording are retained.' } });
        else try {
          const script = 'import sys,json; from pathlib import Path; sys.path.insert(0,sys.argv[1]); from smoke_recording import encode_recording,recording_tools; out=Path(sys.argv[2]); r=json.loads((out/"result.json").read_text()); v=encode_recording(out,r["video"],r["controlCalls"],recording_tools()); (out/"camera-video.json").write_text(json.dumps(v,indent=2)+"\\n")';
          await command('python3', ['-c', script, snapshot, join(runDir, 'physical')], 'video-finalize.log');
          save({ cameraRecording: JSON.parse(readFileSync(join(runDir, 'physical/camera-video.json'), 'utf8')) });
        } catch (error) { cleanup.videoError = error.message; failure ??= error; }
      }
    }
    const changed = Object.entries(frozenFiles).filter(([path, expected]) => createHash('sha256').update(readFileSync(join(snapshot, path))).digest('hex') !== expected).map(([path]) => path);
    if (existsSync(join(runDir, 'native-packages.json'))) for (const file of JSON.parse(readFileSync(join(runDir, 'native-packages.json'), 'utf8')).files)
      if (createHash('sha256').update(readFileSync(join(runDir, 'packages', file.path))).digest('hex') !== file.sha256) changed.push('packages/' + file.path);
    save({ stage: cfg.prepareOnly && !failure ? 'prepared' : 'stopped', stoppedAt: new Date().toISOString(), cleanup,
      frozenIntegrationUnchanged: changed.length === 0, changedFiles: changed, launchFailed: Boolean(failure) });
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, interrupted);
  }
  if (failure) throw failure;
  return state;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log(usage);
  else launchDojo(parseDojoOptions(process.argv.slice(2))).catch(error => { console.error('[RoboDojo] ' + redactDshWebTokens(error.message)); process.exitCode = 1; });
}
