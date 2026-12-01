import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySidecarClient, NavigationMemory } from './memory-plugin.mjs';

const sidecarPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory/sidecar.py');
const makeConfig = state_dir => ({ sidecarPath, state_dir, instance_model: 'qwen3.8-flash', instance_id: 'test-i', episode_id: 'test-e' });

test('real sidecar stdio initializes fixed model and returns empty causal memory without a provider call', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-memory-'));
  const client = new MemorySidecarClient(makeConfig(path.join(root, 'state')));
  try {
    client.start();
    const initialized = await client.request('init', { instance_id: 'test-i', episode_id: 'test-e', instance_model: 'qwen3.8-flash', state_dir: path.join(root, 'state') });
    assert.equal(initialized.identity.language_options.enable_thinking, false);
    assert.deepEqual(initialized.tools.map(t => t.name), ['search_objects', 'search_views', 'inspect_evidence', 'search_timeline']);
    const result = await client.request('query', { tool: 'search_views', arguments: { query: 'chair' } });
    assert.equal(result.status, 'no_causal_snapshot');
    assert.equal((await client.request('status')).provider_request_count, 0);
    await assert.rejects(client.request('init', { instance_id: 'other', episode_id: 'other', instance_model: 'deepseek-v4.1-flash', state_dir: path.join(root, 'other') }), /AlreadyInitialized/);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

test('native tool attaches actual evidence bytes and keeps snapshot/image identities', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-memory-image-'));
  try {
    const frame = path.join(root, 'snapshots/snapshot-000001/evidence/frames/f0.png');
    await mkdir(path.dirname(frame), { recursive: true });
    // Synthetic 1x1 red crop delivered on an 11x11 gray canvas.
    const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAsAAAALCAYAAACprHcmAAAAIklEQVR4nGOsr6//z0AkYCJW4WBX3NDYSILi+noaOYP+igGDRQWSo1TUkwAAAABJRU5ErkJggg==', 'base64');
    await writeFile(frame, bytes);
    const calls = [], definitions = [], attachments = [];
    const fixture = { start() {}, async close() {}, async request(method, params) {
      calls.push({ method, params });
      if (method === 'init') return { identity: { instance_model: 'qwen3.8-flash' }, tools: [
        { name: 'search_views', description: 'Views', input_schema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } }] };
      if (method === 'observe') return { pending_observations: 1 };
      if (method === 'flush') return { pending_observations: 0 };
      return { instance_model: 'qwen3.8-flash', snapshot_version: 1, observation_horizon_seconds: 0,
        image_delivery: [{ relative_path: 'evidence/frames/f0.png', snapshot_version: 1,
          source_width: 1, source_height: 1, width: 11, height: 11, content_box_xyxy: [5, 5, 6, 6], padded: true }],
        packet: { results: [{ frame_id: 'f0', image_path: 'evidence/frames/f0.png' }] },
        images: [{ path: frame, relative_path: 'evidence/frames/f0.png', mime_type: 'image/png' }] };
    } };
    const ctx = { provide(key, value) { this[key] = value; }, tools: { register(definition) { definitions.push(definition); } },
      attachments: { async saveImage(image) { attachments.push(image); return { id: 'saved-image', mediaType: image.mediaType }; } } };
    const memory = new NavigationMemory(ctx, makeConfig(root), fixture);
    await memory.start();
    assert.equal(ctx.clawspineNavigationMemory, memory);
    await memory.observe({ observation_id: 'obs-0' });
    const result = await definitions[0].execute({ query: 'chair' }, { signal: new AbortController().signal });
    assert.deepEqual(calls.map(c => c.method), ['init', 'observe', 'flush', 'query']);
    assert.deepEqual(attachments[0].data, bytes);
    assert.equal(result.canonical.snapshot_version, 1);
    assert.equal(result.canonical.image_sources[0].relative_path, 'evidence/frames/f0.png');
    assert.deepEqual(result.canonical.image_delivery[0].content_box_xyxy, [5, 5, 6, 6]);
    assert.equal(JSON.stringify(result).includes(root), false);
    assert.equal(definitions[0].output.render({}, result).at(-1).type, 'image');
    await memory.query('search_views', { query: 'chair', snapshot_version: 1 });
    assert.equal(calls.at(-1).params.snapshot_version, 1);
    assert.equal(Object.hasOwn(calls.at(-1).params.arguments, 'snapshot_version'), false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('aborting one active request terminates only its private sidecar', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-memory-abort-'));
  const fixture = path.join(root, 'waiting.mjs');
  await writeFile(fixture, 'process.stdin.resume(); setInterval(() => {}, 1000);');
  const client = new MemorySidecarClient({ python: process.execPath, sidecarPath: fixture });
  try {
    client.start();
    const controller = new AbortController();
    const pending = client.request('status', {}, { signal: controller.signal, timeoutMs: 2000 });
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(pending, /MEMORY_REQUEST_CANCELLED/);
    const ended = await client.exit;
    assert.equal(ended.signal, 'SIGTERM');
    await assert.rejects(client.request('status'), /UNAVAILABLE/);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

test('sidecar timeout ends the private process without retrying a request', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-memory-timeout-'));
  const fixture = path.join(root, 'waiting.mjs');
  await writeFile(fixture, 'process.stdin.resume(); setInterval(() => {}, 1000);');
  const client = new MemorySidecarClient({ python: process.execPath, sidecarPath: fixture });
  try {
    client.start();
    await assert.rejects(client.request('status', {}, { timeoutMs: 50 }), /MEMORY_REQUEST_TIMEOUT/);
    await client.exit;
    assert.equal(client.sequence, 1);
  } finally { await client.close(); await rm(root, { recursive: true, force: true }); }
});

test('Habitat ingest preserves calibrated bytes, deduplicates retries and explicitly records tracking loss', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-memory-ingest-'));
  const calls = [];
  const fixture = { start() {}, async close() {}, async request(method, params) {
    calls.push({ method, params });
    if (method === 'init') return { identity: { instance_model: 'qwen3.8-flash' }, tools: [] };
    if (method === 'observe') return { pending_observations: calls.filter(row => row.method === 'observe').length };
    if (method === 'flush') return { pending_observations: 0 };
    return { images: [], packet: { results: [] }, instance_model: 'qwen3.8-flash' };
  } };
  const ctx = { provide(key, value) { this[key] = value; }, tools: { register() {} }, attachments: {} };
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const observation = { unit_id: 'u', observation_sequence: 0, timestamp_seconds: 123,
    rgb_depth_registered: true, intrinsics: [[32, 0, 16], [0, 32, 16], [0, 0, 1]],
    depth_intrinsics: [[16, 0, 8], [0, 16, 8], [0, 0, 1]],
    pose: { source: 'estimated_rgbd_orb_pnp_v1', camera_convention: 'optical', tracking_status: 'initialized',
      camera_to_world: [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]] },
    frames: { rgb: { media_type: 'image/png', data_base64: data },
      depth: { media_type: 'image/png', data_base64: data, encoding: 'depth_mm_u16', meters_per_unit: .001 } } };
  try {
    const memory = new NavigationMemory(ctx, { ...makeConfig(root), habitat_unit_id: 'u' }, fixture);
    await memory.start();
    const first = await memory.ingestHabitatObservation(observation);
    assert.equal(first.admitted, true);
    assert.deepEqual(await readFile(calls.at(-1).params.rgb_path), Buffer.from(data, 'base64'));
    assert.deepEqual(calls.at(-1).params.depth_intrinsics, observation.depth_intrinsics);
    assert.equal((await memory.ingestHabitatObservation(observation)).duplicate, true);
    assert.equal(calls.filter(row => row.method === 'observe').length, 1);
    await assert.rejects(memory.ingestHabitatObservation({ ...observation, timestamp_seconds: 124 }), /CONFLICT/);
    const lost = { ...observation, observation_sequence: 1, timestamp_seconds: 124,
      pose: { ...observation.pose, tracking_status: 'lost', camera_to_world: null } };
    assert.equal((await memory.ingestHabitatObservation(lost)).admitted, false);
    assert.equal(memory.currentPosition, undefined);
    assert.equal(calls.filter(row => row.method === 'observe').length, 1);
    await memory.query('search_views', { query: 'chair' });
    assert.equal(Object.hasOwn(calls.at(-1).params, 'current_position'), false);
    const rows = (await readFile(path.join(root, 'observation_ingest.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(rows.length, 2);
    assert.equal(rows[1].reason, 'rgbd_tracking_lost_no_pose_fabricated');
    await assert.rejects(memory.ingestHabitatObservation({ ...lost, unit_id: 'another' }), /EPISODE_MISMATCH/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('Habitat ingest refuses true pose and unregistered depth before any sidecar observation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'native-memory-pose-'));
  const calls = [];
  const fixture = { start() {}, async close() {}, async request(method) {
    calls.push(method);
    return { identity: { instance_model: 'qwen3.8-flash' }, tools: [] };
  } };
  try {
    const memory = new NavigationMemory({ provide() {}, tools: { register() {} } }, makeConfig(root), fixture);
    await memory.start();
    const observation = { unit_id: 'u', observation_sequence: 0, timestamp_seconds: 1,
      pose: { source: 'simulator_true_pose', camera_convention: 'optical', camera_to_world: [] } };
    await assert.rejects(memory.ingestHabitatObservation(observation), /UNADMITTED_HABITAT_POSE_SOURCE/);
    await assert.rejects(memory.ingestHabitatObservation({ ...observation, pose: { ...observation.pose,
      source: 'estimated_rgbd_orb_pnp_v1', tracking_status: 'initialized' } }), /REGISTRATION_REQUIRED/);
    assert.deepEqual(calls, ['init']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
