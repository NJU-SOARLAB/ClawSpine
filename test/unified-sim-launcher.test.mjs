import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeUnifiedPatch, parseSimOptions, unifiedSkillsReady, unifiedBodyFiles, snapshotUnifiedBody, snapshotNativeInput } from '../scripts/launch_dsh_sim.mjs';
import { processInvocation } from '../scripts/rsi/process-runtime.mjs';

const args = ['--scene-usd', '/tmp/fixture/scene.usd', '--scene-id', 'arbitrary-room', '--spawn', '1,-1,0,1.5', '--observer-eye', '2,-4,2', '--observer-target', '2,0,1'];
test('unified launcher accepts arbitrary scene data and explicit physical frame without task definitions', () => {
  const cfg = parseSimOptions(args);
  assert.equal(cfg.sceneId, 'arbitrary-room'); assert.equal(cfg.seed, 42); assert.equal(cfg.spawn, '1,-1,0,1.5');
  assert.equal(cfg.controlMode, 'vla');
  assert.equal(cfg.port, 8889);
  for (const addition of [['--task-suite', 'private.json'], ['--api-key', 'forbidden'], ['--scene-id', 'second'], ['--backend-port', '8889'], ['--spawn', '0,0,0,90']]) assert.throws(() => parseSimOptions([...args, ...addition]));
});
test('scene/spawn/camera and port validation rejects malformed frames', () => {
  assert.throws(() => parseSimOptions(args.filter((_, index) => index !== 5 && index !== 4)));
  assert.throws(() => parseSimOptions(args.map(x => x === '1,-1,0,1.5' ? '1,NaN,0,0' : x)));
  assert.throws(() => parseSimOptions([...args, '--seed', '-1']));
  assert.throws(() => parseSimOptions([...args, '--gpu-wait-seconds', '901']));
});
test('profile uses shared existing HRs and actor credential only, not a private scene judge', () => {
  const patch = makeUnifiedPatch({ runDir: '/tmp/private-run', actorTokenFile: '/tmp/private-run/actor-auth/actor.token', backendPort: 28561, modelProfile: '# model route from existing profile' });
  assert.ok(patch.includes('@clawspine/platform-g1-arena-dsh/unified'));
  assert.ok(patch.includes('manipulationOnly: false'));
  assert.ok(!patch.includes('admin-auth'));
  assert.ok(!patch.includes('brown_box'));
  assert.ok(!patch.includes('task-suite'));
});

test('Web availability alone is not unified skill readiness', () => {
  const directory = { agents: ['mission-operator', 'mission-agent', 'hr-navigation', 'hr-manipulation', 'hr-safeguard'].map(pluginId => ({ robotId: 'g1', pluginId })) };
  const telemetry = { telemetryAvailable: true, snapshot: { robotId: 'g1', synchronized: true, safety: { state: 'ACTIVE' } } };
  assert.equal(unifiedSkillsReady(telemetry, directory, 'g1'), true);
  assert.equal(unifiedSkillsReady({ ...telemetry, snapshot: { ...telemetry.snapshot, safety: { state: 'BOOTING' } } }, directory, 'g1'), false);
  assert.equal(unifiedSkillsReady({ ...telemetry, snapshot: { ...telemetry.snapshot, synchronized: false } }, directory, 'g1'), false);
  assert.equal(unifiedSkillsReady(telemetry, { agents: directory.agents.slice(1) }, 'g1'), false);
});

test('body snapshot contains only scene-neutral runtime modules, including bounded direct control', () => {
  const root = mkdtempSync(join(tmpdir(), 'unified-body-snapshot-'));
  const source = join(root, 'source'), destination = join(root, 'snapshot');
  for (const directory of ['docker', 'vla_isaac']) mkdirSync(join(source, directory), { recursive: true });
  for (const file of unifiedBodyFiles) writeFileSync(join(source, file), file);
  writeFileSync(join(source, 'docker/probe_arena_scene.py'), 'old private judge');
  writeFileSync(join(source, 'vla_isaac/episode_audit.py'), 'old private predicates');
  snapshotUnifiedBody(source, destination);
  assert.deepEqual(readdirSync(join(destination, 'docker')).sort(), ['g1_control_primitives.py', 'robot_observations.py', 'scene_configuration.py', 'serve_unified_scene.py', 'sonic_action.py']);
  assert.deepEqual(readdirSync(join(destination, 'vla_isaac')).sort(), ['__init__.py', 'depth_geometry.py', 'reflex_registry.py', 'simulation_settings.py', 'sonic_controller.py', 'stereo_camera.py', 'unified_transport.py', 'whole_body.py']);
  for (const file of unifiedBodyFiles) assert.equal(readFileSync(join(destination, file), 'utf8'), file);
  assert.throws(() => snapshotUnifiedBody(source, destination), { code: 'EEXIST' });
});

test('whole-body control is explicit and leaves VLA disabled, not a fallback', () => {
  const cfg = parseSimOptions([...args, '--control-mode', 'whole_body']);
  assert.equal(cfg.controlMode, 'whole_body');
  assert.equal(parseSimOptions([...args, '--control-mode', 'whole_body', '--whole-body-config', '/tmp/controller.json']).wholeBodyConfig, '/tmp/controller.json');
  assert.throws(() => parseSimOptions([...args, '--whole-body-config', '/tmp/controller.json']));
  assert.throws(() => parseSimOptions([...args, '--control-mode', 'anything']));
  const patch = makeUnifiedPatch({ runDir: '/tmp/private-run', actorTokenFile: '/tmp/private-run/actor-auth/actor.token', backendPort: 28561, controlMode: cfg.controlMode, modelProfile: '# isolated model configuration' });
  assert.ok(patch.includes('@clawspine/hr-whole-body'));
  assert.ok(patch.includes('enableWholeBody: true'));
  assert.ok(patch.includes('enableManipulation: false'));
  assert.ok(!patch.includes('@clawspine/hr-manipulation'));
  assert.throws(() => makeUnifiedPatch({ controlMode: 'unknown' }));
  const telemetry = { telemetryAvailable: true, snapshot: { robotId: 'g1', synchronized: true, safety: { state: 'ACTIVE' } } };
  const directory = { agents: ['mission-operator', 'mission-agent', 'hr-navigation', 'hr-whole-body', 'hr-safeguard'].map(pluginId => ({ robotId: 'g1', pluginId })) };
  assert.equal(unifiedSkillsReady(telemetry, directory, 'g1', 'whole_body'), true);
  assert.equal(unifiedSkillsReady(telemetry, directory, 'g1'), false);
});

test('frozen navigation configuration follows the same body path through Docker and process mappings', () => {
  const root = mkdtempSync(join(tmpdir(), 'navigation-config-snapshot-'));
  const source = join(root, 'controller.json'), snapshot = join(root, 'snapshot');
  mkdirSync(snapshot);
  const contents = JSON.stringify({ minWalkSpeedMps: .20, stopDistanceM: .10, stopHeadingRad: .20, positionToleranceM: .20, headingToleranceRad: .35 });
  writeFileSync(source, contents);
  const cfg = parseSimOptions([...args, '--navigation-config', source]);
  assert.equal(cfg.navigationConfig, source);
  const receipt = snapshotNativeInput(cfg.navigationConfig, join(snapshot, 'navigation-config.json'));
  writeFileSync(source, '{}');
  assert.equal(readFileSync(receipt.path, 'utf8'), contents);
  assert.equal(receipt.sha256.length, 64);
  assert.throws(() => snapshotNativeInput(source, receipt.path), { code: 'EEXIST' });
  const bodyArgs = ['/probe/serve_unified_scene.py', '--navigation-config', '/probe/navigation-config.json'];
  const invocation = processInvocation(['--mount', `type=bind,src=${snapshot},dst=/probe,readonly`], bodyArgs,
    { runDir: root, python: '/runtime/python', environment: {} });
  assert.deepEqual(invocation.args, [join(snapshot, 'serve_unified_scene.py'), '--navigation-config', receipt.path]);
  assert.equal(bodyArgs[2], '/probe/navigation-config.json');
});
