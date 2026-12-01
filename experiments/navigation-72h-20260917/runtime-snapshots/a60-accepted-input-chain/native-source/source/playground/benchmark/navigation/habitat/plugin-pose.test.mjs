import test from 'node:test';
import assert from 'node:assert/strict';
import { HabitatTools } from './plugin.mjs';

const pose = { source: 'estimated_rgbd_orb_pnp_v1', tracking_status: 'tracked', camera_convention: 'optical',
  camera_to_world: [[1, 0, 0, .25], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]], quality: { pnp_inliers: 20 },
  private_true_pose: 'PRIVATE_TRUE_POSE' };
const observation = () => ({ unit_id: 'u', observation_sequence: 1, elapsed_seconds: 8, timestamp_seconds: 100, pose,
  intrinsics: [[32, 0, 16], [0, 32, 16], [0, 0, 1]], depth_intrinsics: [[16, 0, 8], [0, 16, 8], [0, 0, 1]],
  rgb_depth_registered: true, success: true, oracle: 'PRIVATE_ORACLE',
  frames: { rgb: { media_type: 'image/png', data_base64: Buffer.from('fixture-rgb').toString('base64') },
    depth: { media_type: 'image/png', data_base64: Buffer.from('fixture-depth').toString('base64'), encoding: 'depth_mm_u16', meters_per_unit: .001 } } });
const config = { unitId: 'u', actions: ['STOP'], enableEstimatedPose: true, enableMemoryIngest: true, wallSeconds: 10 };
const ctx = () => ({ attachments: { async saveImage() { return { id: 'rgb' }; }, async saveFile() { return { id: 'depth' }; } } });

test('estimated pose projection excludes private fields and invokes memory with capture calibration', async () => {
  const context = ctx(), calls = [];
  context.clawspineNavigationMemory = { async ingestHabitatObservation(observed, options) {
    calls.push({ observed, options }); return { admitted: true, observation_sequence: 1 };
  } };
  const source = observation();
  const tools = new HabitatTools(context, config, { request: async () => source });
  const controller = new AbortController();
  const result = await tools.result('observe', {}, { signal: controller.signal });
  assert.equal(JSON.stringify(result).includes('PRIVATE'), false);
  assert.equal(Object.hasOwn(result.canonical, 'success'), false);
  assert.deepEqual(result.canonical.pose.camera_to_world, pose.camera_to_world);
  assert.equal(result.canonical.memory_ingest.admitted, true);
  assert.equal(calls.length, 1); assert.equal(calls[0].observed, source);
  assert.equal(calls[0].options.timeoutMs, 2000); assert.equal(calls[0].options.signal.aborted, false); assert.ok(Number.isFinite(calls[0].options.deadlineAt));
});

test('navigation status remains readable with estimated pose and memory enabled', async () => {
  const tools = new HabitatTools(ctx(), config, { request: async () => ({ unit_id: 'u', observation_sequence: 1, elapsed_seconds: 8 }) });
  const result = await tools.result('status', {});
  assert.equal(result.canonical.observation_sequence, 1);
  assert.equal(Object.hasOwn(result.canonical, 'pose'), false);
});

test('unavailable memory fails explicitly and true-pose source cannot enter projected output', async () => {
  let source = observation();
  const tools = new HabitatTools(ctx(), config, { request: async () => source });
  await assert.rejects(tools.result('observe', {}), /MEMORY_NOT_READY/);
  source = { ...source, pose: { ...pose, source: 'simulator_true_pose' } };
  await assert.rejects(tools.result('observe', {}), /ESTIMATED_POSE_SOURCE_REQUIRED/);
});

test('tracking loss is exposed as null estimated pose and is passed to memory for explicit gap accounting', async () => {
  const context = ctx(); let seen;
  context.clawspineNavigationMemory = { async ingestHabitatObservation(value) { seen = value; return { admitted: false, reason: 'tracking_lost' }; } };
  const source = { ...observation(), pose: { ...pose, camera_to_world: null, tracking_status: 'lost' } };
  const result = await new HabitatTools(context, config, { request: async () => source }).result('observe', {});
  assert.equal(result.canonical.pose.camera_to_world, null);
  assert.equal(result.canonical.memory_ingest.admitted, false);
  assert.equal(seen.pose.tracking_status, 'lost');
});
