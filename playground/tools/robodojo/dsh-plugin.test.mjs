import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { RoboDojoClient, RoboDojoPlatform, ROBOT_GUIDANCE, decodeCamera, validateActions } from './dsh-plugin.mjs';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aL1UAAAAASUVORK5CYII=';
const action = () => ({ left_arm_joint_state: [0, 0, 0, 0, 0, 0], right_arm_joint_state: [0, 0, 0, 0, 0, 0], left_ee_joint_state: [1], right_ee_joint_state: [1] });
function fixture(request) {
  const attachments = [], calls = [], agent = { id: 'native-test-session' }, controller = new AbortController();
  const settings = { observations: { rgb: true, joints: true } };
  const ctx = { attachments: { saveImage: async image => { attachments.push(image); return { id: 'actual-attachment', mediaType: image.mediaType, name: image.name }; } },
    clawspineRobot: { config: { robotId: 'dual-x5-dojo' }, getSettings: () => settings,
      requireCaller: exec => { exec.signal.throwIfAborted(); assert.equal(exec.agent, agent); },
      invocation: exec => { ctx.clawspineRobot.requireCaller(exec); if (ctx.clawspineRobot.stoppedReason) throw new Error('ROBOT_HUMAN_STOPPED'); } } };
  const client = { requestTimeoutMs: 1000, request: async (...args) => { calls.push(args); return request(...args); } };
  const platform = new RoboDojoPlatform(ctx, { robotId: 'dual-x5-dojo' }, client);
  platform.health = { embodiment: 'dual_x5', ready: true, stopped: false, capabilities: { actionModes: ['joint', 'ee'], maxChunkSize: 250 } };
  const exec = { agent, signal: controller.signal, callId: 'tool-1', rootCallId: 'root-1' };
  return { platform, exec, controller, calls, attachments, settings, ctx };
}

test('client only admits loopback actor endpoints and sends the actor credential without redirects', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'robodojo-dsh-client-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tokenFile = join(directory, 'actor-token'); await writeFile(tokenFile, 'actor-only-token\n');
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ path: request.url, authorization: request.headers.authorization });
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ embodiment: 'dual_x5' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const client = new RoboDojoClient(`http://127.0.0.1:${server.address().port}`, tokenFile);
  assert.deepEqual(await client.request('/health'), { embodiment: 'dual_x5' });
  assert.deepEqual(seen, [{ path: '/health', authorization: 'Bearer actor-only-token' }]);
  await assert.rejects(client.request('/evaluate'), /UNKNOWN_PUBLIC_ENDPOINT/);
  for (const url of ['https://127.0.0.1', 'http://example.com', 'http://127.0.0.1/private', 'http://user:password@127.0.0.1']) {
    assert.throws(() => new RoboDojoClient(url, tokenFile), /LOOPBACK/);
  }
  let attempts = 0;
  const failed = new RoboDojoClient('http://127.0.0.1:1', tokenFile, { fetchImpl: async () => { attempts++; throw new Error('connection lost after send'); } });
  await assert.rejects(failed.request('/action', { requestId: 'uncertain', actions: [action()] }), /connection lost/);
  assert.equal(attempts, 1, 'an uncertain physical action is never automatically replayed');
});

test('actions reject nonfinite/mixed modes and invalid normalized protocol data before motion', () => {
  const good = { actions: [action()] };
  assert.deepEqual(validateActions(good, 'joint', 250), good.actions);
  good.actions[0].left_arm_joint_state[0] = Infinity;
  assert.throws(() => validateActions(good, 'joint', 250), /finite/);
  assert.throws(() => validateActions({ actions: [action(), action()] }, 'joint', 1), /maxChunkSize/);
  assert.throws(() => validateActions({ actions: [{ ...action(), left_ee_pose: [0, 0, 0, 1, 0, 0, 0] }] }, 'joint', 250), /fields/);
  assert.throws(() => validateActions({ actions: [{ ...action(), left_ee_joint_state: [-1] }] }, 'joint', 250), /normalized/);
  assert.throws(() => validateActions({ actions: [action()], goal: 'hidden predicate' }, 'joint', 250), /actions/);
});

test('camera uses actual attachment bytes and publishes no image body/evaluator in text', async () => {
  const f = fixture(async path => {
    assert.equal(path, '/observation');
    return { embodiment: 'dual_x5', state: {}, execution: { executedControlCalls: 0 },
      hiddenGoal: 'must never be in the model tool result', images: [{ camera: 'cam_head', mimeType: 'image/png', data: PNG, capturedAtMs: 1234 }] };
  });
  const tool = f.platform.definitions().find(tool => tool.name === 'read_camera');
  const value = await tool.execute({ camera: 'cam_head' }, f.exec);
  assert.equal(f.attachments.length, 1); assert.deepEqual(f.attachments[0].data, Buffer.from(PNG, 'base64'));
  const rendered = tool.output.render({}, value);
  assert.equal(rendered[1].type, 'image'); assert.equal(rendered[1].attachment.id, 'actual-attachment');
  assert.equal(rendered[0].text.includes(PNG), false); assert.equal(rendered[0].text.includes('hiddenGoal'), false);
  assert.deepEqual(value.canonical.cameras, [{ camera: 'cam_head', width: 1, height: 1, capturedAtMs: 1234 }]);
  f.settings.observations.rgb = false;
  await assert.rejects(tool.execute({}, f.exec), /OBSERVATION_DISABLED/);
  assert.equal(f.calls.length, 1, 'disabled camera does not fetch another frame');
  assert.throws(() => decodeCamera({ camera: 'cam_head', mimeType: 'image/png', data: 'secret' }), /INVALID_PNG/);
});

test('completion requires matching request identity and measured resource release', async () => {
  const f = fixture(async (path, body) => {
    assert.equal(path, '/action');
    return { requestId: body.requestId, status: 'completed', executedControlCalls: body.actions.length, resourceReleased: true };
  });
  const result = await f.platform.call('execute_joint_trajectory', { actions: [action()] }, f.exec);
  assert.equal(result.canonical.executedControlCalls, 1); assert.equal(f.platform.active, undefined);
  assert.equal(Object.hasOwn(result.canonical, 'success'), false);
  assert.equal(f.platform.telemetry.getSnapshot('dual-x5-dojo').state.resourceLocks.length, 0);
  f.ctx.clawspineRobot.stoppedReason = 'Human stop';
  await assert.rejects(f.platform.call('execute_joint_trajectory', { actions: [action()] }, f.exec), /HUMAN_STOPPED/);
  assert.equal(f.calls.length, 1);
});

test('cancel waits for a separate measured drain after the native signal expires', async () => {
  let releaseDrain, actionStarted;
  const started = new Promise(resolve => { actionStarted = resolve; });
  const drain = new Promise(resolve => { releaseDrain = resolve; });
  const f = fixture(async (path, body, signal) => {
    if (path === '/action') {
      actionStarted();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('native cancelled')), { once: true }));
    }
    assert.equal(path, '/cancel'); assert.equal(signal, undefined, 'drain must not reuse expired native turn signal');
    await drain; return { requestId: body.requestId, drained: true, resourceReleased: true };
  });
  const invocation = f.platform.call('execute_joint_trajectory', { actions: [action()] }, f.exec);
  await started; f.controller.abort();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(f.platform.active, 'body ownership stays held until drain receipt');
  releaseDrain();
  await assert.rejects(invocation, /native cancelled/);
  assert.equal(f.platform.active, undefined);
  assert.equal(f.calls.filter(([path]) => path === '/cancel').length, 1);
});

test('failed drain retains ownership; later motion is rejected and idle retries measured cleanup', async () => {
  let failDrain = true;
  const f = fixture(async (path, body) => {
    if (path === '/action') throw new Error('uncertain transport');
    assert.equal(path, '/cancel');
    if (failDrain) throw new Error('body still executing');
    return { requestId: body.requestId, drained: true, resourceReleased: true };
  });
  await assert.rejects(f.platform.call('execute_joint_trajectory', { actions: [action()] }, f.exec), /DRAIN_UNCONFIRMED/);
  assert.ok(f.platform.active);
  await assert.rejects(f.platform.call('execute_joint_trajectory', { actions: [action()] }, f.exec), /RESOURCE_NOT_RELEASED/);
  assert.equal(f.calls.filter(([path]) => path === '/action').length, 1);
  failDrain = false;
  const idle = await f.platform.call('idle_robot', {}, f.exec);
  assert.equal(idle.canonical.drained, true); assert.equal(f.platform.active, undefined);
});

test('native human stop requires a measured stop/drain receipt and preserves explicit embodiment', async () => {
  const f = fixture(async path => {
    assert.equal(path, '/stop'); return { stopped: true, drained: false, resourceReleased: false };
  });
  await assert.rejects(f.platform.stop('Human Stop'), /STOP_UNCONFIRMED/);
  assert.match(ROBOT_GUIDANCE, /official RoboDojo dual_x5/);
  assert.match(ROBOT_GUIDANCE, /never environment object pose writes/);
});
