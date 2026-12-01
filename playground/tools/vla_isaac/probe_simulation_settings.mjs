#!/usr/bin/env node
/** Isolated GPU infrastructure smoke; NO DSH/model queries, skill admissions or task claims. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const image = 'sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33';
const files = ['docker/serve_unified_scene.py', 'docker/g1_control_primitives.py', 'docker/scene_configuration.py', 'docker/robot_observations.py',
  'vla_isaac/__init__.py', 'vla_isaac/unified_transport.py', 'vla_isaac/whole_body.py', 'vla_isaac/reflex_registry.py',
  'vla_isaac/simulation_settings.py', 'vla_isaac/depth_geometry.py', 'vla_isaac/stereo_camera.py'];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
function command(exe, args, timeout = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'pipe'] }); let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.once('error', reject);
    child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve(output) : reject(new Error(`${exe} exit ${code}: ${output.slice(-1800)}`)); });
  });
}
const docker = args => command('sudo', ['-n', 'docker', ...args]);
const mount = (src, dst, writable = false) => ['--mount', `type=bind,src=${src},dst=${dst}${writable ? '' : ',readonly'}`];
const size = path => readdirSync(path, { withFileTypes: true }).reduce((total, item) => total + (item.isDirectory() ? size(join(path, item.name)) : statSync(join(path, item.name)).size), 0);
function requireValue(value, reason) { if (!value) throw new Error(reason); }

/** Independently reproject world points through renderer view + projection. */
function projectionRoundtrip(cloud, deliveredDepth, depthMetadata) {
  const { cameraViewTransform: view, cameraProjection: projection, metersPerSceneUnit: unit } = cloud.calibration;
  const { width, height } = cloud.intrinsics;
  const multiply = (vector, matrix) => [0, 1, 2, 3].map(column => vector.reduce((sum, v, row) => sum + v * matrix[row * 4 + column], 0));
  requireValue(cloud.sourcePixels?.length === cloud.pointCount && cloud.sourceDepthM?.length === cloud.pointCount, 'Native measured ray samples unavailable');
  const sourceRows = new Map(Array.from({ length: depthMetadata.height }, (_, v) => [Math.floor(2 * v * height / (depthMetadata.height * 2)), v]));
  const sourceCols = new Map(Array.from({ length: depthMetadata.width }, (_, u) => [Math.floor(2 * u * width / (depthMetadata.width * 2)), u]));
  let maxPixelError = 0, overlappingDepthSamples = 0;
  for (let index = 0; index < cloud.pointCount; index++) {
    const [u, v] = cloud.sourcePixels[index], depth = cloud.sourceDepthM[index];
    requireValue(Number.isFinite(depth) && depth > 0 && depth <= 100, 'Invalid actual source-depth sample');
    const clip = multiply(multiply([...cloud.points[index].map(x => x / unit), 1], view), projection);
    const projected = [(clip[0] / clip[3] + 1) * width / 2, (1 - clip[1] / clip[3]) * height / 2];
    maxPixelError = Math.max(maxPixelError, Math.hypot(projected[0] - u, projected[1] - v));
    if (sourceCols.has(u) && sourceRows.has(v)) {
      const delivered = deliveredDepth.readFloatLE((sourceRows.get(v) * depthMetadata.width + sourceCols.get(u)) * 4);
      requireValue(Math.abs(delivered - depth) < 1e-5, 'Delivered depth and native source rays disagree');
      overlappingDepthSamples++;
    }
  }
  requireValue(maxPixelError < .03 && overlappingDepthSamples >= 10, `Rendered pixel roundtrip failed: ${cloud.pointCount} points, ${maxPixelError} px, ${overlappingDepthSamples} depth comparisons`);
  return { points: cloud.pointCount, maxPixelError, overlappingDepthSamples, rawRaster: [width, height],
    matrixConvention: 'row-vector OpenGL world-to-view then raw render projection', stageUnitsAppliedOnce: true };
}

async function main() {
  requireValue(process.env.ACCEPT_EULA === 'Y', 'Explicit Isaac EULA authority required');
  const args = process.argv.slice(2);
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    requireValue(['--port', '--output-parent'].includes(args[index]) && args[index + 1] && !options[args[index]], 'Use --port NUMBER and/or --output-parent ABSOLUTE_DIRECTORY');
    options[args[index]] = args[index + 1];
  }
  const port = options['--port'] ? Number(options['--port']) : 28661;
  requireValue(Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== 28561 && port !== 8889, 'Use a separate bounded backend port, not the user service');
  await new Promise((resolve, reject) => { const server = createServer(); server.once('error', reject); server.listen(port, '127.0.0.1', () => server.close(resolve)); });
  process.umask(0o077);
  const parent = options['--output-parent'] ?? join(homedir(), '.local/state/clawspine/simulation-settings-probes');
  requireValue(isAbsolute(parent) && !['/', '/tmp', homedir()].includes(resolve(parent)), 'Use a dedicated absolute output directory');
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, 'probe.')), runId = 'cs-settings-' + randomUUID(), name = runId;
  const privateCache = mkdtempSync('/tmp/clawspine-stereo-cache.');
  for (const part of ['auth', 'output', 'snapshot/docker', 'snapshot/vla_isaac', 'settings', 'workspace']) mkdirSync(join(root, part), { recursive: true });
  for (const file of files) copyFileSync(join(here, file), join(root, 'snapshot', file));
  const actor = randomBytes(32).toString('hex'), admin = randomBytes(32).toString('hex');
  writeFileSync(join(root, 'auth/actor.token'), actor, { mode: 0o600 }); writeFileSync(join(root, 'auth/admin.token'), admin, { mode: 0o600 });
  const settingsPath = join(root, 'settings/native.json'); save(settingsPath, {});
  const result = { schema: 'clawspine.simulation-settings-smoke.v1', runId, root, port, image, status: 'starting',
    scope: 'isolated-GPU-infrastructure-only', dshLaunched: false, modelQueries: 0, robotSkillAdmissions: 0,
    taskSuccessClaimed: false, cleanupVerified: false, checks: {} };
  console.log(JSON.stringify({ root, runId, port })); save(join(root, 'result.json'), result);
  const url = `http://127.0.0.1:${port}/v1/`;
  async function response(path, body, token = actor) {
    return fetch(url + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token,
      ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(5000) });
  }
  async function api(path, body, token) { const res = await response(path, body, token), value = await res.json(); if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(value)}`); return value; }
  async function setFile(patch) {
    save(settingsPath + '.tmp', patch); renameSync(settingsPath + '.tmp', settingsPath);
    await sleep(1600);
    return api('settings');
  }
  let attempted = false, activeStarted;
  try {
    const free = Number((await command('nvidia-smi', ['-i', '0', '--query-gpu=memory.free', '--format=csv,noheader,nounits'])).trim());
    requireValue(free >= 12000, 'Insufficient free GPU; foreign workloads untouched');
    const caches = [...mount(privateCache, '/runtime-cache', true)];
    attempted = true;
    await docker(['run', '--detach', '--pull', 'never', '--name', name, '--network', 'host', '--device', 'nvidia.com/gpu=0', '--shm-size', '4g',
      '--log-driver', 'local', '--log-opt', 'max-size=4m', '--log-opt', 'max-file=2', '--cap-drop', 'ALL', '--cap-add', 'DAC_OVERRIDE', '--security-opt', 'no-new-privileges',
      '--label', 'org.clawspine.settings-probe.run=' + runId, '--env', 'ACCEPT_EULA=Y', '--env', 'PRIVACY_CONSENT=N', '--env', 'OMNI_KIT_ALLOW_ROOT=1',
      '--env', 'XDG_CACHE_HOME=/runtime-cache/xdg',
      '--env', 'PYTHONUNBUFFERED=1', '--env', 'PYTHONPATH=/modules:/workspace', ...mount(join(root, 'snapshot/docker'), '/probe'),
      ...mount(join(root, 'snapshot/vla_isaac'), '/modules/vla_isaac'), ...mount(join(here, 'scenes'), '/scene'), ...mount(join(root, 'auth'), '/auth'),
      ...mount(join(root, 'output'), '/output', true), ...mount(join(root, 'settings'), '/runtime-settings'), ...mount(join(root, 'workspace'), '/agent-workspace', true),
      ...caches, image, '/probe/serve_unified_scene.py', '--scene-config', '/scene/galileo-single-box.json', '--scene-id', 'galileo-single-box',
      '--spawn=0,0.18,-0.78,0', '--observer-eye=-0.5,-4,1.5', '--observer-target=0.2,-0.7,0', '--run-id', runId,
      '--robot-id', 'g1-settings-smoke', '--port', String(port), '--token-file', '/auth/actor.token', '--admin-token-file', '/auth/admin.token',
      '--settings-file', '/runtime-settings/native.json', '--output-dir', '/output', '--control-mode', 'whole_body', '--robot-workspace', '/agent-workspace', '--runtime-cache', '/runtime-cache']);
    const deadline = Date.now() + 300000; let description;
    while (Date.now() < deadline) {
      if (existsSync(join(root, 'output/failure.json'))) throw new Error(JSON.parse(readFileSync(join(root, 'output/failure.json'))).error);
      requireValue((await docker(['inspect', '--format', '{{.State.Running}}', name])).trim() === 'true', 'Owned simulation exited');
      try { description = await api('describe'); break; } catch { /* body booting */ }
      await sleep(2000);
    }
    requireValue(description, 'Five minute body startup deadline exceeded'); activeStarted = Date.now();
    result.description = description; result.checks.settingsDefaults = description.simulationSettings;
    result.frames = [];
    for (const kind of ['rgb', 'depth', 'third_person']) {
      const res = await response('frame?kind=' + kind); requireValue(res.ok, 'Actual frame unavailable: ' + kind);
      const bytes = Buffer.from(await res.arrayBuffer()), width = Number(res.headers.get('x-frame-width')), height = Number(res.headers.get('x-frame-height'));
      const metadata = { kind, width, height, bytes: bytes.length, encoding: res.headers.get('x-frame-encoding') };
      if (kind === 'depth') {
        requireValue(bytes.length === width * height * 4 && metadata.encoding === '32FC1', 'Actual metric depth payload invalid');
        metadata.intrinsics = JSON.parse(res.headers.get('x-frame-intrinsics')); metadata.cameraPose = JSON.parse(res.headers.get('x-frame-camera-pose'));
        requireValue(metadata.intrinsics.fx > 0 && metadata.cameraPose.convention === 'ros-optical', 'Actual camera calibration missing');
      } else requireValue(bytes.subarray(1, 4).toString() === 'PNG', 'Actual RGB PNG invalid');
      writeFileSync(join(root, `measured-${kind}.${kind === 'depth' ? 'f32' : 'png'}`), bytes, { mode: 0o600 }); result.frames.push(metadata);
    }
    const cloud = await api('pointcloud'); requireValue(cloud.pointCount > 0 && cloud.pointCount <= 2400 && cloud.points.every(p => p.every(Number.isFinite)), 'Measured bounded point cloud missing');
    save(join(root, 'measured-pointcloud.json'), cloud); result.checks.pointcloud = { points: cloud.pointCount, frame: cloud.frame, source: cloud.source };
    requireValue(cloud.calibration?.source === 'render-product-CameraParams', 'Actual render-product calibration missing');
    result.checks.cameraCalibration = cloud.calibration;
    const stereo = {};
    for (const eye of ['left', 'right']) {
      const res = await response(`frame?kind=rgb&eye=${eye}&resolution=full`);
      requireValue(res.ok, `Real ${eye} stereo camera unavailable`);
      const bytes = Buffer.from(await res.arrayBuffer()), intrinsics = JSON.parse(res.headers.get('x-frame-intrinsics')),
        pose = JSON.parse(res.headers.get('x-frame-camera-pose'));
      const horizontalFovDeg = Math.atan(intrinsics.width / (2 * intrinsics.fx)) * 360 / Math.PI,
        verticalFovDeg = Math.atan(intrinsics.height / (2 * intrinsics.fy)) * 360 / Math.PI;
      requireValue(bytes.readUInt32BE(16) === 1920 && bytes.readUInt32BE(20) === 1080, `${eye} PNG is not real 1080p`);
      requireValue(Math.abs(horizontalFovDeg - 120) < .1 && Math.abs(verticalFovDeg - 88.50715548) < .1, `${eye} actual render FOV mismatch`);
      stereo[eye] = { intrinsics, sampling: res.headers.get('x-frame-sampling'),
        pose, horizontalFovDeg, verticalFovDeg, eye: res.headers.get('x-frame-eye'),
        sequence: Number(res.headers.get('x-frame-sequence')), sha256: createHash('sha256').update(bytes).digest('hex') };
    }
    requireValue(stereo.left.sequence === stereo.right.sequence, 'Stereo captures have different physics/capture identity');
    const baselineM = Math.hypot(...['x', 'y', 'z'].map(axis => stereo.right.pose.position[axis] - stereo.left.pose.position[axis]));
    requireValue(Math.abs(baselineM - .065) < .0001, 'Actual render viewpoints do not have configured binocular baseline');
    requireValue(stereo.left.sha256 !== stereo.right.sha256, 'Stereo RGB PNGs are byte-identical in this non-flat scene');
    const rgb = result.frames.find(frame => frame.kind === 'rgb'), depthFrame = result.frames.find(frame => frame.kind === 'depth');
    requireValue(rgb.width === 960 && rgb.height === 540 && depthFrame.width === 960 && depthFrame.height === 540, 'Default RGB/depth are not half resolution');
    requireValue(Math.abs(depthFrame.intrinsics.fx * 2 - stereo.left.intrinsics.fx) < 1e-5
      && Math.abs(depthFrame.intrinsics.fy * 2 - stereo.left.intrinsics.fy) < 1e-5, 'Depth/RGB intrinsics do not preserve FOV');
    result.checks.stereo = { ...stereo, baselineM, deliveredRgb: [1920, 1080], defaultRgbAndDepth: [960, 540],
      depthSource: 'actual RTX image-plane distance sampled at half RGB resolution, not stereo matching' };
    result.checks.projectionRoundtrip = projectionRoundtrip(cloud, readFileSync(join(root, 'measured-depth.f32')), depthFrame);
    requireValue(cloud.calibration.physicsMount.available && cloud.calibration.physicsMount.positionErrorM < .03
      && cloud.calibration.physicsMount.orientationErrorRad < .03,
      'Rendered camera pose disagrees with independent live PhysX body-link and fixed camera mount');
    const first = await api('observe'); save(join(root, 'measured-observation.json'), first); await sleep(1600); const frozen = await api('observe');
    requireValue(first.simTimeS === frozen.simTimeS, 'Default agent-paced idle must not step physics'); result.checks.defaultPaused = [first.simTimeS, frozen.simTimeS];
    result.checks.actorCannotGrantSettings = (await response('settings', { privilegedInfo: true })).status === 401;
    requireValue(result.checks.actorCannotGrantSettings, 'Actor self-granted settings unexpectedly');
    result.checks.asyncApplied = (await setFile({ asyncSimulation: true })).settings.asyncSimulation;
    await sleep(5000); const moving = await api('observe');
    requireValue(result.checks.asyncApplied && moving.simTimeS > frozen.simTimeS + .02 && moving.execution === null, 'Async mode did not advance idle real physics');
    result.checks.asyncPhysics = { startSimS: frozen.simTimeS, finalSimS: moving.simTimeS, execution: moving.execution, pose: moving.pose };
    await setFile({ asyncSimulation: false, renderQuality: 'balanced', logging: { lowFrequencyImages: false } });
    const stopped = await api('observe'); await sleep(1600); const stoppedAgain = await api('observe');
    requireValue(stopped.simTimeS === stoppedAgain.simTimeS, 'Switching back to sync did not pause idle physics'); result.checks.returnedToSync = [stopped.simTimeS, stoppedAgain.simTimeS];
    const movedCloud = await api('pointcloud');
    const positionDeltaM = Math.hypot(...['x', 'y', 'z'].map(axis => movedCloud.cameraPose.position[axis] - cloud.cameraPose.position[axis]));
    const orientationDot = ['x', 'y', 'z', 'w'].reduce((sum, axis) => sum + movedCloud.cameraPose.orientation[axis] * cloud.cameraPose.orientation[axis], 0);
    const orientationDeltaRad = 2 * Math.acos(Math.min(1, Math.abs(orientationDot)));
    requireValue(positionDeltaM > .00001 || orientationDeltaRad > .0001, 'Standing physics gave insufficient camera motion to validate live extrinsics');
    requireValue(movedCloud.calibration.physicsMount.available && movedCloud.calibration.physicsMount.positionErrorM < .03
      && movedCloud.calibration.physicsMount.orientationErrorRad < .03,
      'Moved render pose disagrees with independent live PhysX body-link and fixed camera mount');
    result.checks.liveCameraExtrinsics = { positionDeltaM, orientationDeltaRad, before: cloud.cameraPose, after: movedCloud.cameraPose,
      independentPositionErrorM: movedCloud.calibration.physicsMount.positionErrorM,
      independentOrientationErrorRad: movedCloud.calibration.physicsMount.orientationErrorRad, independentSource: movedCloud.calibration.physicsMount.source,
      motionSource: 'existing standing controller, no skill admission' };
    result.checks.renderQuality = await api('settings'); requireValue(result.checks.renderQuality.renderRestartRequired, 'Changed observer resolution must report restart needed');
    const media = join(root, 'output/media'), before = readdirSync(media).filter(f => /\.(png|f32)$/.test(f)).length;
    await sleep(1600); const after = readdirSync(media).filter(f => /\.(png|f32)$/.test(f)).length;
    requireValue(before === after && !readdirSync(media).some(f => f.endsWith('.f32')), 'Disabled full/low-frequency archives grew unexpectedly');
    result.checks.compactSensorArchive = { before, after, depthFiles: 0 };
    await api('settings', { observations: { depth: false } }, admin);
    requireValue((await response('pointcloud')).status === 403, 'Disabled depth still available');
    await api('settings', { privilegedInfo: true }, admin); requireValue((await response('pointcloud')).status === 200, 'Explicit privileged observation did not override channel restriction');
    await api('settings', { privilegedInfo: false, observations: { depth: true } }, admin);
    result.checks.depthPermissions = true;
    result.activeProbeSeconds = (Date.now() - activeStarted) / 1000; requireValue(result.activeProbeSeconds <= 60, 'Infrastructure smoke exceeded active budget');
    result.artifactBytesBeforeLogs = size(root); result.status = 'passed';
  } catch (error) { result.status = 'failed'; result.error = error.message; console.error(error.message); process.exitCode = 1; }
  finally {
    if (attempted) {
      const names = (await docker(['container', 'ls', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}'])).trim().split('\n');
      if (names.includes(name)) {
        requireValue((await docker(['inspect', '--format', '{{index .Config.Labels "org.clawspine.settings-probe.run"}}', name])).trim() === runId, 'Owned probe label mismatch');
        await docker(['stop', '--timeout', '20', name]);
        writeFileSync(join(root, 'simulator.log'), await docker(['logs', '--tail', '3000', name]), { mode: 0o600 }); await docker(['rm', name]);
      }
      result.cleanupVerified = !(await docker(['container', 'ls', '--all', '--filter', 'name=^/' + name + '$', '--format', '{{.Names}}'])).trim();
    }
    if (!attempted || result.cleanupVerified) {
      // Only this mkdtemp-owned cache; container-created files may be root-owned.
      await command('sudo', ['-n', 'chown', '-R', `${process.getuid()}:${process.getgid()}`, privateCache]);
      result.discardedPrivateCacheBytes = size(privateCache); rmSync(privateCache, { recursive: true, force: true });
    }
    result.finishedAt = new Date().toISOString(); result.artifactBytes = size(root); save(join(root, 'result.json'), result);
    console.log(JSON.stringify({ root, status: result.status, cleanupVerified: result.cleanupVerified, activeProbeSeconds: result.activeProbeSeconds }));
  }
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
