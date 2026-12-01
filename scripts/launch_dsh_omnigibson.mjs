#!/usr/bin/env node
/** Native OG scene loader; same DSH/Core/G1/GR00T skill contract, no task judge. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { constants, copyFileSync, createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeUnifiedPatch, unifiedSkillsReady } from './launch_dsh_sim.mjs';
import { readCredential } from './ai/credentials.mjs';
import { connectDshWeb, dshWebUrlFromOutput, redactDshWebTokens } from './dsh/web-auth.mjs';
import { connectArenaDsh } from './arena/dsh-client.mjs';
import { createBackendToken, images, requireFreePort, requirePrivateDirectory, verifyModel, writePrivateJson, recordCodeInputs } from './arena/launch-support.mjs';

const mainRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playground = resolve(mainRepo, 'playground');
export const defaultOgRoot = join(homedir(), '.local/state/clawspine/omnigibson-development');
export const maintainedOgRuntimeRoot = join(playground, 'tools/omnigibson');
export const ogRuntimeFiles = Object.freeze(['serve_og_scene.py', 'og_scene_session.py', 'probe_og_scene.py', 'og_unified_transport.py', 'og_native_navigation.py', 'preflight_og_runtime.py']);
export const ogAgentIds = Object.freeze(['mission-operator', 'mission-agent', 'hr-navigation', 'hr-manipulation', 'hr-safeguard', 'hr-maintenance', 'vision-observer']);
const hashFile = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const delay = ms => new Promise(done => setTimeout(done, ms));
const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_omnigibson.mjs
  --scene Rs_int [--spawn X,Y,FLOOR_Z,YAW_RADIANS] [--seed 42]
  [--run-dir NEW_PRIVATE_DIR] [--skip-build] [--prepare-only]
  [--port 37918] [--backend-port 28565] [--policy-port 28557]
  [--gpu-wait-seconds 900]

Loads an already licensed native OmniGibson scene in its independent environment.
Same G1, native 50D GR00T/Homie, unified navigation/manipulation and DSH agents.
No scene editing or task criteria enter the tested harness. No task is submitted.
--prepare-only creates offline private configuration, but does not bootstrap,
start GPU/DSH/policy processes, load credentials or claim runtime readiness.
Ctrl-C requests native mission cancellation, verifies physical drain/Core release,
then stops only this launch's DSH/OG process groups and pinned policy container.
`;

export function parseOgOptions(argv) {
  const cfg = { scene: 'Rs_int', port: 37918, backendPort: 28565, policyPort: 28557, seed: 42, gpuWaitSeconds: 900, skipBuild: false, prepareOnly: false };
  const mapping = { '--scene': 'scene', '--spawn': 'spawn', '--seed': 'seed', '--run-dir': 'runDir', '--port': 'port', '--backend-port': 'backendPort', '--policy-port': 'policyPort', '--gpu-wait-seconds': 'gpuWaitSeconds' };
  const numeric = new Set(['seed', 'port', 'backendPort', 'policyPort', 'gpuWaitSeconds']);
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (seen.has(option)) throw new Error('Duplicate launcher option');
    seen.add(option);
    if (option === '--prepare-only') { cfg.prepareOnly = true; continue; }
    if (option === '--skip-build') { cfg.skipBuild = true; continue; }
    const key = mapping[option], value = argv[++i];
    if (!key || !value || value.startsWith('--')) throw new Error('Invalid option; credentials and evaluator files are not launcher arguments');
    cfg[key] = numeric.has(key) ? Number(value) : value;
  }
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(cfg.scene)) throw new Error('Expected a native scene ID, not a file path');
  if (cfg.spawn) {
    const values = cfg.spawn.split(',').map(Number);
    if (values.length !== 4 || values.some(value => !Number.isFinite(value) || Math.abs(value) > 100) || Math.abs(values[3]) > Math.PI) throw new Error('Spawn must be finite X,Y,FLOOR_Z,YAW_RADIANS with yaw in [-pi,pi]');
  }
  for (const key of ['port', 'backendPort', 'policyPort']) if (!Number.isInteger(cfg[key]) || cfg[key] < 1024 || cfg[key] > 65535) throw new Error('Invalid loopback port');
  if (new Set([cfg.port, cfg.backendPort, cfg.policyPort]).size !== 3) throw new Error('Ports must differ');
  if (!Number.isInteger(cfg.seed) || cfg.seed < 0 || cfg.seed > 2147483647) throw new Error('Invalid seed');
  if (!Number.isInteger(cfg.gpuWaitSeconds) || cfg.gpuWaitSeconds < 0 || cfg.gpuWaitSeconds > 900) throw new Error('GPU wait must be 0..900 seconds');
  if (cfg.runDir) cfg.runDir = resolve(cfg.runDir);
  return cfg;
}

export function ogSkillsReady(telemetry, directory, robotId) {
  return unifiedSkillsReady(telemetry, directory, robotId)
    && ogAgentIds.every(pluginId => directory?.agents?.some(agent => agent.robotId === robotId && agent.pluginId === pluginId));
}

export function ogBodyReady(description, robotId, sceneId) {
  return description?.protocol === 'clawspine.unified-sim.v1' && description.robotId === robotId
    && description.embodiment === 'g1_wbc_joint_43dof' && description.scene?.id === sceneId
    && description.jointNames?.length === 43 && new Set(description.jointNames).size === 43
    && ['rgb', 'depth', 'third_person'].every(kind => description.cameraKinds?.includes(kind))
    && ['navigate', 'manipulate'].every(skill => description.skills?.includes(skill))
    && description.policy?.executionMode === 'live';
}

export async function verifyOgMediaAndAuth(baseURL, actorToken, adminToken, fetchImpl = fetch) {
  if (actorToken === adminToken) throw new Error('Actor/admin credentials must differ');
  const get = (path, token) => fetchImpl(baseURL + '/v1/' + path, { headers: token ? { authorization: 'Bearer ' + token } : {},
    redirect: 'error', signal: AbortSignal.timeout(5000) });
  for (const [path, token] of [['describe', null], ['audit-snapshot', actorToken], ['describe', adminToken]]) {
    const response = await get(path, token); await response.body?.cancel();
    if (response.status !== 401) throw new Error('Native actor/admin authentication boundary failed');
  }
  const audit = await get('audit-snapshot', adminToken); await audit.body?.cancel();
  if (!audit.ok) throw new Error('Native administrator measurements unavailable');
  const frames = {};
  for (const kind of ['rgb', 'depth', 'third_person']) {
    const response = await get('frame?kind=' + kind, actorToken);
    if (!response.ok) throw new Error('Native camera unavailable: ' + kind);
    const width = Number(response.headers.get('X-Frame-Width')), height = Number(response.headers.get('X-Frame-Height'));
    const encoding = response.headers.get('X-Frame-Encoding'), clockId = response.headers.get('X-Frame-Clock-Id');
    const capturedMonotonicMs = Number(response.headers.get('X-Frame-Captured-Monotonic-Ms'));
    const expected = kind === 'third_person' ? [960, 540] : [640, 480];
    if (width !== expected[0] || height !== expected[1] || !clockId || !Number.isFinite(capturedMonotonicMs)
      || response.headers.get('X-Frame-Clock-Kind') !== 'linux-monotonic' || encoding !== (kind === 'depth' ? '32FC1' : 'png')) throw new Error('Native camera metadata mismatch');
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > 16 * 1024 * 1024) throw new Error('Native camera payload too large'); chunks.push(Buffer.from(chunk)); }
    const bytes = Buffer.concat(chunks);
    if (kind === 'depth' ? bytes.length !== width * height * 4 : bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('Invalid native camera payload');
    frames[kind] = { width, height, encoding, clockId, capturedMonotonicMs, bytes: size, sha256: createHash('sha256').update(bytes).digest('hex') };
  }
  return { verifiedAtMs: Date.now(), unauthorizedReadRejected: true, actorCannotReadAdminAudit: true,
    adminCannotUseActorRead: true, adminAuditAvailable: true, frames };
}

export function freshOgRunDirectory(path) {
  if (path) {
    const resolved = requirePrivateDirectory(path);
    if (readdirSync(resolved).length) throw new Error('Run directory must be fresh and empty; prior artifacts are preserved');
    return resolved;
  }
  return mkdtempSync(join(requirePrivateDirectory(join(homedir(), '.local/state/clawspine/omnigibson-runs')), 'run.'));
}

export function snapshotOgRuntime(source, destination, runtimeSource = source) {
  const hashes = {};
  const copy = (relative, sourceRoot = source) => {
    const original = join(sourceRoot, relative), target = join(destination, relative);
    const stat = lstatSync(original);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Snapshot inputs must be regular files: ' + relative);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    copyFileSync(original, target, constants.COPYFILE_EXCL);
    const hash = hashFile(target);
    if (hash !== hashFile(original)) throw new Error('Runtime source changed while snapshotting');
    hashes[relative] = hash;
  };
  const walk = (relative, sourceRoot = source) => {
    for (const name of readdirSync(join(sourceRoot, relative)).sort()) {
      if (name === '__pycache__' || name.endsWith('.pyc')) continue;
      const next = join(relative, name), stat = lstatSync(join(sourceRoot, next));
      if (stat.isSymbolicLink()) throw new Error('No symbolic links in runtime dependency closure');
      if (stat.isDirectory()) walk(next, sourceRoot); else copy(next, sourceRoot);
    }
  };
  for (const name of ogRuntimeFiles) copy('runtime/' + name, runtimeSource);
  for (const directory of ['g1-adapter/g1_bridge', 'arena-policy-client/arena_policy_client']) walk(directory, runtimeSource);
  walk('g1-adapter/assets');
  copy('run-in-behavior.mjs');
  return hashes;
}

export function ogSnapshotUnchanged(root, hashes) {
  return Object.entries(hashes).every(([file, expected]) => existsSync(join(root, file)) && hashFile(join(root, file)) === expected);
}

export function ogCpuPreflightReady(report, snapshotRoot) {
  return report?.schema === 'clawspine.og-private-runtime-cpu-preflight.v1'
    && report.accepted === true && report.gpuVisible === false
    && report.simulationStarted === false && report.modelInferencePerformed === false
    && report.robotControlPerformed === false && report.networkQueryPerformed === false
    && report.snapshotRoot === snapshotRoot;
}

/** Read only this exact owned process group. Zombies have no live execution. */
export function liveProcessGroupMembers(pgid, procRoot = '/proc') {
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error('Invalid owned process group');
  const result = [];
  for (const name of readdirSync(procRoot)) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const text = readFileSync(join(procRoot, name, 'stat'), 'utf8');
      const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
      if (Number(fields[2]) === pgid && !['Z', 'X'].includes(fields[0])) result.push(Number(name));
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return result;
}

export function ogBodyArguments(cfg, { runId, robotId, runDir, actorTokenFile, adminTokenFile }) {
  return [join(runDir, 'snapshot/runtime/serve_og_scene.py'), '--scene', cfg.scene,
    '--run-id', runId, '--robot-id', robotId, '--output-dir', join(runDir, 'physical'),
    '--token-file', actorTokenFile, '--admin-token-file', adminTokenFile,
    '--port', String(cfg.backendPort), '--remote-host', '127.0.0.1', '--remote-port', String(cfg.policyPort),
    // argparse treats a negative comma-vector as an option unless bound with =.
    '--seed', String(cfg.seed), ...(cfg.spawn ? ['--spawn=' + cfg.spawn] : [])];
}

export async function launchOmniGibson(cfg, hooks = {}) {
  if (!cfg.prepareOnly && process.env.ACCEPT_EULA !== 'Y') throw new Error('Explicit ACCEPT_EULA=Y required for native Isaac runtime');
  process.umask(0o077);
  const ogRoot = defaultOgRoot, runDir = freshOgRunDirectory(cfg.runDir);
  const runId = 'cs-og-' + randomBytes(6).toString('hex'), robotId = 'g1-sim';
  const sceneJson = join(ogRoot, 'data/behavior-1k-assets/scenes', cfg.scene, 'json', cfg.scene + '_best.json');
  if (!existsSync(sceneJson)) throw new Error('Native scene is not installed; no download/export fallback');
  writePrivateJson(join(runDir, '.omnigibson-launch-owner.json'), { pid: process.pid, runId }, true);
  for (const name of ['state', 'snapshot', 'physical', 'actor-auth', 'admin-auth', 'dsh-home']) mkdirSync(join(runDir, name), { mode: 0o700 });
  const actorTokenFile = join(runDir, 'actor-auth/actor.token'), adminTokenFile = join(runDir, 'admin-auth/admin.token');
  const actorToken = createBackendToken(actorTokenFile); createBackendToken(adminTokenFile);
  const patchPath = join(runDir, 'unified.patch.yml');
  writeFileSync(patchPath, makeUnifiedPatch({ runDir, actorTokenFile, backendPort: cfg.backendPort, robotId,
    modelProfile: readFileSync(join(mainRepo, 'scripts/ai/profiles/deepseek.yml'), 'utf8') }), { flag: 'wx', mode: 0o600 });
  let state = { schema: 'clawspine.omnigibson-launch.v1', runId, robotId, runDir, startedAt: new Date().toISOString(), stage: 'preparing',
    dshVersion: '0.2.2-rc.5', model: 'deepseek-flash', dshHome: join(runDir, 'dsh-home'),
    backendPort: cfg.backendPort, policyPort: cfg.policyPort, actorTokenFile, adminTokenFile,
    scene: { id: cfg.scene, sourceJson: sceneJson, sha256: hashFile(sceneJson), spawn: cfg.spawn ?? null, seed: cfg.seed,
      runtime: 'OmniGibson-3.9.2', assets: 'BEHAVIOR-1K-3.9.0', sourceEncrypted: true },
    physicsDevice: 'cpu', renderingDevice: 'gpu', policyImage: images.policy,
    policy: 'unchanged-GR00T-N1.6-G1-Loco-zero-shot', taskJudgeLocation: 'outer-orchestrator',
    benchmarkAccepted: false, taskSubmitted: false, adminCredentialInDsh: false };
  const save = patch => { state = { ...state, ...patch }; writePrivateJson(join(runDir, 'run.json'), state); };
  save({});
  console.log('[ClawSpine OG] Private artifacts: ' + runDir);
  if (cfg.prepareOnly) { save({ stage: 'offline-config-prepared', bootstrapped: false, runtimeStarted: false }); return state; }
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key)));
  const dshEnv = { ...environment, DSH_HOME: state.dshHome, CLAWSPINE_DSH_PROFILE: 'unified', PATH: join(mainRepo, 'scripts/dsh-bin') + ':' + environment.PATH };
  const sudo = process.env.CLAWSPINE_DOCKER_SUDO === '1';
  const groups = new Set(), containers = [];
  let dsh, body, backendReady = false, stopRequested = false, launchFailed = false, snapshotHashes = {};
  const stopController = new AbortController();
  const stopSignal = () => { stopRequested = true; stopController.abort(new Error('Launcher stop requested')); };
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stopSignal);
  const alive = child => Number.isInteger(child?.pid) && child.pid > 1 && liveProcessGroupMembers(child.pid).length > 0;
  const running = child => child && child.exitCode === null && child.signalCode === null && alive(child);
  const command = (executable, args, { env = environment, logName = 'commands.log', timeoutMs = 60000 } = {}) => new Promise((done, reject) => {
    const child = spawn(executable, args, { cwd: mainRepo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const stream = createWriteStream(join(runDir, logName), { flags: 'a', mode: 0o600 });
    let captured = '', timedOut = false;
    if (child.pid) groups.add(child.pid);
    const receive = bytes => { stream.write(bytes); if (captured.length < 2_000_000) captured += bytes.toString(); };
    child.stdout.on('data', receive); child.stderr.on('data', receive);
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGTERM'); } catch {}
      setTimeout(() => { if (child.pid && liveProcessGroupMembers(child.pid).length) try { process.kill(-child.pid, 'SIGKILL'); } catch {} }, 3000).unref(); }, timeoutMs);
    child.once('error', () => { clearTimeout(timer); stream.end(); reject(new Error('Cannot start ' + executable)); });
    child.once('close', code => { clearTimeout(timer); if (child.pid && !liveProcessGroupMembers(child.pid).length) groups.delete(child.pid); stream.end(() => {
      if (code === 0 && !timedOut) done(captured); else reject(new Error(executable + ' failed; see private ' + logName)); }); });
  });
  const docker = (args, options) => command(sudo ? 'sudo' : 'docker', [...(sudo ? ['-n', 'docker'] : []), ...args], options);
  const api = async path => {
    const response = await fetch('http://127.0.0.1:' + cfg.backendPort + '/v1/' + path,
      { headers: { authorization: 'Bearer ' + actorToken }, signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (!response.ok) throw new Error('Unified OG HTTP ' + response.status);
    return response.json();
  };
  async function until(check, timeoutMs, label) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { if (stopRequested) throw new Error('Launch cancelled'); if (await check()) return; await delay(500); }
    throw new Error(label + ' timed out');
  }
  async function capacity(minimum) {
    const deadline = Date.now() + cfg.gpuWaitSeconds * 1000;
    let announced = false;
    while (true) {
      if (stopRequested) throw new Error('Launch cancelled');
      const free = Number((await command('nvidia-smi', ['-i', '0', '--query-gpu=memory.free', '--format=csv,noheader,nounits'])).trim());
      if (!Number.isFinite(free)) throw new Error('Cannot verify GPU capacity');
      if (free >= minimum) return free;
      if (Date.now() >= deadline) throw new Error('Insufficient GPU memory; foreign processes untouched');
      if (!announced) { console.log('[ClawSpine OG] Waiting for ' + minimum + ' MiB; foreign workloads untouched.'); announced = true; }
      await delay(Math.min(5000, Math.max(1, deadline - Date.now())));
    }
  }
  function service(executable, args, env, name) {
    if (stopRequested) throw new Error('Launch cancelled');
    const child = spawn(executable, args, { cwd: mainRepo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (child.pid) groups.add(child.pid);
    const stdout = createWriteStream(join(runDir, name + '.stdout.log'), { flags: 'a', mode: 0o600 });
    const stderr = createWriteStream(join(runDir, name + '.stderr.log'), { flags: 'a', mode: 0o600 });
    child.stdout.pipe(stdout); child.stderr.pipe(stderr);
    child.once('error', error => { save({ serviceError: { name, code: error.code } }); stopRequested = true; launchFailed = true; });
    child.once('close', () => { stdout.end(); stderr.end(); });
    return child;
  }
  async function stopGroup(pgid, graceMs = 20000) {
    if (!Number.isInteger(pgid) || pgid <= 1) return { gone: true, forced: false };
    let members = liveProcessGroupMembers(pgid), forced = false;
    if (members.length) { try { process.kill(-pgid, 'SIGTERM'); } catch {} }
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline && liveProcessGroupMembers(pgid).length) await delay(100);
    if (liveProcessGroupMembers(pgid).length) { forced = true; try { process.kill(-pgid, 'SIGKILL'); } catch {} }
    for (let i = 0; i < 50 && liveProcessGroupMembers(pgid).length; i++) await delay(100);
    members = liveProcessGroupMembers(pgid);
    return { gone: members.length === 0, forced, remainingPids: members };
  }
  try {
    for (const port of [cfg.port, cfg.backendPort, cfg.policyPort]) await requireFreePort(port);
    if (!cfg.skipBuild) {
      await command('corepack', ['pnpm@11.7.0', 'build'], { env: dshEnv, timeoutMs: 240000, logName: 'main-build.log' });
      await command('corepack', ['pnpm@11.7.0', '--dir', playground, 'build'], { env: dshEnv, timeoutMs: 240000, logName: 'playground-build.log' });
    }
    await command('bash', [join(mainRepo, 'scripts/bootstrap_dsh_profile.sh')], { env: dshEnv, timeoutMs: 180000, logName: 'bootstrap.log' });
    await command('corepack', ['pnpm@11.7.0', 'exec', 'dsh', 'plugin', '--profile', 'unified', 'add', join(mainRepo, 'packages/hr-manipulation'), join(playground, 'packages/platform-g1'), join(playground, 'packages/platform-g1-dsh'), join(playground, 'packages/platform-g1-arena-dsh')], { env: dshEnv, timeoutMs: 180000, logName: 'plugins.log' });
    await command('corepack', ['pnpm@11.7.0', 'exec', 'dsh', '--profile', 'unified', '--patch', patchPath, '--dump-config'], { env: dshEnv, logName: 'profile.log' });
    snapshotHashes = snapshotOgRuntime(ogRoot, join(runDir, 'snapshot'), maintainedOgRuntimeRoot);
    // Import the exact private runtime closure before reserving any GPU memory.
    // This catches missing wire/codec dependencies without starting simulation.
    await command(process.execPath, [join(runDir, 'snapshot/run-in-behavior.mjs'),
      join(runDir, 'snapshot/runtime/preflight_og_runtime.py'), '--snapshot-root', join(runDir, 'snapshot'),
      '--output', join(runDir, 'runtime-cpu-preflight.json')], { timeoutMs: 60000, logName: 'runtime-cpu-preflight.log' });
    const preflight = JSON.parse(readFileSync(join(runDir, 'runtime-cpu-preflight.json'), 'utf8'));
    if (!ogCpuPreflightReady(preflight, join(runDir, 'snapshot'))) throw new Error('Private runtime CPU preflight did not verify this snapshot');
    recordCodeInputs(mainRepo, playground, runDir);
    const installation = JSON.parse(readFileSync(join(ogRoot, 'installation-readiness.json')));
    writePrivateJson(join(runDir, 'omnigibson-inputs.json'), { schema: 'clawspine.og-deployment-inputs.v1',
      launcherSha256: hashFile(fileURLToPath(import.meta.url)), sharedLauncherSha256: hashFile(join(mainRepo, 'scripts/launch_dsh_sim.mjs')),
      runtimeSource: maintainedOgRuntimeRoot, externalInstallationRoot: ogRoot,
      patchSha256: hashFile(patchPath), scene: state.scene, snapshotHashes, installation,
      modelProfileSha256: hashFile(join(mainRepo, 'scripts/ai/profiles/deepseek.yml')),
      nativeSceneKeyCopiedIntoSnapshot: false, taskJudgeMounted: false, adminCredentialInDsh: false }, true);
    const apiKey = process.env.DEEPSEEK_API_KEY || readCredential();
    if ((await docker(['image', 'inspect', '--format', '{{.Id}}', images.policy])).trim() !== images.policy) throw new Error('Pinned GR00T image mismatch');
    const modelDir = realpathSync(process.env.CLAWSPINE_GROOT_MODEL_DIR || join(homedir(), '.cache/clawspine/vla/models/groot-n1.6-g1-loco'));
    if (/[\r\n,]/.test(modelDir)) throw new Error('Unsupported model mount path');
    await verifyModel(modelDir);
    save({ stage: 'profile-ready', bootstrapped: true, gpuFreeMiBBeforePolicy: await capacity(24000) });
    const policyName = runId + '-policy'; containers.push(policyName);
    await docker(['run', '--detach', '--pull', 'never', '--name', policyName, '--network', 'host', '--device', 'nvidia.com/gpu=0', '--shm-size', '8g',
      '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges', '--label', 'org.clawspine.omnigibson.run=' + runId,
      '--env', 'ACCEPT_EULA=Y', '--env', 'PRIVACY_CONSENT=N', '--env', 'OMNI_KIT_ALLOW_ROOT=1', '--env', 'PYTHONUNBUFFERED=1', '--env', 'WANDB_MODE=disabled',
      '--env', 'HF_HUB_OFFLINE=1', '--env', 'TRANSFORMERS_OFFLINE=1', '--mount', 'type=bind,src=' + modelDir + ',dst=/models/isaaclab_arena/locomanipulation_tutorial/checkpoint-20000,readonly',
      images.policy, '-m', 'isaaclab_arena.remote_policy.remote_policy_server_runner', '--host', '127.0.0.1', '--port', String(cfg.policyPort),
      '--policy_type', 'isaaclab_arena_gr00t.policy.gr00t_remote_policy.Gr00tRemoteServerSidePolicy', '--policy_config_yaml_path', 'isaaclab_arena_gr00t/policy/config/g1_locomanip_gr00t_closedloop_config.yaml', '--policy_device', 'cuda'], { logName: 'containers.log' });
    save({ stage: 'policy-loading', containers: [...containers] });
    const policyRunning = async () => (await docker(['inspect', '--format', '{{.State.Running}}', policyName])).trim() === 'true';
    const nativeProbe = "import sys,zmq\nfrom isaaclab_arena.remote_policy.message_serializer import MessageSerializer\nc=zmq.Context();s=c.socket(zmq.REQ);s.setsockopt(zmq.LINGER,0);s.setsockopt(zmq.RCVTIMEO,1500);s.setsockopt(zmq.SNDTIMEO,1500);s.connect('tcp://127.0.0.1:'+sys.argv[1]);s.send(MessageSerializer.to_bytes({'endpoint':'get_init_info','data':{'requested_action_mode':'chunk'}}));r=MessageSerializer.from_bytes(s.recv());assert r.get('status')=='success' and r.get('config',{}).get('action_dim')==50;s.close();c.term();print('native50Dready')";
    await until(async () => { if (!await policyRunning()) throw new Error('Owned policy exited'); try { await docker(['exec', policyName, '/isaac-sim/python.sh', '-c', nativeProbe, String(cfg.policyPort)], { timeoutMs: 10000, logName: 'policy-probe.log' }); return true; } catch { return false; } }, 300000, 'Native GR00T policy');
    save({ stage: 'body-loading', gpuFreeMiBBeforeBody: await capacity(12000) });
    body = service(process.execPath, [join(runDir, 'snapshot/run-in-behavior.mjs'), '--gpu', ...ogBodyArguments(cfg, { runId, robotId, runDir, actorTokenFile, adminTokenFile })],
      { ...environment, CLAWSPINE_OG_GPU_WINDOW: 'granted' }, 'omnigibson');
    save({ bodyPid: body.pid, bodyProcessGroup: body.pid });
    let description;
    await until(async () => { if (!running(body)) throw new Error('Owned OG wrapper exited; see durable logs'); try { description = await api('describe'); return ogBodyReady(description, robotId, cfg.scene); } catch { return false; } }, 900000, 'Real OG G1 and cameras');
    backendReady = true;
    writePrivateJson(join(runDir, 'backend-description.json'), description);
    writePrivateJson(join(runDir, 'backend-media-readiness.json'), await verifyOgMediaAndAuth('http://127.0.0.1:' + cfg.backendPort,
      actorToken, readFileSync(adminTokenFile, 'utf8').trim()));
    dsh = service('corepack', ['pnpm@11.7.0', 'exec', 'dsh', '--profile', 'unified', '--patch', patchPath, '--port', String(cfg.port), '--no-open'], { ...dshEnv, DEEPSEEK_API_KEY: apiKey }, 'dsh');
    save({ stage: 'dsh-starting', dshPid: dsh.pid, dshProcessGroup: dsh.pid });
    await until(async () => {
      if (!running(dsh)) throw new Error('DSH wrapper exited');
      const output = ['dsh.stdout.log', 'dsh.stderr.log'].map(file => existsSync(join(runDir, file)) ? readFileSync(join(runDir, file), 'utf8') : '').join('\n');
      const url = dshWebUrlFromOutput(output); if (!url) return false;
      try { const connection = await connectDshWeb(url); await connection.response.body?.cancel(); save({ webUrl: url }); return true; } catch { return false; }
    }, 120000, 'Native DSH web');
    save({ stage: 'waiting-for-safety-active' });
    const client = await connectArenaDsh(state.webUrl);
    try {
      await until(async () => {
        if (!running(dsh) || !running(body)) throw new Error('Owned service exited');
        const [telemetry, directory] = await Promise.all([client.telemetry(robotId), client.agents()]);
        if (['FAULT', 'ESTOP'].includes(telemetry?.snapshot?.safety?.state)) throw new Error('Core faulted before admission');
        if (!ogSkillsReady(telemetry, directory, robotId)) return false;
        writePrivateJson(join(runDir, 'skills-readiness.json'), { checkedAt: new Date().toISOString(), telemetry, directory, taskExecuted: false });
        return true;
      }, 120000, 'All seven agents and synchronized native Core ACTIVE');
    } finally { client.close(); }
    save({ stage: 'interactive', readyAt: new Date().toISOString() });
    console.log('[ClawSpine OG] Ready at http://127.0.0.1:' + cfg.port + '; authenticated URL is in private run.json. No task submitted.');
    if (hooks.onReady) { await hooks.onReady({ state: { ...state }, signal: stopController.signal }); save({ stage: 'outer-trial-finished' }); stopRequested = true; }
    while (!stopRequested) { if (!running(dsh) || !running(body) || !await policyRunning()) throw new Error('An owned service exited'); await delay(1000); }
  } catch (error) { launchFailed = true; save({ error: redactDshWebTokens(error.message) }); throw error; }
  finally {
    let physicalDrainObserved = null, noExecutionToDrain = false, nativeCancelRequested = false;
    if (state.webUrl && alive(dsh)) {
      try { const client = await connectArenaDsh(state.webUrl); try { await client.cancelMission(robotId); nativeCancelRequested = true; } finally { client.close(); } }
      catch (error) { save({ cancellationError: redactDshWebTokens(error.message) }); }
    }
    if (backendReady) {
      try {
        const deadline = Date.now() + 30000;
        while (true) {
          const observed = await api('observe');
          noExecutionToDrain = observed.execution == null || observed.execution.status === 'idle';
          if (noExecutionToDrain) break;
          physicalDrainObserved = observed.execution.controllerQuiescent === true && observed.execution.resourcesReleased === true;
          if (physicalDrainObserved || Date.now() >= deadline) break;
          await delay(250);
        }
      } catch { physicalDrainObserved = false; }
    }
    const dshStop = await stopGroup(dsh?.pid, 30000);
    const bodyStop = await stopGroup(body?.pid, 30000);
    let containersCleaned = true;
    for (const name of containers.reverse()) {
      try {
        if ((await docker(['inspect', '--format', '{{index .Config.Labels "org.clawspine.omnigibson.run"}}', name])).trim() !== runId) { containersCleaned = false; continue; }
        try { await docker(['logs', name], { logName: name + '.log' }); } catch { /* still stop exact owned container */ }
        await docker(['stop', '--timeout', '20', name], { timeoutMs: 30000, logName: 'cleanup.log' });
        await docker(['rm', name], { logName: 'cleanup.log' });
      } catch { containersCleaned = false; }
    }
    const auxiliary = [];
    for (const pgid of [...groups].filter(id => id !== dsh?.pid && id !== body?.pid)) {
      if (liveProcessGroupMembers(pgid).length) auxiliary.push({ pgid, ...await stopGroup(pgid, 3000) });
    }
    const snapshotsUnchanged = ogSnapshotUnchanged(join(runDir, 'snapshot'), snapshotHashes);
    save({ stage: 'stopped', stoppedAt: new Date().toISOString(), launchFailed,
      cleanup: { nativeCancelRequested, physicalDrainObserved, noExecutionToDrain, dsh: dshStop, body: bodyStop,
        ownedContainersCleaned: containersCleaned, auxiliaryGroups: auxiliary, snapshotsUnchanged } });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.off(signal, stopSignal);
    if (!containersCleaned || !dshStop.gone || dshStop.forced || !bodyStop.gone || bodyStop.forced
      || auxiliary.some(item => !item.gone || item.forced) || physicalDrainObserved === false || !snapshotsUnchanged) process.exitCode = 1;
  }
  return state;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--help')) console.log(usage);
  else Promise.resolve().then(() => launchOmniGibson(parseOgOptions(process.argv.slice(2)))).catch(error => {
    console.error('[ClawSpine OG] ' + redactDshWebTokens(error.message)); process.exitCode = 1;
  });
}
