import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { nativeRsiPatch, prepareNativeWorkspace } from '../scripts/rsi/profile.mjs';
import { validateEndpoint } from '../basic-skills/plugin.mjs';
import NativeRobotRuntime from '../packages/dsh-runtime/dist/native.js';
import { AgentLoop, AgentRegistry, Context, LlmRuntime, SessionProjectionRegistry,
  SessionStore, SystemPrompt, ToolRuntime, ToolCallId, SessionId } from '../packages/dsh-runtime/dist/compat/agent-loop.js';

const main = resolve(import.meta.dirname, '..');
const runtimeRequire = createRequire(join(main, 'packages/dsh-runtime/package.json'));
const cordisRequire = createRequire(runtimeRequire.resolve('@deepseek-ai/cordis'));
const { Loader } = await import(cordisRequire.resolve('@deepseek-ai/cordis-plugin-loader'));
const { assertSupportedJsonSchema } = await import(runtimeRequire.resolve('@deepseek-ai/dsh-tools'));
const encodedImage = Buffer.from('encoded-image-fixture');
const imageRef = { attachmentId: 'fixture-image', mediaType: 'image/png', bytes: encodedImage.length, width: 1, height: 1 };
const parameters = () => ({ prompt: 'Put the box on the table.', state: Array(32).fill(0),
  images: { base_0_rgb: { tool: 'read_camera', args: { eye: 'left', resolution: 'half' } } } });
const chunk = () => Array.from({ length: 50 }, (_, row) => Array.from({ length: 32 }, (_, col) => (row - col) / 10));

// Real Cordis loader, DSH registry and native nested-call service; only camera
// bytes and policy HTTP are fixtures. No DSH process, model or simulator starts.
async function fixture(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clawspine-basic-skills-'));
  const workspace = join(directory, 'workspace'), profile = join(directory, 'profile');
  await mkdir(join(profile, 'node_modules'), { recursive: true });
  prepareNativeWorkspace(main, join(main, 'playground'), workspace, profile,
    { controller: 'sonic', pi05Endpoint: options.endpoint ?? 'http://127.0.0.1:18505' });
  const ctx = new Context();
  let handle;
  t.after(async () => { await handle?.dispose(); await ctx.fiber.dispose(); await rm(directory, { recursive: true, force: true }); });
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); new AgentRegistry(ctx); new LlmRuntime(ctx);
  new SystemPrompt(ctx, {}); new ToolRuntime(ctx, { mode: 'native' }); new AgentLoop(ctx, { agents: [] });
  const runtime = new NativeRobotRuntime(ctx, { robotId: 'g1-fixture', workspace, environment: 'simulation' });
  await runtime.ready;
  handle = await ctx.agents.create({ sessionId: SessionId('basic-skills-fixture'), meta: { cwd: workspace } });
  const cameraCalls = [], attachmentCalls = [];
  let cameraAllowed = true;
  ctx.provide('attachments', { readImage: async (ref, signal) => {
    attachmentCalls.push({ ref, signal });
    if (options.readImage) return options.readImage(ref, signal);
    signal?.throwIfAborted();
    return { ref, data: encodedImage };
  } });
  for (const name of ['read_camera', 'read_third_person']) ctx.tools.register({
    name, description: 'Measured camera fixture', parameters: { type: 'object', properties: {
      eye: { type: 'string', enum: ['left', 'right'] }, resolution: { type: 'string', enum: ['half', 'full'] },
    }, additionalProperties: false },
    output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute: async (args, exec) => {
      ctx.clawspineRobot.requireCaller(exec); cameraCalls.push({ name, args, signal: exec.signal });
      if (!cameraAllowed) throw new Error('ROBOT_OBSERVATION_DISABLED:rgb');
      return { canonical: { sequence: 7, sensorId: 'ego-left', width: 1, height: 1 }, image: imageRef };
    },
  });
  const loader = new Loader(ctx, { baseUrl: pathToFileURL(profile + '/').href });
  const plugin = await loader.import(join(workspace, 'basic-skills/plugin.mjs'));
  await plugin.apply(ctx);
  let count = 0;
  const invoke = (name, args = {}, signal = new AbortController().signal, agent = handle.agent) => ctx.tools.execute({
    callId: ToolCallId(`basic-skills-${++count}`), name, arguments: args, agent, signal,
  });
  return { directory, workspace, ctx, handle, cameraCalls, attachmentCalls, invoke,
    disableCamera() { cameraAllowed = false; } };
}

test('profile installs an absolute Cordis plugin path and refreshes deployment without replacing generated edits', async t => {
  const f = await fixture(t);
  const rows = nativeRsiPatch({ runDir: f.directory, workspace: f.workspace, backendPort: 28561,
    selection: { provider: 'deepseek', model: 'deepseek-v4.1' } }).trim().split('\n').map(row => JSON.parse(row.slice(2)));
  const entry = rows.flatMap(row => row.insert ?? []).find(row => row.id === 'clawspine-basic-skills');
  assert.equal(entry.name, join(f.workspace, 'basic-skills/plugin.mjs'));
  await writeFile(entry.name, '// preserved generated module\n');
  prepareNativeWorkspace(main, join(main, 'playground'), f.workspace, join(f.directory, 'profile'),
    { controller: 'homie_v2', pi05Endpoint: 'http://127.0.0.1:19505' });
  assert.equal(await readFile(entry.name, 'utf8'), '// preserved generated module\n');
  assert.deepEqual(JSON.parse(await readFile(join(f.workspace, 'basic-skills/deployment.json'), 'utf8')),
    { controller: 'homie_v2', sonic: { configured: false }, pi05: { endpoint: 'http://127.0.0.1:19505' } });
});

test('actual DSH 0.2.2-rc.5 registry accepts both skill schemas and reports deployed controller', async t => {
  const f = await fixture(t);
  for (const name of ['list_basic_skills', 'pi05_infer']) {
    const definition = f.ctx.tools.get(name);
    assert.ok(definition); assertSupportedJsonSchema(definition.parameters); assertSupportedJsonSchema(definition.output.schema);
  }
  const result = await f.invoke('list_basic_skills');
  assert.equal(result.isError, false);
  assert.equal(result.value.deployment.controller, 'sonic');
  assert.equal(f.ctx.tools.get('pi05_infer').isConcurrencySafe({}), false);
  assert.equal(f.ctx.tools.get('list_basic_skills').isConcurrencySafe({}), true);
});

test('inference composes native camera calls, forwards attachment cancellation and preserves the raw policy chunk', async t => {
  const f = await fixture(t), actions = chunk(), requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, init }); return Response.json({ actions, checkpoint: 'pi05_base', normalized: true });
  });
  const result = await f.invoke('pi05_infer', parameters());
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(result.value.shape, [50, 32]); assert.equal(result.value.robotCommandsIssued, 0);
  assert.equal(requests.length, 1); assert.equal(requests[0].url, 'http://127.0.0.1:18505/infer');
  assert.equal(requests[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(requests[0].init.body), { prompt: parameters().prompt,
    state: parameters().state, images: { base_0_rgb: encodedImage.toString('base64') } });
  assert.equal(f.attachmentCalls[0].ref.attachmentId, imageRef.attachmentId);
  assert.ok(f.attachmentCalls[0].signal instanceof AbortSignal);
  const nested = f.handle.agent.session.snapshotEvents().filter(event => event.type === 'tool/ptc-dispatch');
  assert.equal(nested.length, 1);
  assert.deepEqual(JSON.parse(await readFile(result.value.path, 'utf8')).actions, actions);
  assert.equal((await stat(result.value.path)).mode & 0o777, 0o600);
});

test('camera permission denials survive native nested dispatch and never reach policy HTTP', async t => {
  const f = await fixture(t); f.disableCamera();
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  const result = await f.invoke('pi05_infer', parameters());
  assert.equal(result.isError, true); assert.match(result.error.message, /ROBOT_OBSERVATION_DISABLED/);
  assert.equal(fetch.mock.callCount(), 0); assert.equal(f.attachmentCalls.length, 0);
});

test('caller cancellation interrupts pending attachment reads before inference', async t => {
  const controller = new AbortController(); let beginRead;
  const entered = new Promise(resolve => { beginRead = resolve; });
  const f = await fixture(t, { readImage: async (_ref, signal) => {
    assert.ok(signal instanceof AbortSignal); beginRead();
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  } });
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  const pending = f.invoke('pi05_infer', parameters(), controller.signal);
  await entered; controller.abort(new Error('fixture attachment cancelled'));
  const result = await pending;
  assert.equal(result.isError, true); assert.equal(fetch.mock.callCount(), 0);
});

test('caller cancellation reaches the inference fetch and leaves no action output', async t => {
  const f = await fixture(t), controller = new AbortController(); let beginFetch;
  const entered = new Promise(resolve => { beginFetch = resolve; });
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    beginFetch();
    return new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  });
  const pending = f.invoke('pi05_infer', parameters(), controller.signal);
  await entered; controller.abort(new Error('fixture inference cancelled'));
  assert.equal((await pending).isError, true);
  await assert.rejects(stat(join(f.workspace, 'basic-skills/outputs')), { code: 'ENOENT' });
});

test('invalid state, missing images, invalid selectors and forged callers are rejected before inference', async t => {
  const f = await fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not fetch'); });
  for (const args of [
    { ...parameters(), state: [0] }, { ...parameters(), prompt: ' ' }, { ...parameters(), images: {} },
    { ...parameters(), images: { base_0_rgb: { tool: 'read_scene', args: {} } } },
  ]) assert.equal((await f.invoke('pi05_infer', args)).isError, true);
  const forged = { ...f.handle.agent };
  const result = await f.invoke('pi05_infer', parameters(), new AbortController().signal, forged);
  assert.equal(result.isError, true); assert.match(result.error.message, /REQUIRES_LIVE_NATIVE_AGENT/);
  assert.equal(fetch.mock.callCount(), 0); assert.equal(f.cameraCalls.length, 0);
});

test('malformed policy chunks are rejected before publishing an action file', async t => {
  const f = await fixture(t);
  let actions;
  t.mock.method(globalThis, 'fetch', async () => Response.json({ actions }));
  const wrongWidth = chunk(), emptyRow = chunk(), nonnumeric = chunk();
  wrongWidth[23] = Array(31).fill(0); emptyRow[23] = []; nonnumeric[23][11] = null;
  for (actions of [[], [[]], chunk().slice(1), wrongWidth, emptyRow, nonnumeric]) {
    const result = await f.invoke('pi05_infer', parameters());
    assert.equal(result.isError, true, `accepted malformed shape ${JSON.stringify(actions.map(row => row.length))}`);
    assert.match(result.error.message, /PI05_INVALID_ACTION_CHUNK/);
  }
  await assert.rejects(stat(join(f.workspace, 'basic-skills/outputs')), { code: 'ENOENT' });
});

test('policy endpoints only permit clean loopback HTTP origins', () => {
  assert.equal(validateEndpoint('http://127.0.0.1:18505'), 'http://127.0.0.1:18505');
  assert.equal(validateEndpoint('http://[::1]:18505/'), 'http://[::1]:18505');
  for (const value of ['https://localhost:1', 'http://example.com', 'http://user:pass@localhost',
    'http://localhost/path', 'http://localhost/?token=x', 'http://localhost/#fragment']) assert.throws(() => validateEndpoint(value));
});
