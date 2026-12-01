#!/usr/bin/env node
/** Unified G1 skills; scenes are data and task judges stay in the outer runner. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, constants, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUBSCRIPTION_PROVIDER_PIN, DEFAULT_SUBSCRIPTION_DSH_HOME, attachSubscriptionStore, inspectSubscriptionAuthHome, makeSubscriptionOverlay } from './ai/subscription-provider.mjs';
import { connectDshWeb, dshWebUrlFromOutput, redactDshWebTokens } from './dsh/web-auth.mjs';
import { connectArenaDsh } from './arena/dsh-client.mjs';
import { createBackendToken, images, requireFreePort, requirePrivateDirectory, verifyModel, writePrivateJson, recordCodeInputs } from './arena/launch-support.mjs';
import { nativeRsiPatch, prepareNativeWorkspace, nativeRobotReady } from './rsi/profile.mjs';
import { resolveWebNetwork, webAuthority, webNetworkPatch, browserEntries, printBrowserEntries } from './dsh/web-network.mjs';
import { openDashboard } from './dsh/open-dashboard.mjs';
import { simulationResetObservation, SimulationBodyTracker, serveSimulationLifecycle } from './rsi/simulation-lifecycle.mjs';
import { createNativeRobotSession } from './rsi/native-session.mjs';
import { prepareNativeSettingsFile } from './rsi/settings-file.mjs';
import { prepareProviderInheritance } from './dsh/provider-inheritance.mjs';
import { applySubscriptionCatalogPatch } from './ai/subscription-catalog-patch.mjs';
import { nativeModelSelection, nativeModelRows } from './rsi/model-selection.mjs';
import { OwnedProcessRuntime } from './rsi/process-runtime.mjs';
import { seedAssetCache } from './rsi/asset-cache.mjs';
import { validateEndpoint } from '../basic-skills/plugin.mjs';

const mainRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playground = resolve(mainRepo, 'playground');
const protocol = 'clawspine.unified-sim.v1';
// Direct invocation keeps pnpm from reinstalling a relocated, frozen dependency
// tree. The CLI owns each run's separate DSH_HOME and plugin installations.
export function installedDshCommand(args, repository = mainRepo) {
  const packageRoot = join(repository, 'node_modules/@deepseek-ai/dsh');
  const installed = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'));
  if (installed.version !== '0.2.2-rc.5') throw new Error('Pinned native DSH version mismatch');
  const cli = realpathSync(join(packageRoot, 'lib/bin.js'));
  if (!lstatSync(cli).isFile()) throw new Error('Pinned native DSH CLI missing');
  return { executable: process.execPath, args: [cli, ...args] };
}
export const unifiedBodyFiles = Object.freeze([
  'docker/serve_unified_scene.py',
  'docker/g1_control_primitives.py',
  'docker/scene_configuration.py',
  'docker/robot_observations.py',
  'vla_isaac/__init__.py',
  'vla_isaac/unified_transport.py',
  'vla_isaac/whole_body.py',
  'vla_isaac/reflex_registry.py',
  'vla_isaac/simulation_settings.py',
  'vla_isaac/depth_geometry.py',
  'vla_isaac/stereo_camera.py',
  'vla_isaac/sonic_controller.py',
  'docker/sonic_action.py',
]);

export function snapshotUnifiedBody(source, destination) {
  // Explicit runtime allowlist: old scene-specific probes/auditors are not a
  // dependency and must not become visible inside the tested body container.
  for (const relative of unifiedBodyFiles) {
    const target = join(destination, relative);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(join(source, relative), target, constants.COPYFILE_EXCL);
  }
}
const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_sim.mjs
  (--scene-usd FILE | --scene-config FILE) --scene-id ID --spawn X,Y,FLOOR_Z,YAW_RADIANS
  --observer-eye X,Y,Z --observer-target X,Y,Z
  [--run-dir NEW_PRIVATE_DIR] [--skip-build] [--prepare-only]
  [--port 8889] [--backend-port 28561] [--policy-port 28557]
  [--seed 42] [--gpu-wait-seconds 900]
  [--control-mode vla|whole_body]
  [--subscription-dsh-home PRIVATE_LOGIN_HOME]
  [--whole-body-config CONTROLLER_JSON]
  [--agent-mode legacy|native] [--robot-workspace DIRECTORY]
  [--resume-dsh-home PREVIOUS_DSH_HOME --resume-session-id UUID]
  [--web-access local|lan] [--trusted-host HOST[:PORT]]
  [--open | --no-open]
  [--settings-file DEDICATED_DIRECTORY/native.json]
  [--provider-dsh-home DSH_HOME] [--no-inherit-providers]
  [--model-provider PROVIDER --model MODEL] [--model-base-url URL]
  [--native-extra-patch FILE] [--instructions-file FILE]
  [--dsh-credential-env ENV_NAME] (repeatable; names only, DSH child only)
  [--gpu DEVICE_OR_UUID] [--render-gpu INDEX]
  [--runtime-backend docker|process] [--isaac-python EXECUTABLE]
  [--camera-config RIG_JSON]
  [--navigation-config CONTROLLER_JSON]
  [--controller homie_v2|sonic] [--sonic-model-dir DEPLOY_DIRECTORY]
  [--pi05-endpoint http://127.0.0.1:PORT]

Same G1/Navigation/Manipulation interfaces for any supplied local USD scene.
The scene package is mounted read-only; no task list, target whitelist, evaluator
or success predicates enter the body or DSH profile. Private admin telemetry is
for the outer evaluator only. This launcher does not submit tasks or claim success.
CPU PhysX, GPU RTX rendering, real unchanged GR00T checkpoint (generalization not
guaranteed). Existing owner-only DeepSeek credential is injected only into DSH.
whole_body is opt-in: bounded upper-joint position + base-velocity segments,
selected Homie or SONIC balance, no mandatory VLA server or policy inference.
--pi05-endpoint adds an optional base-policy tool; the model decides whether to use it.
It uses codex/gpt-6-astra through the pinned V1ki subscription plugin. Complete
its OAuth login first, then stop the login host before launching this instance.
Only that plugin's private state is shared; DSH sessions remain per-run isolated.
Optional whole-body experiment limits belong to the low-reflex controller JSON,
not the harness: maxJointSpeedRadps, maxTranslationMps, maxYawRateRadps,
maxDurationMs. Null disables a corresponding optional experiment limit.
Ctrl-C cancels through native DSH, checks measured drain, then removes owned
containers/processes. Never stops a foreign GPU workload. No scene edit API.
The authenticated Dashboard opens automatically in a local graphical desktop;
SSH/headless defaults to printed links. --open forces opening, --no-open disables.
Native settings persist across launches; edit Settings → Plugin Settings → ClawSpine.
Sensor archives are off by default; tool-call images and low-frequency snapshots remain.
Provider settings and keys inherit from the invoking DSH_HOME (default ~/.dsh).
Only provider settings are seeded; native credentials are shared, sessions/Web auth are not.
--provider-dsh-home selects another source; --no-inherit-providers disables home inheritance.
`;

export function parseSimOptions(argv) {
  const cfg = { port: 8889, backendPort: 28561, policyPort: 28557, seed: 42, gpuWaitSeconds: 900, skipBuild: false, prepareOnly: false, controlMode: 'vla', agentMode: 'legacy', webAccess: 'local', trustedHosts: [], browserOpen: 'auto', gpu: '0', runtimeBackend: 'docker', isaacPython: '/isaac-sim/python.sh', controller: 'homie_v2' };
  const values = { '--scene-usd': 'sceneUsd', '--scene-config': 'sceneConfig', '--scene-id': 'sceneId', '--spawn': 'spawn', '--observer-eye': 'observerEye', '--observer-target': 'observerTarget', '--run-dir': 'runDir', '--port': 'port', '--backend-port': 'backendPort', '--policy-port': 'policyPort', '--seed': 'seed', '--gpu-wait-seconds': 'gpuWaitSeconds', '--control-mode': 'controlMode', '--subscription-dsh-home': 'subscriptionDshHome', '--whole-body-config': 'wholeBodyConfig', '--agent-mode': 'agentMode', '--robot-workspace': 'robotWorkspace', '--resume-dsh-home': 'resumeDshHome', '--resume-session-id': 'resumeSessionId', '--web-access': 'webAccess' };
  Object.assign(values, { '--model-provider': 'modelProvider', '--model': 'model', '--model-base-url': 'modelBaseURL', '--reasoning-effort': 'reasoningEffort', '--gpu': 'gpu', '--render-gpu': 'renderGpu', '--runtime-backend': 'runtimeBackend', '--isaac-python': 'isaacPython', '--camera-config': 'cameraConfig' });
  Object.assign(values, { '--controller': 'controller', '--sonic-model-dir': 'sonicModelDir', '--pi05-endpoint': 'pi05Endpoint' });
  Object.assign(values, { '--navigation-config': 'navigationConfig' });
  Object.assign(values, { '--native-extra-patch': 'nativeExtraPatch', '--instructions-file': 'instructionsFile' });
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (option === '--dsh-credential-env') {
      const value = argv[++i];
      if (!/^[A-Z_][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*$/.test(value ?? '')) throw new Error('--dsh-credential-env requires a credential environment variable name, never a value');
      (cfg.dshCredentialEnv ??= []).push(value); continue;
    }
    if (option === '--trusted-host') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--trusted-host needs a host authority');
      cfg.trustedHosts.push(value); continue;
    }
    if (seen.has(option)) throw new Error('Duplicate launcher option');
    seen.add(option);
    if (option === '--skip-build') { cfg.skipBuild = true; continue; }
    if (option === '--prepare-only') { cfg.prepareOnly = true; continue; }
    if (option === '--no-inherit-providers') { cfg.inheritProviders = false; continue; }
    if (option === '--provider-dsh-home') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--provider-dsh-home needs a DSH home path');
      cfg.providerDshHome = value; continue;
    }
    if (option === '--settings-file') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--settings-file needs a JSON path');
      cfg.settingsFile = resolve(value); continue;
    }
    if (option === '--open' || option === '--no-open') {
      if (cfg.browserOpen !== 'auto') throw new Error('--open and --no-open are mutually exclusive');
      cfg.browserOpen = option === '--open' ? 'always' : 'never'; continue;
    }
    const key = values[option], value = argv[++i];
    if (!key || !value || value.startsWith('--')) throw new Error('Invalid option; use --help. Credentials/evaluator files are not launcher arguments.');
    cfg[key] = ['port', 'backendPort', 'policyPort', 'seed', 'gpuWaitSeconds'].includes(key) ? Number(value) : value;
  }
  if (Boolean(cfg.sceneUsd) === Boolean(cfg.sceneConfig) || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/.test(cfg.sceneId ?? '')) throw new Error('Exactly one local scene USD or configuration and a bounded scene ID required');
  if (!['legacy', 'native'].includes(cfg.agentMode) || cfg.agentMode === 'native' && cfg.controlMode !== 'whole_body') throw new Error('Native agent mode currently uses the whole_body controller');
  if (!['vla', 'whole_body'].includes(cfg.controlMode)) throw new Error('Control mode must be vla or whole_body');
  if (!['homie_v2', 'sonic'].includes(cfg.controller)) throw new Error('Unknown whole-body controller');
  if (cfg.controller === 'sonic' && (!cfg.sonicModelDir || cfg.controlMode !== 'whole_body')) throw new Error('SONIC requires whole_body and --sonic-model-dir');
  if (cfg.sonicModelDir && cfg.controller !== 'sonic') throw new Error('--sonic-model-dir requires --controller sonic');
  if (cfg.pi05Endpoint) {
    if (cfg.agentMode !== 'native') throw new Error('Optional policy skills require native agent mode');
    cfg.pi05Endpoint = validateEndpoint(cfg.pi05Endpoint);
  }
  if (!/^(?:\d+|GPU-[a-zA-Z0-9-]+)$/.test(cfg.gpu)) throw new Error('Select one GPU index or UUID');
  if (!['docker', 'process'].includes(cfg.runtimeBackend)) throw new Error('Unknown simulation runtime backend');
  if (cfg.runtimeBackend === 'process' && cfg.controlMode !== 'whole_body') throw new Error('Process runtime currently implements the native no-VLA deployment');
  if (cfg.runtimeBackend === 'process' && cfg.renderGpu === undefined) throw new Error('Process runtime needs explicit --render-gpu; CUDA visibility alone does not isolate Vulkan');
  if (cfg.renderGpu !== undefined && !/^\d+$/.test(cfg.renderGpu)) throw new Error('Render GPU must be a Vulkan device index');
  if (cfg.modelBaseURL) { const url = new URL(cfg.modelBaseURL); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Use a credential-free model endpoint'); }
  if (cfg.modelProvider || cfg.model) { if (cfg.agentMode !== 'native') throw new Error('Native model selection requires native agent mode'); nativeModelSelection(cfg); }
  if (cfg.subscriptionDshHome && cfg.controlMode !== 'whole_body') throw new Error('Subscription home is only used by the opt-in whole_body deployment');
  if (cfg.wholeBodyConfig && cfg.controlMode !== 'whole_body') throw new Error('Whole-body configuration requires that controller mode');
  if (cfg.settingsFile && cfg.agentMode !== 'native') throw new Error('--settings-file requires native agent mode');
  if ((cfg.nativeExtraPatch || cfg.instructionsFile || cfg.dshCredentialEnv) && cfg.agentMode !== 'native') throw new Error('Native patch, instructions and explicit credential environment require native agent mode');
  if (cfg.nativeExtraPatch) cfg.nativeExtraPatch = resolve(cfg.nativeExtraPatch);
  if (cfg.instructionsFile) cfg.instructionsFile = resolve(cfg.instructionsFile);
  if (cfg.dshCredentialEnv) cfg.dshCredentialEnv = [...new Set(cfg.dshCredentialEnv)];
  if (Boolean(cfg.resumeDshHome) !== Boolean(cfg.resumeSessionId)) throw new Error('--resume-dsh-home and --resume-session-id must be supplied together');
  if (cfg.resumeDshHome && (cfg.agentMode !== 'native' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(cfg.resumeSessionId))) throw new Error('Native session resume requires a UUID session ID');
  const vector = (value, size) => {
    const numbers = typeof value === 'string' ? value.split(',').map(Number) : [];
    if (numbers.length !== size || numbers.some(n => !Number.isFinite(n) || Math.abs(n) > 100)) throw new Error('Explicit finite scene/spawn coordinates required');
    return numbers;
  };
  if (Math.abs(vector(cfg.spawn, 4)[3]) > Math.PI) throw new Error('Spawn yaw must be radians in [-pi, pi]');
  const eye = vector(cfg.observerEye, 3), target = vector(cfg.observerTarget, 3);
  if (Math.hypot(...eye.map((n, i) => n - target[i])) < 0.05) throw new Error('Camera eye and target must differ');
  for (const key of ['port', 'backendPort', 'policyPort']) if (!Number.isInteger(cfg[key]) || cfg[key] < 1024 || cfg[key] > 65535) throw new Error('Invalid loopback port');
  if (new Set([cfg.port, cfg.backendPort, cfg.policyPort]).size !== 3) throw new Error('Ports must differ');
  if (!Number.isInteger(cfg.seed) || cfg.seed < 0 || cfg.seed > 2147483647) throw new Error('Invalid seed');
  if (!Number.isInteger(cfg.gpuWaitSeconds) || cfg.gpuWaitSeconds < 0 || cfg.gpuWaitSeconds > 900) throw new Error('GPU wait must be 0..900 seconds');
  if (!['local', 'lan'].includes(cfg.webAccess)) throw new Error('--web-access must be local or lan');
  if (cfg.webAccess === 'local' && cfg.trustedHosts.length) throw new Error('--trusted-host requires --web-access lan');
  cfg.trustedHosts = [...new Set(cfg.trustedHosts.map(host => webAuthority(host, cfg.port)))];
  if (cfg.sceneUsd) cfg.sceneUsd = resolve(cfg.sceneUsd);
  if (cfg.sceneConfig) cfg.sceneConfig = resolve(cfg.sceneConfig);
  if (cfg.robotWorkspace) cfg.robotWorkspace = resolve(cfg.robotWorkspace);
  if (cfg.resumeDshHome) cfg.resumeDshHome = resolve(cfg.resumeDshHome);
  if (cfg.runDir) cfg.runDir = resolve(cfg.runDir);
  if (cfg.subscriptionDshHome) cfg.subscriptionDshHome = resolve(cfg.subscriptionDshHome);
  if (cfg.wholeBodyConfig) cfg.wholeBodyConfig = resolve(cfg.wholeBodyConfig);
  if (cfg.navigationConfig) cfg.navigationConfig = resolve(cfg.navigationConfig);
  if (cfg.sonicModelDir) cfg.sonicModelDir = resolve(cfg.sonicModelDir);
  return cfg;
}

/** Secret-bearing result. Pass to final DSH spawn only, never body/build/logs. */
export function nativeCredentialEnvironment(names, environment = process.env) {
  if (names === undefined) return undefined;
  return Object.fromEntries([...new Set(names)].map(name => {
    if (!/^[A-Z_][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)[A-Z0-9_]*$/.test(name)) throw new Error('Invalid DSH credential environment name');
    const value = environment[name];
    if (typeof value !== 'string' || !value.trim()) throw new Error('Missing DSH credential environment: ' + name);
    return [name, value];
  }));
}

export function snapshotNativeInput(source, destination) {
  const stat = lstatSync(source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1024 * 1024) throw new Error('Native patch/instructions must be a bounded regular file');
  const content = readFileSync(source);
  writeFileSync(destination, content, { flag: 'wx', mode: 0o600 });
  return { source: resolve(source), path: destination, bytes: content.length, sha256: createHash('sha256').update(content).digest('hex') };
}

/** Bring one closed native session forward into a new, isolated DSH home.
 * The history is copied before DSH starts, so session/create adopts it under
 * its original UUID rather than replacing it with a blank conversation. */
export function restoreNativeSessionLog({ sourceDshHome, targetDshHome, sessionId }) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId)) throw new Error('Invalid native session ID');
  const sourceRoot = requirePrivateDirectory(sourceDshHome);
  const sourceSessions = join(sourceRoot, 'sessions');
  if (!existsSync(sourceSessions)) throw new Error('Previous DSH home has no session store');
  const matches = readdirSync(sourceSessions, { withFileTypes: true }).flatMap(entry => {
    if (!entry.isDirectory() || entry.isSymbolicLink()) return [];
    const log = join(sourceSessions, entry.name, sessionId, 'session.v3.jsonl.zstd');
    return existsSync(log) && lstatSync(log).isFile() && !lstatSync(log).isSymbolicLink() ? [{ workspaceKey: entry.name, log }] : [];
  });
  if (matches.length !== 1) throw new Error(matches.length ? 'Previous session identity is ambiguous' : 'Previous session log was not found');
  const target = join(requirePrivateDirectory(targetDshHome), 'sessions', matches[0].workspaceKey, sessionId, 'session.v3.jsonl.zstd');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  copyFileSync(matches[0].log, target, constants.COPYFILE_EXCL);
  const attachments = restoreNativeAttachmentObjects({ sourceDshHome: sourceRoot, targetDshHome });
  return { sessionId, workspaceKey: matches[0].workspaceKey, sourceLogSha256: createHash('sha256').update(readFileSync(matches[0].log)).digest('hex'), attachments };
}

/** Copy the immutable content-addressed attachment store required by restored
 * history. DSH may reconstruct a different provider context after a model
 * switch, so preserving the JSONL without these objects is incomplete. */
export function restoreNativeAttachmentObjects({ sourceDshHome, targetDshHome }) {
  const source = join(requirePrivateDirectory(sourceDshHome), 'attachments', 'v1', 'objects');
  const target = join(requirePrivateDirectory(targetDshHome), 'attachments', 'v1', 'objects');
  if (!existsSync(source)) return { objectCount: 0, bytes: 0 };
  let objectCount = 0, bytes = 0;
  for (const prefix of readdirSync(source, { withFileTypes: true })) {
    if (!prefix.isDirectory() || prefix.isSymbolicLink() || !/^[0-9a-f]{2}$/.test(prefix.name)) throw new Error('Invalid attachment object directory');
    const sourceBucket = join(source, prefix.name), targetBucket = join(target, prefix.name);
    for (const entry of readdirSync(sourceBucket, { withFileTypes: true })) {
      if (!entry.isFile() || entry.isSymbolicLink() || !new RegExp('^' + prefix.name + '[0-9a-f]{62}$').test(entry.name)) throw new Error('Invalid attachment object entry');
      const sourceObject = join(sourceBucket, entry.name), data = readFileSync(sourceObject);
      if (createHash('sha256').update(data).digest('hex') !== entry.name) throw new Error('Attachment object digest mismatch');
      mkdirSync(targetBucket, { recursive: true, mode: 0o700 });
      const targetObject = join(targetBucket, entry.name);
      if (existsSync(targetObject)) {
        if (createHash('sha256').update(readFileSync(targetObject)).digest('hex') !== entry.name) throw new Error('Existing attachment object digest mismatch');
      } else copyFileSync(sourceObject, targetObject, constants.COPYFILE_EXCL);
      objectCount += 1; bytes += data.byteLength;
    }
  }
  return { objectCount, bytes };
}

export function makeUnifiedPatch({ runDir, actorTokenFile, backendPort, robotId = 'g1-sim', modelProfile, controlMode = 'vla' }) {
  const scalar = JSON.stringify;
  if (!['vla', 'whole_body'].includes(controlMode)) throw new Error('Invalid control mode');
  const direct = controlMode === 'whole_body';
  return [
    '# Shared skill interface. No task predicates or scene-specific goal catalog.',
    '- id: clawspine-dsh-adapter', '  disabled: true',
    '- id: clawspine-mission-store-json', '  config:', `    path: ${scalar(join(runDir, 'state', 'missions.json'))}`, '    completedRetention: 1000',
    '- id: clawspine-dsh-domain-tools', '  disabled: false', '  config:', `    enableManipulation: ${!direct}`, `    enableWholeBody: ${direct}`, '    unifiedSkills: true', '    proxyTimeoutMs: 600000',
    '- id: clawspine-mission-agent', '  config:', `    enableManipulation: ${!direct}`, `    enableWholeBody: ${direct}`, '    manipulationOnly: false', '    unifiedSkills: true',
    '- id: clawspine-hr-navigation', '  config:', '    unifiedSkills: true',
    '- id: clawspine-mission-operator', '  disabled: false', '  config:', '    maxMissionDurationMs: 900000',
    '- insert:', `    - id: clawspine-hr-${direct ? 'whole-body' : 'manipulation'}`, `      name: '@clawspine/hr-${direct ? 'whole-body' : 'manipulation'}'`, '      config:', '        unifiedSkills: true',
    '    - id: clawspine-platform-g1-unified-sim', "      name: '@clawspine/platform-g1-arena-dsh/unified'", '      config:',
    `        robotId: ${scalar(robotId)}`, `        baseURL: ${scalar('http://127.0.0.1:' + backendPort)}`,
    `        tokenFile: ${scalar(actorTokenFile)}`, `        claimsDir: ${scalar(join(runDir, 'state', 'claims'))}`,
    `        enableWholeBody: ${direct}`,
    '        episodeTimeoutMs: 120000', '        safetyReviewTimeoutMs: 30000', modelProfile, '',
  ].join('\n');
}

export function unifiedSkillsReady(telemetry, directory, robotId, controlMode = 'vla') {
  const snapshot = telemetry?.snapshot;
  return telemetry?.telemetryAvailable === true && snapshot?.robotId === robotId
    && snapshot.synchronized === true && snapshot.safety?.state === 'ACTIVE'
    && ['mission-operator', 'mission-agent', 'hr-navigation', controlMode === 'whole_body' ? 'hr-whole-body' : 'hr-manipulation', 'hr-safeguard']
      .every(pluginId => directory?.agents?.some(agent => agent.robotId === robotId && agent.pluginId === pluginId));
}

export async function launchSim(cfg, hooks = {}) {
  const direct = cfg.controlMode === 'whole_body';
  const native = cfg.agentMode === 'native';
  const selection = native ? nativeModelSelection(cfg) : undefined;
  const subscriptionRequired = direct && (!native || selection.provider === 'codex');
  const processBackend = cfg.runtimeBackend === 'process';
  if (cfg.controlMode !== undefined && !['vla', 'whole_body'].includes(cfg.controlMode)) throw new Error('Invalid control mode');
  if (process.env.ACCEPT_EULA !== 'Y') throw new Error('Explicit ACCEPT_EULA=Y required for the existing Isaac runtime');
  process.umask(0o077);
  const sceneUsd = realpathSync(cfg.sceneConfig ?? cfg.sceneUsd), sceneRoot = dirname(sceneUsd);
  if (!lstatSync(sceneUsd).isFile() || !(cfg.sceneConfig ? /\.json$/i : /\.usd[ac]?$/i).test(sceneUsd) || [homedir(), '/', mainRepo, playground].includes(sceneRoot)) throw new Error('Select a bounded local scene package, not a home/workspace root');
  const runDir = cfg.runDir ? requirePrivateDirectory(cfg.runDir) : mkdtempSync(join(requirePrivateDirectory(join(homedir(), '.local/state/clawspine/unified-runs')), 'run.'));
  const runId = 'cs-sim-' + randomBytes(6).toString('hex'), robotId = 'g1-sim';
  const workspace = native ? requirePrivateDirectory(cfg.robotWorkspace ?? join(runDir, 'agent-workspace')) : undefined;
  const nativeSettings = native ? prepareNativeSettingsFile(cfg.settingsFile) : undefined;
  const nativeDefaultSessionId = native ? cfg.resumeSessionId ?? randomUUID() : undefined;
  const webNetwork = resolveWebNetwork(cfg);
  writePrivateJson(join(runDir, '.unified-launch-owner.json'), { pid: process.pid, runId }, true);
  for (const folder of ['state', 'snapshot', 'physical', 'actor-auth', 'admin-auth']) mkdirSync(join(runDir, folder), { recursive: true, mode: 0o700 });
  const actorTokenFile = join(runDir, 'actor-auth', 'actor.token'), adminTokenFile = join(runDir, 'admin-auth', 'admin.token');
  const actorToken = createBackendToken(actorTokenFile); createBackendToken(adminTokenFile);
  let state = { schema: 'clawspine.unified-sim-launch.v1', runId, robotId, runDir, startedAt: new Date().toISOString(), stage: 'preparing', dshVersion: '0.2.2-rc.5', model: 'deepseek-flash', images,
    scene: { id: cfg.sceneId, source: sceneUsd, sourceKind: cfg.sceneConfig ? 'scene-configuration' : 'usd', sha256: createHash('sha256').update(readFileSync(sceneUsd)).digest('hex'), spawn: cfg.spawn, seed: cfg.seed, observerEye: cfg.observerEye, observerTarget: cfg.observerTarget },
    physicsDevice: 'cpu', renderingDevice: 'gpu', controlMode: direct ? 'whole_body' : 'vla', controller: cfg.controller ?? 'homie_v2', policy: direct ? 'upper-joint-position-plus-' + (cfg.controller ?? 'homie_v2') : 'unchanged-GR00T-N1.6-G1-Loco-zero-shot', taskJudgeLocation: 'outer-orchestrator', benchmarkAccepted: false,
    backendPort: cfg.backendPort, policyPort: cfg.policyPort, actorTokenFile, adminTokenFile, agentMode: native ? 'native' : 'legacy', workspace, nativeDefaultSessionId, webNetwork,
    runtimeBackend: cfg.runtimeBackend ?? 'docker', gpu: cfg.gpu ?? '0', ...(selection ? { modelSelection: selection, model: selection.model, modelProvider: selection.provider } : {}),
    ...(nativeSettings ? { settingsPath: nativeSettings.path, initialSettings: nativeSettings.settings } : {}) };
  const save = patch => { state = { ...state, ...patch }; writePrivateJson(join(runDir, 'run.json'), state); };
  const log = text => console.log('[ClawSpine unified] ' + text);
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)));
  const explicitDshCredentials = nativeCredentialEnvironment(cfg.dshCredentialEnv);
  const sudo = process.env.CLAWSPINE_DOCKER_SUDO === '1', owned = [];
  // Shader/asset caches are not experiment logs. Scheduler writes belong on
  // local scratch, not GPFS; interactive Docker keeps one warm cache per GPU.
  const cacheRoot = processBackend ? mkdtempSync(join(tmpdir(), 'clawspine-runtime-cache-'))
    : join(homedir(), '.local/state/clawspine/arena-runtime-cache', (cfg.gpu ?? '0') === '0' ? '' : 'gpu-' + cfg.gpu);
  mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const processRuntime = processBackend ? new OwnedProcessRuntime({ runDir, cacheDir: cacheRoot, python: cfg.isaacPython, environment, cwd: mainRepo }) : undefined;
  let dsh, stopRequested = false, failure = false, backendReady = false, body, lifecycle, restartBody;
  let bodyGeneration = 0, bodyRunId = runId, bodyOutputDir = join(runDir, 'physical'), restartInProgress = false, restartAttempts = 0;
  const bodyTracker = new SimulationBodyTracker();
  const stoppingSignal = new AbortController();
  const runningChild = child => child && child.exitCode === null && child.signalCode === null;
  const signal = () => { stopRequested = true; stoppingSignal.abort(new Error('Launcher stop requested')); };
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(name, signal);
  function command(executable, args, { timeoutMs = 60000, env = environment, logName } = {}) {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(executable, args, { cwd: mainRepo, env, stdio: ['ignore', 'pipe', 'pipe'] });
      const stream = logName ? createWriteStream(join(runDir, logName), { flags: 'a', mode: 0o600 }) : undefined;
      let captured = '';
      const output = bytes => { stream?.write(bytes); if (captured.length < 2_000_000) captured += bytes.toString(); };
      child.stdout.on('data', output); child.stderr.on('data', output);
      const timer = setTimeout(() => { child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 3000).unref(); }, timeoutMs);
      child.once('error', () => { clearTimeout(timer); stream?.end(); reject(new Error('Could not start ' + executable)); });
      child.once('exit', (code, sig) => { clearTimeout(timer); stream?.end(); if (code === 0) resolvePromise(captured); else reject(new Error(executable + ' failed (' + (sig ?? code) + '); see ' + (logName ?? 'stage log'))); });
    });
  }
  const dshCommand = (args, options) => { const invocation = installedDshCommand(args); return command(invocation.executable, invocation.args, options); };
  const docker = (args, options) => command(sudo ? 'sudo' : 'docker', [...(sudo ? ['-n', 'docker'] : []), ...args], options);
  const isRunning = async name => processBackend ? processRuntime.running(name) : (await docker(['inspect', '--format', '{{.State.Running}}', name])).trim() === 'true';
  const pause = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms));
  async function until(check, milliseconds, label) {
    const end = Date.now() + milliseconds;
    while (Date.now() < end) { if (stopRequested) throw new Error('Launch cancelled'); if (await check()) return; await pause(500); }
    throw new Error(label + ' timed out');
  }
  const api = async path => {
    const response = await fetch('http://127.0.0.1:' + cfg.backendPort + '/v1/' + path, { headers: { authorization: 'Bearer ' + actorToken }, signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok) throw new Error('Unified backend HTTP ' + response.status);
    return response.json();
  };
  async function capacity(minimum) {
    const deadline = Date.now() + cfg.gpuWaitSeconds * 1000;
    let announced = false;
    while (true) {
      if (stopRequested) throw new Error('Launch cancelled');
      const free = Number((await command('nvidia-smi', ['-i', cfg.gpu ?? '0', '--query-gpu=memory.free', '--format=csv,noheader,nounits'])).trim());
      if (!Number.isFinite(free)) throw new Error('Cannot read GPU capacity');
      if (stopRequested) throw new Error('Launch cancelled');
      if (free >= minimum) { log('GPU free ' + free + ' MiB'); return; }
      if (Date.now() >= deadline) throw new Error('Insufficient GPU capacity; foreign jobs untouched');
      if (!announced) { log('Waiting for ' + minimum + ' MiB GPU capacity; foreign jobs untouched'); announced = true; }
      await pause(Math.min(5000, Math.max(1, deadline - Date.now())));
    }
  }
  const mount = (source, target, readonly = true) => {
    if (/[\r\n,]/.test(source)) throw new Error('Unsupported mount path');
    return ['--mount', 'type=bind,src=' + source + ',dst=' + target + (readonly ? ',readonly' : '')];
  };
  async function container(role, image, mounts, args) {
    if (stopRequested) throw new Error('Launch cancelled');
    const name = runId + '-' + role; owned.push(name);
    if (processBackend) {
      const receipt = await processRuntime.start(name, mounts, args);
      save({ processes: [...(state.processes ?? []), receipt] }); return name;
    }
    await docker(['run', '--detach', '--pull', 'never', '--name', name, '--network', 'host', '--device', 'nvidia.com/gpu=' + (cfg.gpu ?? '0'), '--shm-size', '8g',
      '--log-driver', 'local', '--log-opt', 'max-size=8m', '--log-opt', 'max-file=3',
      '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges',
      '--label', 'org.clawspine.unified.run=' + runId, '--label', 'org.clawspine.unified.scope=live',
      '--env', 'ACCEPT_EULA=Y', '--env', 'PRIVACY_CONSENT=N', '--env', 'OMNI_KIT_ALLOW_ROOT=1', '--env', 'PYTHONUNBUFFERED=1', '--env', 'WANDB_MODE=disabled',
      ...mounts, image, ...args], { logName: 'containers.log' });
    save({ containers: [...owned] }); return name;
  }
  async function removeOwnedContainer(name, logName = name + '.log') {
    if (processBackend) {
      const receipt = await processRuntime.remove(name);
      const index = owned.indexOf(name); if (index >= 0) owned.splice(index, 1);
      save({ processes: (state.processes ?? []).filter(row => row.name !== name) });
      return receipt;
    }
    // A Docker run can fail before OR after creating its named container. A
    // successful exact-name query distinguishes absence from daemon failure.
    const names = (await docker(['container', 'ls', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}'])).trim().split('\n');
    const exists = names.includes(name);
    if (exists) {
      if ((await docker(['inspect', '--format', '{{index .Config.Labels "org.clawspine.unified.run"}}', name])).trim() !== runId) throw new Error('Owned container label mismatch');
      await docker(['logs', name], { logName });
      await docker(['stop', '--timeout', '20', name], { timeoutMs: 30000, logName: 'cleanup.log' });
      await docker(['rm', name], { logName: 'cleanup.log' });
    }
    const index = owned.indexOf(name); if (index >= 0) owned.splice(index, 1);
    save({ containers: [...owned] });
    return { basis: exists ? 'verified-owned-container-removed' : 'attempted-container-verified-absent' };
  }
  save({}); log('Private artifacts: ' + runDir);
  try {
    if (processBackend) save({ assetCache: seedAssetCache(cacheRoot, process.env.CLAWSPINE_ASSET_CACHE_SEED) });
    if (subscriptionRequired) {
      const subscription = inspectSubscriptionAuthHome({ dshHome: cfg.subscriptionDshHome ?? DEFAULT_SUBSCRIPTION_DSH_HOME });
      save({ model: SUBSCRIPTION_PROVIDER_PIN.model, modelProvider: SUBSCRIPTION_PROVIDER_PIN.provider, subscriptionProvider: SUBSCRIPTION_PROVIDER_PIN,
        subscriptionAuth: { sourceDshHome: subscription.dshHome, credentialFileAvailable: subscription.credentialFileAvailable, authenticated: 'not-yet-verified-by-live-provider' } });
      if (!cfg.prepareOnly && !subscription.credentialFileAvailable) throw new Error('GPT-6 subscription login missing or unsafe: complete Settings → Subscriptions → ChatGPT/Codex → Connect in the private login profile. No GPU was allocated and no fallback model was used.');
    }
    await requireFreePort(cfg.port, { host: webNetwork.bindHost });
    for (const port of [cfg.backendPort, ...(direct ? [] : [cfg.policyPort])]) await requireFreePort(port);
    if (native && !cfg.prepareOnly) {
      const tokenFile = join(runDir, 'simulation-auth/lifecycle.token');
      mkdirSync(dirname(tokenFile), { recursive: true, mode: 0o700 });
      lifecycle = await serveSimulationLifecycle({ token: createBackendToken(tokenFile),
        status: () => ({ environment: 'simulation', generation: bodyGeneration, bodyRunId, ready: backendReady && !restartInProgress,
          restarting: restartInProgress, sceneId: cfg.sceneId, resetScope: 'owned-simulation-only', sessionPreserved: true }),
        restart: async request => {
          if (!restartBody || stopRequested) throw Object.assign(new Error('Simulation launcher is not ready for restart'), { code: 'SIMULATION_NOT_READY' });
          return restartBody(request);
        },
      });
      save({ environment: 'simulation', simulationLifecycle: { baseURL: lifecycle.baseURL, tokenFile }, simulationGeneration: bodyGeneration, bodyRunId });
    }
    const profile = native ? 'rsi' : 'unified';
    const env = { ...environment, DSH_HOME: join(runDir, 'dsh-home'), CLAWSPINE_DSH_PROFILE: profile,
      ...(native ? { DSH_PERMISSION_MODE: 'danger-full-access' } : {}), PATH: join(mainRepo, 'scripts/dsh-bin') + ':' + environment.PATH };
    const providerInheritance = prepareProviderInheritance({ targetDshHome: env.DSH_HOME,
      sourceDshHome: cfg.providerDshHome, enabled: cfg.inheritProviders !== false });
    save({ providerInheritance: providerInheritance.summary });
    log('Provider configuration: ' + (providerInheritance.summary.enabled ? providerInheritance.summary.sourceDshHome : 'isolated')
      + '; credentials stay in native DSH storage, no session or Web authentication sharing.');
    if (providerInheritance.summary.profileExpressionsSkipped) log('Provider profile contains executable/unsupported YAML; it was not evaluated. Native settings.yaml provider sections still inherit.');
    if (!cfg.skipBuild) {
      await command('corepack', ['pnpm@11.7.0', 'build'], { env, timeoutMs: 240000, logName: 'main-build.log' });
      await command('corepack', ['pnpm@11.7.0', '--dir', playground, 'build'], { env, timeoutMs: 240000, logName: 'playground-build.log' });
    }
    if (native) {
      await dshCommand([ '--profile', profile, '--from-default-profile', 'web', '--dump-config'], { env, timeoutMs: 180000, logName: 'bootstrap.log' });
      if (hooks.prepareNativeProfile) {
        // Scheduled deployments may materialize their already verified package
        // closure without downloading a package manager on the GPU worker.
        save({ nativeProfilePreparation: await hooks.prepareNativeProfile({ mainRepo, playground, profile, dshHome: env.DSH_HOME }) });
      } else await dshCommand([ 'plugin', '--profile', profile, 'add',
        join(mainRepo, 'packages/core'), join(mainRepo, 'packages/dsh-runtime'), join(mainRepo, 'packages/dsh-ui'),
        join(playground, 'packages/platform-g1'), join(playground, 'packages/platform-g1-dsh'), join(playground, 'packages/platform-g1-arena-dsh'),
        '@deepseek-ai/dsh-tool-cordis@0.2.2-rc.5'], { env, timeoutMs: 180000, logName: 'plugins.log' });
      prepareNativeWorkspace(mainRepo, playground, workspace, join(env.DSH_HOME, 'profiles', profile), cfg);
      if (cfg.instructionsFile) save({ instructions: snapshotNativeInput(cfg.instructionsFile, join(workspace, 'INSTANCE_INSTRUCTIONS.md')) });
    } else {
      await command('bash', [join(mainRepo, 'scripts/bootstrap_dsh_profile.sh')], { env, timeoutMs: 180000, logName: 'bootstrap.log' });
      await dshCommand([ 'plugin', '--profile', profile, 'add', join(mainRepo, direct ? 'packages/hr-whole-body' : 'packages/hr-manipulation'), join(playground, 'packages/platform-g1'), join(playground, 'packages/platform-g1-dsh'), join(playground, 'packages/platform-g1-arena-dsh')], { env, timeoutMs: 180000, logName: 'plugins.log' });
    }
    const patchPath = join(runDir, 'unified.patch.yml');
    writeFileSync(patchPath, native ? nativeRsiPatch({ runDir, workspace, actorTokenFile, backendPort: cfg.backendPort, robotId, defaultSessionId: nativeDefaultSessionId, simulationLifecycle: state.simulationLifecycle, settingsPath: nativeSettings.path, selection, modelBaseURL: cfg.modelBaseURL, instructionsPath: cfg.instructionsFile ? 'INSTANCE_INSTRUCTIONS.md' : undefined })
      : makeUnifiedPatch({ runDir, actorTokenFile, backendPort: cfg.backendPort, robotId, controlMode: cfg.controlMode, modelProfile: readFileSync(join(mainRepo, 'scripts/ai/profiles/deepseek.yml'), 'utf8') }), { flag: 'wx', mode: 0o600 });
    const patchArgs = ['--patch', patchPath];
    if (providerInheritance.patch) {
      const providerPatchPath = join(runDir, 'providers.patch.yml');
      writeFileSync(providerPatchPath, providerInheritance.patch, { flag: 'wx', mode: 0o600 });
      patchArgs.push('--patch', providerPatchPath);
    }
    if (native) {
      const selectedPath = join(runDir, 'selected-model.patch.yml');
      writeFileSync(selectedPath, nativeModelRows(selection, cfg.modelBaseURL).map(row => '- ' + JSON.stringify(row)).join('\n') + '\n', { flag: 'wx', mode: 0o600 });
      patchArgs.push('--patch', selectedPath);
    }
    if (cfg.nativeExtraPatch) {
      const extra = snapshotNativeInput(cfg.nativeExtraPatch, join(runDir, 'native-extra.patch.yml'));
      patchArgs.push('--patch', extra.path);
      save({ nativeExtraPatch: extra, explicitDshCredentialNames: cfg.dshCredentialEnv ?? [] });
    }
    const networkPatchPath = join(runDir, 'web-network.patch.yml');
    writeFileSync(networkPatchPath, webNetworkPatch(webNetwork), { flag: 'wx', mode: 0o600 });
    patchArgs.push('--patch', networkPatchPath);
    if (subscriptionRequired) {
      await dshCommand([ 'plugin', '--profile', profile, 'add', SUBSCRIPTION_PROVIDER_PIN.packageSpec], { env, timeoutMs: 180000, logName: 'subscription-install.log' });
      save({ subscriptionCatalogPatch: applySubscriptionCatalogPatch(join(env.DSH_HOME, 'profiles', profile, 'node_modules', SUBSCRIPTION_PROVIDER_PIN.packageName)) });
      if (!native) {
      const subscriptionPatch = join(runDir, 'subscriptions.patch.yml');
      writeFileSync(subscriptionPatch, makeSubscriptionOverlay(), { flag: 'wx', mode: 0o600 });
      patchArgs.push('--patch', subscriptionPatch);
      }
      if (!cfg.prepareOnly) save({ subscriptionStore: attachSubscriptionStore({ dshHome: env.DSH_HOME, sourceDshHome: cfg.subscriptionDshHome ?? DEFAULT_SUBSCRIPTION_DSH_HOME }) });
    }
    if (native && cfg.resumeDshHome) save({ resumedSession: restoreNativeSessionLog({ sourceDshHome: cfg.resumeDshHome, targetDshHome: env.DSH_HOME, sessionId: nativeDefaultSessionId }) });
    await dshCommand([ '--profile', profile, ...patchArgs, '--dump-config'], { env, logName: 'profile.log' });
    save({ stage: 'profile-ready', dshHome: env.DSH_HOME });
    if (cfg.prepareOnly) return state;
    if (cfg.pi05Endpoint) {
      const response = await fetch(cfg.pi05Endpoint + '/health', { signal: AbortSignal.timeout(10000), redirect: 'error' });
      if (!response.ok) throw new Error('Configured pi05 backend is unavailable');
      const health = await response.json();
      if (health.ok === false) throw new Error('Configured pi05 backend reports failure');
      save({ optionalPolicies: { pi05: { endpoint: cfg.pi05Endpoint, health } } });
      const deploymentPath = join(workspace, 'basic-skills/deployment.json');
      const deployment = JSON.parse(readFileSync(deploymentPath, 'utf8'));
      deployment.pi05.health = health;
      deployment.pi05.statistics = {};
      for (const [name, item] of Object.entries(health.provenance?.norm_stats_files ?? {})) {
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) throw new Error('Invalid policy statistics asset name');
        const contents = readFileSync(item.path);
        if (contents.length > 1024 * 1024 || createHash('sha256').update(contents).digest('hex') !== item.sha256)
          throw new Error('Policy statistics asset digest mismatch');
        const relative = join('basic-skills/pi05/assets', name, 'norm_stats.json');
        mkdirSync(dirname(join(workspace, relative)), { recursive: true, mode: 0o700 });
        writeFileSync(join(workspace, relative), contents, { mode: 0o600 });
        deployment.pi05.statistics[name] = { path: relative, sha256: item.sha256 };
      }
      writePrivateJson(deploymentPath, deployment);
    }
    if (!processBackend) for (const value of direct ? [images.arena] : Object.values(images)) if ((await docker(['image', 'inspect', '--format', '{{.Id}}', value])).trim() !== value) throw new Error('Pinned Docker image mismatch');
    save({ gpuIdentity: (await command('nvidia-smi', ['-i', cfg.gpu ?? '0', '--query-gpu=index,uuid,pci.bus_id,name,driver_version', '--format=csv,noheader'])).trim() });
    const vla = join(playground, 'tools/vla_isaac');
    snapshotUnifiedBody(vla, join(runDir, 'snapshot'));
    if (cfg.cameraConfig) copyFileSync(realpathSync(cfg.cameraConfig), join(runDir, 'snapshot/docker/camera-config.json'), constants.COPYFILE_EXCL);
    if (cfg.navigationConfig) {
      const source = realpathSync(cfg.navigationConfig);
      if (lstatSync(source).size > 65536) throw new Error('Expected a small navigation configuration file');
      const navigationConfig = snapshotNativeInput(source, join(runDir, 'snapshot/docker/navigation-config.json'));
      save({ navigationConfig });
    }
    if (direct && cfg.wholeBodyConfig) {
      // The controller interprets its own options. Snapshot only this explicitly
      // selected file; do not impose controller-specific settings in the host.
      const source = realpathSync(cfg.wholeBodyConfig), info = lstatSync(source);
      if (!info.isFile() || info.size > 65536) throw new Error('Expected a small controller configuration file');
      copyFileSync(source, join(runDir, 'snapshot/docker/whole-body-config.json'), constants.COPYFILE_EXCL);
      save({ controllerConfig: { source, sha256: createHash('sha256').update(readFileSync(source)).digest('hex') } });
    }
    recordCodeInputs(mainRepo, playground, runDir);
    writePrivateJson(join(runDir, 'unified-inputs.json'), { launcherSha256: createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'), patchSha256: createHash('sha256').update(readFileSync(patchPath)).digest('hex'), scene: state.scene, ...(state.navigationConfig ? { navigationConfig: state.navigationConfig } : {}), judgeMounted: false, adminCredentialInDsh: false }, true);
    let policy;
    if (!direct) {
    const modelDir = realpathSync(process.env.CLAWSPINE_GROOT_MODEL_DIR || join(homedir(), '.cache/clawspine/vla/models/groot-n1.6-g1-loco'));
    await verifyModel(modelDir); await capacity(24000);
    policy = await container('policy', images.policy, [...mount(modelDir, '/models/isaaclab_arena/locomanipulation_tutorial/checkpoint-20000'), '--env', 'HF_HUB_OFFLINE=1', '--env', 'TRANSFORMERS_OFFLINE=1'],
      ['-m', 'isaaclab_arena.remote_policy.remote_policy_server_runner', '--host', '127.0.0.1', '--port', String(cfg.policyPort), '--policy_type', 'isaaclab_arena_gr00t.policy.gr00t_remote_policy.Gr00tRemoteServerSidePolicy', '--policy_config_yaml_path', 'isaaclab_arena_gr00t/policy/config/g1_locomanip_gr00t_closedloop_config.yaml', '--policy_device', 'cuda']);
    save({ stage: 'policy-loading' });
    const nativeProbe = "import sys,zmq\nfrom isaaclab_arena.remote_policy.message_serializer import MessageSerializer\nc=zmq.Context();s=c.socket(zmq.REQ);s.setsockopt(zmq.LINGER,0);s.setsockopt(zmq.RCVTIMEO,1500);s.setsockopt(zmq.SNDTIMEO,1500);s.connect('tcp://127.0.0.1:'+sys.argv[1]);s.send(MessageSerializer.to_bytes({'endpoint':'get_init_info','data':{'requested_action_mode':'chunk'}}));r=MessageSerializer.from_bytes(s.recv());assert r.get('status')=='success' and r.get('config',{}).get('action_dim')==50;s.close();c.term();print('native50Dready')";
    await until(async () => { if (!await isRunning(policy)) throw new Error('Owned policy exited'); try { await docker(['exec', policy, '/isaac-sim/python.sh', '-c', nativeProbe, String(cfg.policyPort)], { timeoutMs: 10000, logName: 'policy-probe.log' }); return true; } catch { return false; } }, 300000, 'Native policy');
    }
    await capacity(12000);
    const caches = [['ov', '/root/.cache/ov'], ['kit', '/isaac-sim/kit/cache']].flatMap(([name, target]) => {
      const source = join(cacheRoot, name); mkdirSync(source, { recursive: true, mode: 0o700 });
      return mount(source, target, false);
    });
    const startBody = async () => {
    const role = bodyGeneration === 0 ? 'body' : 'body-r' + bodyGeneration;
    body = runId + '-' + role;
    bodyTracker.attempted(body, bodyRunId);
    return container(role, images.arena, [...mount(sceneRoot, '/scene'), ...mount(join(runDir, 'snapshot/docker'), '/probe'), ...mount(join(runDir, 'snapshot/vla_isaac'), '/modules/vla_isaac'),
      ...(native ? mount(workspace, '/agent-workspace', false) : []),
      ...(nativeSettings ? mount(nativeSettings.directory, '/runtime-settings') : []),
      ...(cfg.controller === 'sonic' ? mount(realpathSync(cfg.sonicModelDir), '/sonic-models') : []),
      ...mount(cacheRoot, '/runtime-cache', false),
      ...mount(join(runDir, 'actor-auth'), '/actor-auth'), ...mount(join(runDir, 'admin-auth'), '/admin-auth'), ...mount(bodyOutputDir, '/output', false), ...caches, '--env', 'PYTHONPATH=/modules:/workspace'],
      ['/probe/serve_unified_scene.py', cfg.sceneConfig ? '--scene-config' : '--scene-usd', '/scene/' + basename(sceneUsd), '--scene-id', cfg.sceneId,
        '--spawn=' + cfg.spawn, '--observer-eye=' + cfg.observerEye, '--observer-target=' + cfg.observerTarget,
        '--run-id', bodyRunId, '--robot-id', robotId, '--port', String(cfg.backendPort), '--seed', String(cfg.seed), '--token-file', '/actor-auth/actor.token', '--admin-token-file', '/admin-auth/admin.token', '--output-dir', '/output', '--control-mode', direct ? 'whole_body' : 'vla',
        ...(direct && cfg.wholeBodyConfig ? ['--whole-body-config', '/probe/whole-body-config.json'] : []),
        '--controller', cfg.controller ?? 'homie_v2',
        ...(cfg.controller === 'sonic' ? ['--sonic-model-dir', '/sonic-models'] : []),
        ...(cfg.cameraConfig ? ['--camera-config', '/probe/camera-config.json'] : []),
        ...(cfg.navigationConfig ? ['--navigation-config', '/probe/navigation-config.json'] : []),
        ...(nativeSettings ? ['--settings-file', '/runtime-settings/' + basename(nativeSettings.path)] : []),
        ...(native ? ['--robot-workspace', '/agent-workspace'] : []),
        '--render-gpu', String(cfg.renderGpu ?? 0), '--runtime-cache', '/runtime-cache',
        '--remote-host', '127.0.0.1', '--remote-port', String(cfg.policyPort)]);
    };
    body = await startBody();
    save({ stage: 'body-loading' });
    const waitForBody = async (timeoutMs = 900000) => {
    let description;
    await until(async () => {
      if (existsSync(join(bodyOutputDir, 'failure.json'))) throw new Error('Body initialization failed; see ' + join(bodyOutputDir, 'failure.json'));
      if (!await isRunning(body)) throw new Error('Owned body exited');
      try { description = await api('describe'); return description.protocol === protocol && description.robotId === robotId && description.jointNames?.length === 43 && description.scene?.id === cfg.sceneId; }
      catch { return false; }
    }, timeoutMs, 'Real G1 body');
    if (state.navigationConfig && description.navigationConfigIdentity?.sha256 !== state.navigationConfig.sha256) throw new Error('Body navigation configuration digest does not match the frozen input');
    if (direct && (!description.skills?.includes('whole_body') || description.skills?.includes('manipulate') || description.controlMode !== 'whole_body' || !description.wholeBody)) throw new Error('Body did not confirm the selected no-VLA whole_body controller');
    backendReady = true;
    writePrivateJson(join(bodyGeneration === 0 ? runDir : bodyOutputDir, 'backend-description.json'), description);
    return description;
    };
    await waitForBody();
    if (native) {
      const description = JSON.parse(readFileSync(join(runDir, 'backend-description.json'), 'utf8'));
      const path = join(workspace, 'basic-skills/deployment.json');
      const deployment = JSON.parse(readFileSync(path, 'utf8'));
      deployment.controllerEvidence = description.policy ?? description.wholeBody?.controller ?? null;
      deployment.sonic.backendReady = cfg.controller === 'sonic';
      writePrivateJson(path, deployment);
    }
    restartBody = async request => {
      // Explicit simulation-only world reset: graceful drain is attempted by
      // the platform, but a fallen/hung body need not pretend it became quiet.
      let observed;
      try { observed = await api('observe'); } catch { /* Record unavailable, not a fabricated stopped receipt. */ }
      restartInProgress = true;
      backendReady = false;
      const receipt = { schema: 'clawspine.simulation-restart.v1', attempt: ++restartAttempts, generation: bodyGeneration + 1, previousBodyRunId: bodyRunId,
        requestedAt: new Date().toISOString(), reason: request.reason, requestedBy: request.requestedBy ?? null,
        environment: 'simulation', ready: false, sceneReset: false, sessionPreserved: true, evidencePreserved: true,
        ...simulationResetObservation(observed), previousBodyTerminated: false, status: 'restarting' };
      const receiptPath = join(runDir, 'simulation-restarts', 'attempt-' + receipt.attempt + '.json');
      mkdirSync(dirname(receiptPath), { recursive: true, mode: 0o700 });
      writePrivateJson(receiptPath, receipt, true);
      save({ stage: 'simulation-restarting', lastSimulationRestart: receipt });
      log('Restarting only this launcher\'s simulation; native DSH Session and earlier evidence are retained.');
      try {
        Object.assign(receipt, await bodyTracker.terminate(observed, name => removeOwnedContainer(name)), { sceneReset: true });
        body = undefined;
        // Persist termination proof before attempting any new startup. Core
        // can abandon the old simulator epoch even when new startup fails.
        writePrivateJson(receiptPath, receipt);
        bodyGeneration += 1; bodyRunId = runId + '-r' + bodyGeneration;
        bodyOutputDir = join(runDir, 'physical/restarts', String(bodyGeneration));
        mkdirSync(bodyOutputDir, { recursive: true, mode: 0o700 });
        await requireFreePort(cfg.backendPort);
        body = await startBody();
        // Keep the explicit reset within native runtime's 300s HTTP deadline;
        // first cold launch retains its separate 900s asset-init allowance.
        await waitForBody(240000);
        const result = { ...receipt, status: 'ready', environment: 'simulation', generation: bodyGeneration, bodyRunId, sceneReset: true,
          ready: true, completedAt: new Date().toISOString(), outputDir: bodyOutputDir };
        writePrivateJson(receiptPath, result);
        save({ stage: 'interactive', simulationGeneration: bodyGeneration, bodyRunId, lastSimulationRestart: result });
        log('Simulation generation ' + bodyGeneration + ' ready. DSH stays on port ' + cfg.port + '.');
        return result;
      } catch (error) {
        backendReady = false;
        const result = { ...receipt, status: 'failed', ready: false, failedAt: new Date().toISOString(), error: redactDshWebTokens(error.message) };
        writePrivateJson(receiptPath, result);
        save({ stage: 'simulation-restart-failed', simulationGeneration: bodyGeneration, bodyRunId, lastSimulationRestart: result });
        throw Object.assign(error, { receipt: result });
      } finally { restartInProgress = false; }
    };
    const logStream = createWriteStream(join(runDir, 'dsh.log'), { flags: 'a', mode: 0o600 });
    const dshInvocation = installedDshCommand(['--profile', profile, ...patchArgs, '--port', String(cfg.port), '--no-open']);
    // Outer deployments may materialize an OS-isolated actor here. This hook is
    // never a CLI option or robot tool; bootstrap and private body stay outside.
    const dshSpawn = { executable: dshInvocation.executable, args: dshInvocation.args,
      options: { cwd: mainRepo, env: { ...env, ...(explicitDshCredentials ?? providerInheritance.environment) }, detached: true, stdio: ['ignore', 'pipe', 'pipe'] },
      state: { ...state }, profile, patchArgs };
    dsh = hooks.spawnDsh ? await hooks.spawnDsh(dshSpawn) : spawn(dshSpawn.executable, dshSpawn.args, dshSpawn.options);
    dsh.stdout.pipe(logStream); dsh.stderr.pipe(logStream); dsh.once('error', () => { failure = true; stopRequested = true; }); dsh.once('exit', () => logStream.end());
    save({ stage: 'dsh-starting' });
    await until(async () => { if (!runningChild(dsh)) throw new Error('DSH exited'); if (!existsSync(join(runDir, 'dsh.log'))) return false; const url = dshWebUrlFromOutput(readFileSync(join(runDir, 'dsh.log'), 'utf8')); if (!url) return false; try { const c = await connectDshWeb(url); await c.response.body?.cancel(); save({ webUrl: url }); return true; } catch { return false; } }, 120000, 'Native DSH');
    save({ stage: 'waiting-for-safety-active' });
    const client = await connectArenaDsh(state.webUrl);
    try {
      await until(async () => {
        if (!runningChild(dsh)) throw new Error('DSH exited');
        const [telemetry, directory] = await Promise.all([client.telemetry(robotId), native ? undefined : client.agents()]);
        if (['FAULT', 'ESTOP'].includes(telemetry?.snapshot?.safety?.state)) throw new Error('Core safety faulted before admission');
        if (!(native ? nativeRobotReady(telemetry, robotId) : unifiedSkillsReady(telemetry, directory, robotId, cfg.controlMode))) return false;
        writePrivateJson(join(runDir, 'skills-readiness.json'), { checkedAt: new Date().toISOString(), telemetry, directory, taskExecuted: false });
        return true;
      }, 120000, native ? 'Native robot platform ACTIVE' : 'Unified platform and real boot Safeguard ACTIVE');
    } finally { client.close(); }
    save({ stage: 'interactive', readyAt: new Date().toISOString(), browserEntries: browserEntries(webNetwork, state.webUrl) });
    log('Unified skills ready. No task submitted.');
    if (!native) {
      printBrowserEntries(state.browserEntries);
      save({ browserOpen: await openDashboard(state.browserEntries, { mode: cfg.browserOpen }) });
    } else if (!hooks.onReady) {
      const session = await createNativeRobotSession({ launchUrl: state.webUrl, workspace, sessionId: nativeDefaultSessionId, selection });
      save({ sessionId: session.sessionId });
      writePrivateJson(join(runDir, 'native-session.json'), session, true);
      printBrowserEntries(state.browserEntries);
      save({ browserOpen: await openDashboard(state.browserEntries, { mode: cfg.browserOpen }) });
    }
    // Only the outer experiment runner supplies this JS hook. It is not a CLI
    // option, a DSH tool, or private task data passed into the robot backend.
    if (hooks.onReady) {
      await hooks.onReady({ state: { ...state }, signal: stoppingSignal.signal, setSessionId: sessionId => save({ sessionId }) });
      save({ stage: 'outer-trial-finished' });
      stopRequested = true;
    }
    while (!stopRequested) { if (!runningChild(dsh) || !restartInProgress && backendReady && !await isRunning(body) || policy && !await isRunning(policy)) throw new Error('An owned service exited'); await pause(1000); }
  } catch (error) { failure = true; save({ error: redactDshWebTokens(error.message) }); throw error; }
  finally {
    stopRequested = true;
    await lifecycle?.close();
    let drained = null, noExecution = false, clean = true, dshForced = false;
    if (backendReady) {
      try {
        let observed = await api('observe');
        noExecution = observed.execution === null || observed.execution === undefined || observed.execution?.status === 'idle';
        if (!noExecution && (!observed.execution?.controllerQuiescent || !observed.execution?.resourcesReleased) && state.webUrl && runningChild(dsh)) {
          const client = await connectArenaDsh(state.webUrl);
          try { if (native && state.sessionId) await client.cancel(state.sessionId); else if (!native) await client.cancelMission(robotId); } finally { client.close(); }
          const end = Date.now() + 30000;
          while (Date.now() < end) { observed = await api('observe'); if (observed.execution?.controllerQuiescent && observed.execution?.resourcesReleased) break; await pause(250); }
        }
        if (!noExecution) drained = observed.execution?.controllerQuiescent === true && observed.execution?.resourcesReleased === true;
      } catch { drained = false; }
    }
    if (runningChild(dsh)) {
      try { process.kill(-dsh.pid, 'SIGTERM'); } catch {}
      for (let i = 0; i < 300 && runningChild(dsh); i++) await pause(100);
      if (runningChild(dsh)) { dshForced = true; try { process.kill(-dsh.pid, 'SIGKILL'); } catch {} }
      for (let i = 0; i < 50 && runningChild(dsh); i++) await pause(100);
    }
    for (const name of [...owned].reverse()) {
      try {
        await removeOwnedContainer(name);
      } catch { clean = false; }
    }
    let temporaryCacheRemoved = false;
    if (processBackend && clean) {
      try { rmSync(cacheRoot, { recursive: true, force: false }); temporaryCacheRemoved = true; } catch { /* record it; never remove another path */ }
    }
    save({ stage: 'stopped', stoppedAt: new Date().toISOString(), launchFailed: failure, cleanup: { ownedContainersCleaned: processBackend ? null : clean, ownedProcessesCleaned: processBackend ? clean : null, physicalDrainObserved: drained, noExecutionToDrain: noExecution, dshStopped: !runningChild(dsh), dshForced, temporaryCacheRemoved } });
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(name, signal);
    if (!clean || runningChild(dsh) || dshForced || drained === false) process.exitCode = 1;
  }
  return state;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log(usage);
  else launchSim(parseSimOptions(process.argv.slice(2))).catch(error => { console.error('[ClawSpine unified] ' + redactDshWebTokens(error.message)); process.exitCode = 1; });
}
