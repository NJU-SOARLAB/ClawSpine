import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { prepareProviderInheritance, providerDshHome } from '../scripts/dsh/provider-inheritance.mjs';
import { nativeRsiPatch } from '../scripts/rsi/profile.mjs';
import { rsiOptions } from '../scripts/launch_dsh_rsi.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-provider-inheritance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceDshHome = join(root, 'source'), targetDshHome = join(root, 'target');
  mkdirSync(sourceDshHome, { mode: 0o700 });
  return { root, sourceDshHome, targetDshHome, env: {}, legacyCredentialFile: join(root, 'absent.env') };
}
const put = (path, value) => writeFileSync(path, value, { mode: 0o600 });
const INLINE_CANARY = ['inline', 'canary', 'secret'].join('-');
const DUMP_CANARY = ['dump', 'canary', 'secret'].join('-');

test('source uses native DSH_HOME rules and supports launcher override/opt-out', () => {
  assert.equal(providerDshHome(undefined, {}, '/fixture/user'), '/fixture/user/.dsh');
  assert.equal(providerDshHome(undefined, { DSH_HOME: '  ' }, '/fixture/user'), '/fixture/user/.dsh');
  assert.equal(providerDshHome(undefined, { DSH_HOME: '~/custom' }, '/fixture/user'), '/fixture/user/custom');
  assert.equal(providerDshHome('/explicit', { DSH_HOME: '/ignored' }), '/explicit');
  assert.equal(rsiOptions(['--provider-dsh-home', '/fixture/dsh']).providerDshHome, '/fixture/dsh');
  assert.equal(rsiOptions(['--no-inherit-providers']).inheritProviders, false);
  assert.throws(() => rsiOptions(['--provider-dsh-home']));
});

test('inherits provider data only, keeps GPT-6 default and native provider routes available', t => {
  const f = fixture(t);
  put(join(f.sourceDshHome, 'settings.yaml'), JSON.stringify({
    'llm-deepseek': { baseURL: 'https://fixture.invalid', apiKeyEnv: 'CUSTOM_MODEL_KEY' },
    'llm-pi-ai': { providers: { anthropic: { apiKeyEnv: 'ANTHROPIC_API_KEY' } } },
    'agent-default-model': { provider: 'deepseek-official', model: 'ignored-selection' },
    clawspine: { privilegedInfo: true }, 'ui-onboarding': { sentinel: true },
  }));
  put(join(f.sourceDshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  CUSTOM_MODEL_KEY: store-canary-secret\n');
  mkdirSync(join(f.sourceDshHome, 'sessions')); put(join(f.sourceDshHome, 'sessions/private'), 'not copied');
  const result = prepareProviderInheritance({ ...f, env: { CUSTOM_MODEL_KEY: 'process-canary-secret', DEEPSEEK_API_KEY: 'deepseek-canary', UNRELATED_TOKEN: 'never-forward' } });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(f.targetDshHome, 'settings.yaml'), 'utf8'))), ['llm-deepseek', 'llm-pi-ai']);
  assert.equal(result.environment.CUSTOM_MODEL_KEY, 'process-canary-secret');
  assert.equal(result.environment.DEEPSEEK_API_KEY, 'deepseek-canary');
  assert.equal(result.environment.UNRELATED_TOKEN, undefined);
  assert.match(result.patch, /\.credentials.yaml/);
  assert.doesNotMatch(JSON.stringify(result.summary) + result.patch, /canary|never-forward/);
  assert.equal(existsSync(join(f.targetDshHome, '.credentials.yaml')), false);
  assert.equal(existsSync(join(f.targetDshHome, 'sessions')), false);
  assert.equal(statSync(join(f.targetDshHome, 'settings.yaml')).mode & 0o777, 0o600);
  const patch = nativeRsiPatch({ runDir: f.root, workspace: f.root, backendPort: 28561, actorTokenFile: '/actor' });
  assert.match(patch, /"id":"llm-deepseek","disabled":false/);
  assert.match(patch, /"id":"web-search-deepseek","disabled":false/);
  assert.match(patch, /"provider":"codex","model":"gpt-6-astra"/);
});

test('literal web-profile provider configuration merges below settings without importing plugins or inline secrets', t => {
  const f = fixture(t); mkdirSync(join(f.sourceDshHome, 'profiles/web'), { recursive: true });
  put(join(f.sourceDshHome, 'profiles/web/cordis.patch.yml'), JSON.stringify([
    { insert: [{ id: 'my-provider', name: '@deepseek-ai/dsh-llm-pi-ai', config: { providers: { custom: {
      api: 'openai-completions', baseURL: 'https://fixture.invalid/v1', apiKey: INLINE_CANARY, models: [{ id: 'fixture-model' }],
    } } } }, { id: 'not-provider', name: 'unreviewed-plugin', config: { secret: 'do-not-copy' } }] },
  ]));
  put(join(f.sourceDshHome, 'settings.yaml'), JSON.stringify({ 'llm-pi-ai': { providers: { custom: { displayName: 'Local Gateway' } } } }));
  const result = prepareProviderInheritance(f);
  const text = readFileSync(join(f.targetDshHome, 'settings.yaml'), 'utf8');
  const provider = JSON.parse(text)['llm-pi-ai'].providers.custom;
  assert.equal(provider.baseURL, 'https://fixture.invalid/v1');
  assert.equal(provider.displayName, 'Local Gateway');
  assert.ok(provider.apiKeyEnv); assert.equal(provider.apiKey, undefined);
  assert.doesNotMatch(text + result.patch + JSON.stringify(result.summary), /inline-canary-secret|unreviewed-plugin|do-not-copy/);
  assert.match(readFileSync(join(f.targetDshHome, '.env'), 'utf8'), /inline-canary-secret/);
});

test('dotenv inheritance is data-only/provider-only and legacy key is lowest user-env fallback', t => {
  const f = fixture(t);
  put(join(f.sourceDshHome, '.env'), 'DEEPSEEK_API_KEY="dotenv-key"\nDEEPSEEK_BASE_URL="https://fixture.invalid"\nUNRELATED_TOKEN="private"\n');
  put(f.legacyCredentialFile, "export DEEPSEEK_API_KEY='" + ['sk', 'legacy', 'fixture', 'value'].join('-') + "'\n");
  const result = prepareProviderInheritance(f);
  assert.deepEqual(result.summary.fallbackEnvironmentNames.sort(), ['DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL']);
  const fallback = readFileSync(join(f.targetDshHome, '.env'), 'utf8');
  assert.match(fallback, /dotenv-key/); assert.doesNotMatch(fallback, /legacy-fixture|UNRELATED/);
  assert.deepEqual(result.environment, {}); // Native user-env remains below managed credentials.
  assert.equal(statSync(join(f.targetDshHome, '.env')).mode & 0o777, 0o600);
});

test('existing instance choices survive; opt-out still permits explicit process provider variables', t => {
  const f = fixture(t); mkdirSync(f.targetDshHome);
  const own = '{"llm-deepseek":{"baseURL":"https://own.invalid"},"clawspine":{"privilegedInfo":false}}\n';
  put(join(f.targetDshHome, 'settings.yaml'), own);
  put(join(f.sourceDshHome, 'settings.yaml'), '{"llm-deepseek":{"baseURL":"https://source.invalid"}}');
  prepareProviderInheritance(f);
  assert.equal(readFileSync(join(f.targetDshHome, 'settings.yaml'), 'utf8'), own);
  const result = prepareProviderInheritance({ ...f, enabled: false, env: { OPENAI_API_KEY: 'explicit-key' } });
  assert.equal(result.patch, ''); assert.equal(result.environment.OPENAI_API_KEY, 'explicit-key');
  assert.deepEqual(result.summary.settingsNamespaces, []);
});

test('malformed settings never echo secret source excerpts and profile expressions are not executed', t => {
  const f = fixture(t);
  put(join(f.sourceDshHome, 'settings.yaml'), 'llm-deepseek: [secret-parser-canary');
  assert.throws(() => prepareProviderInheritance(f), error => !error.message.includes('secret-parser-canary'));
  put(join(f.sourceDshHome, 'settings.yaml'), '{}');
  mkdirSync(join(f.sourceDshHome, 'profiles/web'), { recursive: true });
  put(join(f.sourceDshHome, 'profiles/web/cordis.patch.yml'), '- id: llm-deepseek\n  config: !!js process.exit(7)\n');
  const result = prepareProviderInheritance(f);
  assert.equal(result.summary.profileExpressionsSkipped, true);
  assert.deepEqual(result.summary.literalProfileProviderNamespaces, []);
});

test('pinned native credential host reads shared store with process > store > project > inherited user-env priority', async t => {
  const f = fixture(t);
  const modules = resolve(import.meta.dirname, '../node_modules/.pnpm');
  const entry = readdirSync(modules).find(name => name.startsWith('@deepseek-ai+dsh-credentials-local@0.2.2-rc.5_'));
  const directory = join(modules, entry, 'node_modules/@deepseek-ai/dsh-credentials-local');
  const upstreamRequire = createRequire(join(directory, 'package.json'));
  const { Context } = upstreamRequire('@deepseek-ai/cordis');
  const { createLaunchEnvironmentSnapshot } = upstreamRequire('@deepseek-ai/dsh-launch-environment');
  const { LocalCredentialProvider } = await import(pathToFileURL(join(directory, 'lib/index.js')));
  put(join(f.sourceDshHome, '.credentials.yaml'), 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: store-key\n  OPENAI_API_KEY: shared-openai-key\n');
  const result = prepareProviderInheritance(f);
  const ctx = new Context();
  ctx.provide('launchEnvironment', createLaunchEnvironmentSnapshot([
    { source: 'process', values: { OPENAI_API_KEY: 'explicit-key' } },
    { source: 'project-env', path: '/project/.env', values: { DEEPSEEK_API_KEY: 'project-key', ANTHROPIC_API_KEY: 'project-anthropic' } },
    { source: 'user-env', path: join(f.targetDshHome, '.env'), values: { DEEPSEEK_API_KEY: 'user-key', ANTHROPIC_API_KEY: 'user-anthropic', GROQ_API_KEY: 'user-groq' } },
  ]));
  const fiber = ctx.plugin(LocalCredentialProvider, { path: result.summary.credentialStore, watch: false });
  await fiber.await();
  try {
    assert.deepEqual(await ctx.credentials.resolve('DEEPSEEK_API_KEY'), { value: 'store-key', source: 'file' });
    assert.deepEqual(await ctx.credentials.resolve('OPENAI_API_KEY'), { value: 'explicit-key', source: 'env' });
    assert.deepEqual(await ctx.credentials.resolve('ANTHROPIC_API_KEY'), { value: 'project-anthropic', source: 'project-env' });
    assert.deepEqual(await ctx.credentials.resolve('GROQ_API_KEY'), { value: 'user-groq', source: 'user-env' });
    await ctx.credentials.set('DEEPSEEK_API_KEY', 'saved-through-native-ui');
    assert.match(readFileSync(result.summary.credentialStore, 'utf8'), /saved-through-native-ui/);
    assert.equal(existsSync(join(f.targetDshHome, '.credentials.yaml')), false);
  } finally { await ctx.fiber.dispose(); }
});

test('actual alpha CLI config composition retains the DeepSeek route and never dumps inherited keys', t => {
  const f = fixture(t); mkdirSync(join(f.sourceDshHome, 'profiles/web'), { recursive: true });
  put(join(f.sourceDshHome, 'profiles/web/cordis.patch.yml'), '- id: llm-deepseek\n  config:\n    apiKey: ' + DUMP_CANARY + '\n    baseURL: https://fixture.invalid\n');
  const inherited = prepareProviderInheritance(f);
  const patch = join(f.root, 'provider.patch.yml');
  put(patch, inherited.patch + '- id: llm-deepseek\n  disabled: false\n');
  const result = spawnSync('corepack', ['pnpm@11.7.0', 'exec', 'dsh', '--profile', 'web', '--patch', patch, '--dump-config'], {
    cwd: resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(key))),
      DSH_HOME: f.targetDshHome, PATH: resolve(import.meta.dirname, '../scripts/dsh-bin') + ':' + process.env.PATH },
  });
  assert.equal(result.status, 0, 'DSH alpha config composition must succeed (output withheld)');
  assert.doesNotMatch(result.stdout + result.stderr, /dump-canary-secret/);
  const require = createRequire(new URL('../packages/dsh-bundle/package.json', import.meta.url));
  const rows = require('yaml').parseDocument(result.stdout).toJS();
  const route = rows.find(row => row.id === 'llm-deepseek');
  assert.equal(route.name, '@deepseek-ai/dsh-llm-deepseek'); assert.equal(route.disabled, false);
  assert.equal(rows.find(row => row.id === 'credentials').config.path, inherited.summary.credentialStore);
});
