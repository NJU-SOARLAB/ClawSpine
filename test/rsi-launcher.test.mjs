import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { rsiOptions } from '../scripts/launch_dsh_rsi.mjs';
import { restoreNativeSessionLog } from '../scripts/launch_dsh_sim.mjs';
import { nativeRsiPatch, nativeRobotReady, prepareNativeWorkspace } from '../scripts/rsi/profile.mjs';

test('native RSI defaults to ordinary-session whole-body, Galileo data and port8889', () => {
  const cfg = rsiOptions([]);
  assert.equal(cfg.agentMode, 'native');
  assert.equal(cfg.controlMode, 'whole_body');
  assert.equal(cfg.port, 8889);
  assert.equal(cfg.webAccess, 'lan');
  assert.equal(rsiOptions(['--web-access', 'local']).webAccess, 'local');
  assert.deepEqual(rsiOptions(['--trusted-host', 'robot.lan', '--trusted-host', 'robot.tail.example']).trustedHosts,
    ['robot.lan:8889', 'robot.tail.example:8889']);
  assert.throws(() => rsiOptions(['--web-access', 'local', '--trusted-host', 'robot.lan']));
  assert.equal(cfg.sceneId, 'galileo-single-box');
  assert.match(cfg.sceneConfig, /galileo-single-box\.json$/);
  assert.equal(cfg.spawn, '0,0.18,-0.78,0');
  assert.equal(cfg.observerEye, '-0.5,-4,1.5');
  assert.match(cfg.wholeBodyConfig, /controller-defaults\.json$/);
  assert.equal(rsiOptions(['--spawn', '1,0,0,0']).spawn, '1,0,0,0');
  const resumed = rsiOptions(['--resume-dsh-home', '/tmp/previous-dsh-home', '--resume-session-id', 'a6033bac-e083-4683-aa13-8aeb5bebf732']);
  assert.equal(resumed.resumeSessionId, 'a6033bac-e083-4683-aa13-8aeb5bebf732');
  assert.equal(resumed.resumeDshHome, '/tmp/previous-dsh-home');
  assert.throws(() => rsiOptions(['--resume-dsh-home', '/tmp/previous-dsh-home']));
  assert.throws(() => rsiOptions(['--resume-dsh-home', '/tmp/previous-dsh-home', '--resume-session-id', 'not-a-uuid']));
  assert.throws(() => rsiOptions(['--agent-mode', 'legacy']));
  assert.throws(() => rsiOptions(['--control-mode', 'vla']));
});

test('custom scenes stay environment data with explicit spawn and camera frame', () => {
  const cfg = rsiOptions(['--scene-usd', '/tmp/fixture/room.usd', '--scene-id', 'room',
    '--spawn', '1,0,0,0', '--observer-eye', '1,-4,2', '--observer-target', '1,0,1']);
  assert.equal(cfg.sceneConfig, undefined);
  assert.equal(cfg.sceneId, 'room');
  assert.equal(cfg.agentMode, 'native');
  assert.throws(() => rsiOptions(['--scene-usd', '/tmp/fixture/room.usd']));
});

test('native overlay uses normal DSH tools and no legacy HR or Mission composition', () => {
  const patch = nativeRsiPatch({ runDir: '/tmp/rsi', workspace: '/tmp/workspace', backendPort: 28561, actorTokenFile: '/tmp/actor.token', defaultSessionId: 'fixture-native-session' });
  assert.match(patch, /@clawspine\/dsh-runtime\/native/);
  assert.match(patch, /@clawspine\/platform-g1-arena-dsh\/native/);
  assert.match(patch, /"mode":"both"/);
  assert.match(patch, /gpt-6-astra/);
  assert.match(patch, /"defaultSessionId":"fixture-native-session"/);
  assert.doesNotMatch(patch, /hr-whole-body|mission-agent|mission-operator|dsh-bundle|admin-token|taskJudge/);
});

test('workspace preparation preserves user/model edits and contains only foundation examples', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-rsi-fixture-'));
  try {
    const main = resolve(import.meta.dirname, '..'), playground = resolve(main, 'playground');
    const workspace = join(root, 'workspace'), profile = join(root, 'profile');
    mkdirSync(join(profile, 'node_modules'), { recursive: true });
    prepareNativeWorkspace(main, playground, workspace, profile);
    const rules = readFileSync(join(workspace, 'skills/rules-to-module/SKILL.md'), 'utf8');
    assert.match(rules, /ordinary DSH modules/);
    assert.match(readFileSync(join(workspace, 'ROBOT_CONTEXT.md'), 'utf8'), /not the outside developer/);
    assert.equal(readlinkSync(join(workspace, 'node_modules')), join(profile, 'node_modules'));
    writeFileSync(join(workspace, 'source/whole_body.py'), '# existing model revision\n');
    prepareNativeWorkspace(main, playground, workspace, profile);
    assert.equal(readFileSync(join(workspace, 'source/whole_body.py'), 'utf8'), '# existing model revision\n');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('native readiness uses actual synchronized body telemetry, not a fabricated HR roster', () => {
  const telemetry = { telemetryAvailable: true, snapshot: { robotId: 'g1-sim', synchronized: true, safety: { state: 'ACTIVE' } } };
  assert.equal(nativeRobotReady(telemetry, 'g1-sim'), true);
  assert.equal(nativeRobotReady(telemetry, 'other'), false);
  assert.equal(nativeRobotReady({ ...telemetry, telemetryAvailable: false }, 'g1-sim'), false);
  assert.equal(nativeRobotReady(undefined, 'g1-sim'), false);
});

test('native session restore preserves its content-addressed attachments', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-rsi-resume-fixture-'));
  try {
    const source = join(root, 'source'), target = join(root, 'target');
    const sessionId = 'a6033bac-e083-4683-aa13-8aeb5bebf732', workspaceKey = '--fixture-workspace--';
    const log = Buffer.from('fixture-zstd-session-log'), image = Buffer.from('fixture-image-object');
    const digest = createHash('sha256').update(image).digest('hex');
    mkdirSync(join(source, 'sessions', workspaceKey, sessionId), { recursive: true, mode: 0o700 });
    mkdirSync(join(source, 'attachments/v1/objects', digest.slice(0, 2)), { recursive: true, mode: 0o700 });
    mkdirSync(target, { recursive: true, mode: 0o700 });
    writeFileSync(join(source, 'sessions', workspaceKey, sessionId, 'session.v3.jsonl.zstd'), log);
    writeFileSync(join(source, 'attachments/v1/objects', digest.slice(0, 2), digest), image);
    const restored = restoreNativeSessionLog({ sourceDshHome: source, targetDshHome: target, sessionId });
    assert.deepEqual(restored.attachments, { objectCount: 1, bytes: image.byteLength });
    assert.deepEqual(readFileSync(join(target, 'sessions', workspaceKey, sessionId, 'session.v3.jsonl.zstd')), log);
    assert.deepEqual(readFileSync(join(target, 'attachments/v1/objects', digest.slice(0, 2), digest)), image);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
