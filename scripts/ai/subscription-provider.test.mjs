import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  SUBSCRIPTION_PROVIDER_PIN, subscriptionAuthPath, inspectSubscriptionAuthHome, attachSubscriptionStore,
  makeSubscriptionLoginOverlay, makeSubscriptionOverlay,
} from './subscription-provider.mjs';

const { parse: parseOverlay } = createRequire(new URL('../../packages/dsh-bundle/package.json', import.meta.url))('yaml');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-subscription-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('pins V1ki plugin and existing DSH ABI without a provider alias', () => {
  assert.equal(SUBSCRIPTION_PROVIDER_PIN.packageSpec, 'dsh-plugin-subscriptions@0.9.0');
  assert.equal(SUBSCRIPTION_PROVIDER_PIN.dshVersion, '0.1.5-rc.2');
  assert.equal(SUBSCRIPTION_PROVIDER_PIN.provider, 'codex');
  assert.equal(SUBSCRIPTION_PROVIDER_PIN.model, 'gpt-6-astra');
});

test('does not invent authFile support or redirect/copy another app credential', () => {
  assert.equal(subscriptionAuthPath({ dshHome: '/private/dsh' }), '/private/dsh/plugins/subscriptions/auth.json');
  assert.throws(() => subscriptionAuthPath({ dshHome: 'relative' }), /absolute/);
  assert.throws(() => makeSubscriptionOverlay({ dshHome: '/private/dsh', authFile: '/private/another-app/auth.json' }), /no authFile override/);
});

test('metadata check distinguishes file existence from successful login', (t) => {
  const root = fixture(t);
  const missing = inspectSubscriptionAuthHome({ dshHome: root });
  assert.equal(missing.credentialFileAvailable, false);
  mkdirSync(join(root, 'plugins/subscriptions'), { recursive: true, mode: 0o700 });
  chmodSync(join(root, 'plugins'), 0o700);
  // Deliberately not valid JSON: metadata inspection must not parse contents.
  writeFileSync(join(root, 'plugins/subscriptions/auth.json'), 'not a credential or JSON', { mode: 0o600 });
  const present = inspectSubscriptionAuthHome({ dshHome: root });
  assert.equal(present.credentialFileAvailable, true);
  assert.equal(present.authenticated, 'not-checked');
  assert.equal(present.modelAvailable, 'not-checked');
  assert.equal(JSON.stringify(present).includes('not a credential or JSON'), false);
});

test('rejects unsafe credential permissions and symlink storage', (t) => {
  const root = fixture(t);
  mkdirSync(join(root, 'plugins/subscriptions'), { recursive: true, mode: 0o700 });
  chmodSync(join(root, 'plugins'), 0o700);
  const file = join(root, 'plugins/subscriptions/auth.json');
  writeFileSync(file, '{}', { mode: 0o644 });
  assert.equal(inspectSubscriptionAuthHome({ dshHome: root }).credentialFileAvailable, false);
  rmSync(file);
  writeFileSync(join(root, 'other'), '{}', { mode: 0o600 });
  symlinkSync(join(root, 'other'), file);
  assert.equal(inspectSubscriptionAuthHome({ dshHome: root }).credentialFileAvailable, false);
});

test('login overlay enables only codex and never triggers login or invents entitlement', () => {
  const [plugin] = parseOverlay(makeSubscriptionLoginOverlay());
  assert.deepEqual(plugin.config.providers, ['codex']);
  assert.equal(plugin.config.pool.enabled, false);
  assert.equal(plugin.config.rateLimit.wait, false);
  assert.equal(plugin.config.models, undefined);
});

test('GPT roles coexist with unchanged DeepSeek Safety and Maintenance', () => {
  const rows = parseOverlay(makeSubscriptionOverlay());
  const roles = rows.find(row => row.id === 'clawspine-dsh-runtime').config.modelRoles;
  for (const role of ['reasoning', 'vision', 'whole-body']) {
    assert.equal(roles.find(row => row.role === role).provider, 'codex');
    assert.equal(roles.find(row => row.role === role).model, 'gpt-6-astra');
  }
  for (const role of ['fast-safety', 'maintenance']) {
    assert.equal(roles.find(row => row.role === role).provider, 'deepseek-official');
    assert.equal(roles.find(row => row.role === role).model, 'deepseek-flash');
  }
  assert.equal(rows.some(row => row.id === 'llm-deepseek'), false);
  assert.equal(JSON.stringify(rows).includes('auth.json'), false);
});

test('explicit pluginRoot must retain reviewed identity', (t) => {
  const root = fixture(t);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'dsh-plugin-subscriptions', version: '0.9.0' }));
  assert.equal(parseOverlay(makeSubscriptionLoginOverlay({ pluginRoot: root }))[0].name, join(root, 'lib/index.js'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'unreviewed', version: '0.9.0' }));
  assert.throws(() => makeSubscriptionLoginOverlay({ pluginRoot: root }), /reviewed pin/);
});

test('shares only the original private provider directory and survives atomic credential rename', (t) => {
  const root = fixture(t);
  const source = join(root, 'login-home');
  const target = join(root, 'run-home');
  mkdirSync(join(source, 'plugins/subscriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, 'plugins/subscriptions/auth.json'), 'not parsed', { mode: 0o600 });
  const receipt = attachSubscriptionStore({ dshHome: target, sourceDshHome: source });
  assert.equal(receipt.credentialCopied, false);
  assert.equal(receipt.sharesDshSessions, false);
  assert.equal(receipt.requiresSingleHostWriter, true);
  assert.deepEqual(attachSubscriptionStore({ dshHome: target, sourceDshHome: source }), receipt);
  // Store is linked as a directory, not as an auth-file symlink. The original
  // function deliberately does not open/read token contents to establish this.
  assert.equal(inspectSubscriptionAuthHome({ dshHome: target }).entries[2].kind, 'symlink');
  assert.equal(inspectSubscriptionAuthHome({ dshHome: target }).entries[3].kind, 'file');
  writeFileSync(join(source, 'plugins/subscriptions/auth.tmp'), 'new fixture', { mode: 0o600 });
  renameSync(join(source, 'plugins/subscriptions/auth.tmp'), join(source, 'plugins/subscriptions/auth.json'));
  assert.equal(lstatSync(join(source, 'plugins/subscriptions/auth.json')).ino,
    lstatSync(join(target, 'plugins/subscriptions/auth.json')).ino);
});

test('never overwrites independent per-run OAuth state or widens source directory access', (t) => {
  const root = fixture(t);
  const source = join(root, 'login-home');
  const target = join(root, 'run-home');
  mkdirSync(join(source, 'plugins/subscriptions'), { recursive: true, mode: 0o700 });
  writeFileSync(join(source, 'plugins/subscriptions/auth.json'), '{}', { mode: 0o600 });
  mkdirSync(join(target, 'plugins/subscriptions'), { recursive: true, mode: 0o700 });
  assert.throws(() => attachSubscriptionStore({ dshHome: target, sourceDshHome: source }), /Refusing to replace/);
  chmodSync(source, 0o755);
  assert.throws(() => attachSubscriptionStore({ dshHome: join(root, 'another-run'), sourceDshHome: source }), /missing or unsafe/);
});

test('overlay is directly appendable to existing YAML profile rows', () => {
  const rows = parseOverlay('- id: llm-deepseek\n  disabled: false\n' + makeSubscriptionOverlay());
  assert.equal(rows.length, 5);
  assert.equal(rows[0].id, 'llm-deepseek');
  assert.equal(rows[1].id, 'llm-subscriptions');
  assert.equal(rows[2].insert[0].name, '@clawspine/dsh-runtime/codex-ultra');
});
