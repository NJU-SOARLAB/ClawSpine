import test from 'node:test';
import assert from 'node:assert/strict';
import { HabitatTools, HabitatClient } from './plugin.mjs';
import net from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('native output attaches RGB and strips privileged response fields', async () => {
  const saved = [];
  const ctx = { attachments: { saveImage: async x => { saved.push(x); return { id: 'image1' }; } } };
  const tools = new HabitatTools(ctx, { unitId: 'u', actions: ['STOP'] }, { request: async () => ({ unit_id: 'u', observation_sequence: 2, success: true, goal: [1, 2, 3], pose: [4, 5, 6], frames: { rgb: { media_type: 'image/png', data_base64: Buffer.from('test').toString('base64') } } }) });
  const result = await tools.definitions()[0].execute({}, {});
  assert.deepEqual(result.canonical, { unit_id: 'u', observation_sequence: 2 });
  assert.equal(saved.length, 1);
  assert.equal(tools.definitions()[0].output.render({}, result)[1].type, 'image');
});

test('unit mismatch cannot attach another episode image', async () => {
  const tools = new HabitatTools({}, { unitId: 'u', actions: ['STOP'] }, { request: async () => ({ unit_id: 'wrong' }) });
  await assert.rejects(tools.result('observe', {}), /UNIT_MISMATCH/);
});

test('queued cancellation never issues a delayed movement', async () => {
  let release; const wait = new Promise(r => { release = r; }); let calls = 0;
  const tools = new HabitatTools({}, { unitId: 'u', actions: ['STOP'] }, { request: async () => { calls++; await wait; return { unit_id: 'u' }; } });
  const first = tools.serialized('observe', {}, {}); const controller = new AbortController();
  const second = tools.serialized('act', {}, { signal: controller.signal });
  controller.abort(); release(); await first; await assert.rejects(second); assert.equal(calls, 1);
});

test('Unix transport correlates IDs and has a bounded timeout', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'habitat-test-')); const socketPath = path.join(dir, 'body.sock');
  const server = net.createServer(socket => socket.on('data', data => {
    const req = JSON.parse(data); socket.end(JSON.stringify({ id: req.id, result: { unit_id: 'u' } }) + '\n');
  }));
  try {
    await new Promise(r => server.listen(socketPath, r));
    assert.deepEqual(await new HabitatClient({ socketPath, timeoutMs: 1000 }).request('status'), { unit_id: 'u' });
  } finally { await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); }
});

test('depth is preserved as an exact file attachment with metric scale', async () => {
  const bytes = Buffer.from('16-bit-depth-fixture'); let saved;
  const ctx = { attachments: { saveFile: async input => { saved = input; return { id: 'depth-file' }; } } };
  const tools = new HabitatTools(ctx, { unitId: 'u', actions: ['STOP'] }, { request: async () => ({ unit_id: 'u', frames: { depth: { media_type: 'image/png', data_base64: bytes.toString('base64'), encoding: 'depth_mm_u16', meters_per_unit: .001, width: 2, height: 2 } } }) });
  const result = await tools.result('observe', {});
  assert.deepEqual(saved.data, bytes); assert.equal(result.canonical.depth.meters_per_unit, .001);
  assert.deepEqual(result.canonical.depth.file, { id: 'depth-file' }); assert.deepEqual(result.images, []);
});

test('RPC timeout is explicit and never retried automatically', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'habitat-timeout-')); const socketPath = path.join(dir, 'body.sock'); let requests = 0;
  const server = net.createServer(socket => socket.on('data', () => { requests++; }));
  try {
    await new Promise(r => server.listen(socketPath, r));
    await assert.rejects(new HabitatClient({ socketPath, timeoutMs: 30 }).request('act', { invocation_id: 'once' }), /MAY_HAVE_EXECUTED/);
    assert.equal(requests, 1);
  } finally { await new Promise(r => server.close(r)); await rm(dir, { recursive: true, force: true }); }
});
