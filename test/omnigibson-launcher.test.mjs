import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseOgOptions, ogAgentIds, ogSkillsReady, ogBodyReady, freshOgRunDirectory,
  snapshotOgRuntime, ogSnapshotUnchanged, ogRuntimeFiles, ogBodyArguments, liveProcessGroupMembers, verifyOgMediaAndAuth, ogCpuPreflightReady } from '../scripts/launch_dsh_omnigibson.mjs';
import { makeUnifiedPatch } from '../scripts/launch_dsh_sim.mjs';

test('OG launch uses arbitrary native scene ID with the same robot interface', () => {
  const cfg = parseOgOptions(['--scene', 'Beechwood_0_int', '--spawn', '1,2,0,1.5', '--skip-build']);
  assert.equal(cfg.scene, 'Beechwood_0_int'); assert.equal(cfg.seed, 42); assert.equal(cfg.skipBuild, true);
  assert.equal(parseOgOptions(['--prepare-only']).prepareOnly, true);
  for (const args of [['--scene', '../private'], ['--api-key', 'forbidden'], ['--task-suite', 'oracle.json'],
    ['--scene', 'Rs_int', '--scene', 'other'], ['--port', '28565'], ['--spawn', '0,NaN,0,0'],
    ['--spawn', '0,0,0,90'], ['--seed', '-1'], ['--gpu-wait-seconds', '901']]) assert.throws(() => parseOgOptions(args));
});

test('all seven agents and synchronized ACTIVE Core are required, not just web', () => {
  const telemetry = { telemetryAvailable: true, snapshot: { robotId: 'g1-sim', synchronized: true, safety: { state: 'ACTIVE' } } };
  const directory = { agents: ogAgentIds.map(pluginId => ({ pluginId, robotId: 'g1-sim' })) };
  assert.equal(ogSkillsReady(telemetry, directory, 'g1-sim'), true);
  assert.equal(ogSkillsReady(telemetry, { agents: directory.agents.slice(0, 5) }, 'g1-sim'), false);
  assert.equal(ogSkillsReady({ ...telemetry, snapshot: { ...telemetry.snapshot, safety: { state: 'BOOTING' } } }, directory, 'g1-sim'), false);
  assert.equal(ogSkillsReady(telemetry, directory, 'wrong-robot'), false);
});

test('body requires actual declared 43-joint G1 and both views plus depth', () => {
  const description = { protocol: 'clawspine.unified-sim.v1', robotId: 'g1-sim', embodiment: 'g1_wbc_joint_43dof',
    scene: { id: 'Rs_int' }, jointNames: Array.from({ length: 43 }, (_, i) => 'joint' + i),
    cameraKinds: ['rgb', 'depth', 'third_person'], skills: ['navigate', 'manipulate'], policy: { executionMode: 'live' } };
  assert.equal(ogBodyReady(description, 'g1-sim', 'Rs_int'), true);
  assert.equal(ogBodyReady({ ...description, cameraKinds: ['rgb'] }, 'g1-sim', 'Rs_int'), false);
  assert.equal(ogBodyReady({ ...description, jointNames: Array(43).fill('duplicate') }, 'g1-sim', 'Rs_int'), false);
  assert.equal(ogBodyReady({ ...description, embodiment: 'other-robot' }, 'g1-sim', 'Rs_int'), false);
});

test('fresh owner-only directories preserve previous artifacts', () => {
  const root = mkdtempSync(join(tmpdir(), 'og-fresh-test-'));
  const run = freshOgRunDirectory(join(root, 'new'));
  assert.equal(statSync(run).mode & 0o077, 0);
  writeFileSync(join(run, 'previous-result.json'), '{}');
  assert.throws(() => freshOgRunDirectory(run), /fresh and empty/);
  assert.equal(readFileSync(join(run, 'previous-result.json'), 'utf8'), '{}');
});

test('snapshot contains only simulator-neutral runtime and native dependency closure', () => {
  const root = mkdtempSync(join(tmpdir(), 'og-snapshot-test-')), source = join(root, 'source'), destination = join(root, 'snapshot');
  const inputs = [...ogRuntimeFiles.map(name => 'runtime/' + name), 'g1-adapter/g1_bridge/bridge.py',
    'g1-adapter/g1_bridge/robot-spec.json', 'g1-adapter/assets/stand.onnx',
    'arena-policy-client/arena_policy_client/client.py', 'run-in-behavior.mjs'];
  for (const file of inputs) { mkdirSync(join(source, file, '..'), { recursive: true }); writeFileSync(join(source, file), file); }
  writeFileSync(join(source, 'runtime/old-task-judge.py'), 'not loaded');
  writeFileSync(join(source, 'omnigibson.key'), 'not copied');
  mkdirSync(join(source, 'g1-adapter/g1_bridge/__pycache__'));
  writeFileSync(join(source, 'g1-adapter/g1_bridge/__pycache__/bridge.pyc'), 'not copied');
  const hashes = snapshotOgRuntime(source, destination);
  assert.deepEqual(Object.keys(hashes).sort(), inputs.sort());
  assert.deepEqual(readdirSync(join(destination, 'runtime')).sort(), [...ogRuntimeFiles].sort());
  assert.equal(ogSnapshotUnchanged(destination, hashes), true);
  writeFileSync(join(destination, 'runtime/serve_og_scene.py'), 'changed');
  assert.equal(ogSnapshotUnchanged(destination, hashes), false);
  assert.throws(() => snapshotOgRuntime(source, destination), { code: 'EEXIST' });
});

test('snapshot rejects symlink escapes rather than copying unrelated private data', () => {
  const root = mkdtempSync(join(tmpdir(), 'og-snapshot-link-test-')), source = join(root, 'source');
  mkdirSync(join(source, 'runtime'), { recursive: true });
  const external = join(root, 'private'); writeFileSync(external, 'not a dependency');
  symlinkSync(external, join(source, 'runtime/serve_og_scene.py'));
  assert.throws(() => snapshotOgRuntime(source, join(root, 'snapshot')), /regular files/);
});

test('maintained source is deployed while private assets and environment remain outside Git', () => {
  const root = mkdtempSync(join(tmpdir(), 'og-maintained-snapshot-')), state = join(root, 'state'), code = join(root, 'code'), target = join(root, 'snapshot');
  const put = (base, file, bytes) => { mkdirSync(join(base, file, '..'), { recursive: true }); writeFileSync(join(base, file), bytes); };
  for (const name of ogRuntimeFiles) { put(state, 'runtime/' + name, 'stale private code'); put(code, 'runtime/' + name, 'maintained code'); }
  for (const name of ['g1-adapter/g1_bridge/bridge.py', 'arena-policy-client/arena_policy_client/client.py']) put(code, name, 'maintained native dependency');
  put(state, 'g1-adapter/assets/stand.onnx', 'external weight'); put(state, 'run-in-behavior.mjs', 'private installation wrapper');
  put(code, 'runtime/task-oracle.py', 'not a body dependency'); put(state, 'omnigibson.key', 'not copied');
  const hashes = snapshotOgRuntime(state, target, code);
  assert.equal(readFileSync(join(target, 'runtime/serve_og_scene.py'), 'utf8'), 'maintained code');
  assert.equal(readFileSync(join(target, 'g1-adapter/assets/stand.onnx'), 'utf8'), 'external weight');
  assert.equal(readFileSync(join(target, 'run-in-behavior.mjs'), 'utf8'), 'private installation wrapper');
  assert.ok(!Object.hasOwn(hashes, 'runtime/task-oracle.py'));
  assert.ok(!Object.hasOwn(hashes, 'omnigibson.key'));
});

test('actor and admin credentials are separate; only actor enters unchanged DSH patch', () => {
  const patch = makeUnifiedPatch({ runDir: '/tmp/private-run', actorTokenFile: '/tmp/private-run/actor-auth/actor.token', backendPort: 28565, modelProfile: '# same model route' });
  assert.ok(patch.includes('@clawspine/platform-g1-arena-dsh/unified'));
  assert.ok(!patch.includes('admin-auth')); assert.ok(!patch.includes('Rs_int'));
  const args = ogBodyArguments(parseOgOptions(['--scene', 'Rs_int']), { runId: 'owned', robotId: 'g1-sim', runDir: '/tmp/private-run',
    actorTokenFile: '/tmp/private-run/actor-auth/actor.token', adminTokenFile: '/tmp/private-run/admin-auth/admin.token' });
  assert.ok(args.includes('/tmp/private-run/snapshot/runtime/serve_og_scene.py'));
  assert.ok(args.includes('/tmp/private-run/admin-auth/admin.token'));
  assert.ok(!args.includes('--task')); assert.ok(!args.includes('--api-key'));
});

test('owned process group scanner excludes foreign groups and zombies', () => {
  const root = mkdtempSync(join(tmpdir(), 'og-proc-test-'));
  const fixtures = [['123', 'S', 999], ['124', 'Z', 999], ['125', 'S', 777]];
  for (const [pid, state, pgid] of fixtures) { mkdirSync(join(root, pid)); writeFileSync(join(root, pid, 'stat'), `${pid} (process with spaces) ${state} 10 ${pgid} 1 0`); }
  assert.deepEqual(liveProcessGroupMembers(999, root), [123]);
  assert.throws(() => liveProcessGroupMembers(1, root));
});

test('media readiness actively tests isolated credentials and actual binary formats', async () => {
  const fakeFetch = async (url, options) => {
    const actor = options.headers.authorization === 'Bearer actor', admin = options.headers.authorization === 'Bearer admin';
    const path = new URL(url).pathname, kind = new URL(url).searchParams.get('kind');
    if (path.endsWith('audit-snapshot')) return new Response('{}', { status: admin ? 200 : 401 });
    if (!actor) return new Response('{}', { status: 401 });
    const width = kind === 'third_person' ? 960 : 640, height = kind === 'third_person' ? 540 : 480;
    const bytes = kind === 'depth' ? new Uint8Array(width * height * 4) : Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    return new Response(bytes, { headers: { 'X-Frame-Width': String(width), 'X-Frame-Height': String(height),
      'X-Frame-Encoding': kind === 'depth' ? '32FC1' : 'png', 'X-Frame-Clock-Id': 'test-clock',
      'X-Frame-Clock-Kind': 'linux-monotonic', 'X-Frame-Captured-Monotonic-Ms': '100' } });
  };
  const result = await verifyOgMediaAndAuth('http://127.0.0.1:28565', 'actor', 'admin', fakeFetch);
  assert.equal(result.actorCannotReadAdminAudit, true); assert.equal(result.frames.depth.bytes, 640 * 480 * 4);
  await assert.rejects(verifyOgMediaAndAuth('http://127.0.0.1', 'same', 'same', fakeFetch));
  await assert.rejects(verifyOgMediaAndAuth('http://127.0.0.1', 'actor', 'admin', async () => new Response('{}')), /authentication boundary/);
});

test('negative comma spawn is safely bound for native Python argparse', () => {
  const args = ogBodyArguments(parseOgOptions(['--spawn', '-1.5,0.699999988,0,0']), { runId: 'owned', robotId: 'g1-sim',
    runDir: '/tmp/private-run', actorTokenFile: '/tmp/actor', adminTokenFile: '/tmp/admin' });
  assert.ok(args.includes('--spawn=-1.5,0.699999988,0,0'));
});

test('CPU dependency preflight is snapshot-bound and cannot claim GPU/robot execution', () => {
  const report = { schema: 'clawspine.og-private-runtime-cpu-preflight.v1', accepted: true,
    gpuVisible: false, simulationStarted: false, modelInferencePerformed: false,
    robotControlPerformed: false, networkQueryPerformed: false, snapshotRoot: '/private/snapshot' };
  assert.equal(ogCpuPreflightReady(report, '/private/snapshot'), true);
  assert.equal(ogCpuPreflightReady(report, '/other/snapshot'), false);
  for (const key of ['gpuVisible', 'simulationStarted', 'modelInferencePerformed', 'robotControlPerformed', 'networkQueryPerformed']) {
    assert.equal(ogCpuPreflightReady({ ...report, [key]: true }, '/private/snapshot'), false);
  }
  assert.equal(ogCpuPreflightReady({ ...report, accepted: false }, '/private/snapshot'), false);
  assert.equal(ogCpuPreflightReady({}, '/private/snapshot'), false);
});
