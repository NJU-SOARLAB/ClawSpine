import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveDojoModel, snapshotNativePackages } from '../scripts/robodojo/launch-support.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-dojo-launch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o600 });
}

test('inherits native user model and effort without exposing unrelated credentials', t => {
  const home = fixture(t);
  const credentialCanary = ['not', 'returned', 'credential'].join('-');
  put(join(home, 'settings.yaml'), `agent-default-model:\n  provider: deepseek-official\n  model: deepseek-v4-pro\n  reasoningEffort: max\nllm-deepseek:\n  apiKey: ${credentialCanary}\n`);
  const result = resolveDojoModel({}, { DSH_HOME: home });
  assert.deepEqual(result, { selection: { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' }, source: 'dsh-settings' });
  assert.ok(!JSON.stringify(result).includes(credentialCanary));
  assert.deepEqual(resolveDojoModel({ providerDshHome: home }, { DSH_HOME: join(home, 'ignored') }), result);
});

test('CLI fields override settings and a changed provider does not inherit another route', t => {
  const home = fixture(t);
  put(join(home, 'settings.yaml'), JSON.stringify({ 'agent-default-model': { provider: 'deepseek-official', model: 'deepseek-v4-pro', reasoningEffort: 'max' } }));
  assert.deepEqual(resolveDojoModel({ model: 'deepseek-flash', reasoningEffort: 'off' }, { DSH_HOME: home }), {
    selection: { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'off' }, source: 'cli',
  });
  assert.deepEqual(resolveDojoModel({ modelProvider: 'codex' }, { DSH_HOME: home }), {
    selection: { provider: 'codex', model: 'gpt-6-astra', reasoningEffort: 'high' }, source: 'cli',
  });
  assert.deepEqual(resolveDojoModel({}, { DSH_HOME: join(home, 'absent') }), {
    selection: { provider: 'codex', model: 'gpt-6-astra', reasoningEffort: 'high' }, source: 'default',
  });
});

test('settings parsing is inert and errors never expose source excerpts', t => {
  const home = fixture(t);
  put(join(home, 'settings.yaml'), 'agent-default-model: !!js/config process.exit(92)\n');
  assert.throws(() => resolveDojoModel({}, { DSH_HOME: home }), /Cannot read native model settings/);
  put(join(home, 'settings.yaml'), 'llm-deepseek: [private-parser-canary\n');
  assert.throws(() => resolveDojoModel({}, { DSH_HOME: home }), error => !error.message.includes('private-parser-canary'));
  put(join(home, 'settings.yaml'), 'agent-default-model: {provider: fixture, model: valid}\n');
  assert.throws(() => resolveDojoModel({ reasoningEffort: {} }, { DSH_HOME: home }), /Invalid native reasoning effort/);
});

function packageFixture(root) {
  const repo = join(root, 'repository');
  for (const name of ['core', 'dsh-runtime', 'dsh-ui']) {
    put(join(repo, 'packages', name, 'package.json'), JSON.stringify({ name: '@clawspine/' + name, type: 'module', exports: './dist/index.js' }));
    put(join(repo, 'packages', name, 'dist/index.js'), name === 'core'
      ? 'export const identity = {};\n'
      : "export { identity } from '@clawspine/core';\n");
  }
  put(join(repo, 'packages/dsh-ui/dist/runtime.js'), "export { identity } from '@clawspine/dsh-runtime';\n");
  put(join(repo, 'node_modules/.pnpm/external@1/node_modules/external/package.json'), '{"name":"external","version":"1"}');
  for (const name of ['dsh-runtime', 'dsh-ui']) {
    const modules = join(repo, 'packages', name, 'node_modules');
    mkdirSync(join(modules, '@clawspine'), { recursive: true });
    symlinkSync(join(repo, 'packages/core'), join(modules, '@clawspine/core'), 'dir');
    symlinkSync(join(repo, 'node_modules/.pnpm/external@1/node_modules/external'), join(modules, 'external'), 'dir');
  }
  symlinkSync(join(repo, 'packages/dsh-runtime'), join(repo, 'packages/dsh-ui/node_modules/@clawspine/dsh-runtime'), 'dir');
  return repo;
}

test('snapshots retain one frozen core/runtime identity and survive source changes', async t => {
  const root = fixture(t), repo = packageFixture(root);
  const result = snapshotNativePackages(repo, join(root, 'snapshot'));
  assert.equal(result.files.length, 7);
  assert.ok(result.files.every(file => /^[a-f0-9]{64}$/.test(file.sha256) && file.size > 0));
  assert.equal(realpathSync(join(result.paths['dsh-runtime'], 'node_modules/@clawspine/core')), result.paths.core);
  assert.equal(realpathSync(join(result.paths['dsh-ui'], 'node_modules/@clawspine/dsh-runtime')), result.paths['dsh-runtime']);
  assert.equal(realpathSync(join(result.paths['dsh-ui'], 'node_modules/external')), join(repo, 'node_modules/.pnpm/external@1/node_modules/external'));
  assert.ok(result.links.filter(link => link.kind === 'snapshot').every(link => link.target.startsWith(join(root, 'snapshot'))));
  put(join(repo, 'packages/core/dist/index.js'), 'throw new Error("live worktree must not be loaded");\n');
  const core = await import(pathToFileURL(join(result.paths.core, 'dist/index.js')));
  const runtime = await import(pathToFileURL(join(result.paths['dsh-runtime'], 'dist/index.js')));
  const ui = await import(pathToFileURL(join(result.paths['dsh-ui'], 'dist/index.js')));
  const uiRuntime = await import(pathToFileURL(join(result.paths['dsh-ui'], 'dist/runtime.js')));
  assert.equal(core.identity, runtime.identity);
  assert.equal(core.identity, ui.identity);
  assert.equal(core.identity, uiRuntime.identity);
  assert.match(readFileSync(join(result.paths.core, 'dist/index.js'), 'utf8'), /export const identity/);
  assert.throws(() => snapshotNativePackages(repo, join(root, 'snapshot')), /new destination/);
});

test('snapshot refuses an unaccounted first-party dependency', t => {
  const root = fixture(t), repo = packageFixture(root);
  symlinkSync(join(repo, 'packages/core'), join(repo, 'packages/dsh-ui/node_modules/@clawspine/other'), 'dir');
  assert.throws(() => snapshotNativePackages(repo, join(root, 'snapshot')), /Unfrozen first-party dependency/);
});
