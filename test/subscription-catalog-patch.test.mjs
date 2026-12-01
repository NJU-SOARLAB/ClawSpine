import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { applySubscriptionCatalogPatch, CATALOG_PATCH_ID, patchCatalogSource } from '../scripts/ai/subscription-catalog-patch.mjs';

const warning = 'this.options.onWarn?.(`codex model discovery failed; using the built-in catalog (${errorChain(error)})`);';
const original = `if (isDiscoveryAborted(error, signal)) throw error;
if (isMissingOrInvalidCredential(error)) return [];
${warning}
return this.staticModels(provider);`;

test('narrow patch is idempotent and does not author a model or alter auth/cancel guards', () => {
  const patched = patchCatalogSource(original);
  assert.equal(patchCatalogSource(patched), patched);
  assert.ok(patched.indexOf('isMissingOrInvalidCredential') < patched.indexOf('catalog.lastKnown()'));
  assert.ok(patched.indexOf('catalog.lastKnown()') < patched.indexOf('this.staticModels'));
  assert.doesNotMatch(patched, /gpt-6|gpt-5/);
  assert.throws(() => patchCatalogSource('new upstream source'));
  assert.throws(() => patchCatalogSource(original + original));
  assert.throws(() => patchCatalogSource(warning));
});

test('package patch checks both shapes before writing, records hashes and rejects changed identity', t => {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-catalog-patch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'lib/providers'), { recursive: true });
  const manifest = { name: 'dsh-plugin-subscriptions', version: '0.9.0' };
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  writeFileSync(join(root, 'lib/index.js'), original);
  writeFileSync(join(root, 'lib/providers/codex.js'), 'different');
  assert.throws(() => applySubscriptionCatalogPatch(root));
  assert.equal(readFileSync(join(root, 'lib/index.js'), 'utf8'), original);
  writeFileSync(join(root, 'lib/providers/codex.js'), original);
  const receipt = applySubscriptionCatalogPatch(root);
  assert.equal(receipt.patchId, CATALOG_PATCH_ID);
  assert.ok(receipt.files.every(file => file.changed && file.beforeSha256 !== file.afterSha256));
  assert.ok(applySubscriptionCatalogPatch(root).files.every(file => !file.changed));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ ...manifest, version: '0.10.0' }));
  assert.throws(() => applySubscriptionCatalogPatch(root));
  const link = root + '-link';
  symlinkSync(root, link, 'dir');
  t.after(() => rmSync(link));
  assert.throws(() => applySubscriptionCatalogPatch(link), /linked shared store/);
});

// Optional installed-package integration: no auth files, no live network, no DSH/GPU.
// Pass a pinned package directory from an existing profile or a clean installation.
test('real pinned adapter keeps last discovery on failure without freezing future catalog changes', {
  skip: !process.env.CLAWSPINE_SUBSCRIPTIONS_TEST_PACKAGE,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-catalog-adapter-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = process.env.CLAWSPINE_SUBSCRIPTIONS_TEST_PACKAGE;
  cpSync(join(source, 'lib'), join(root, 'lib'), { recursive: true });
  cpSync(join(source, 'package.json'), join(root, 'package.json'));
  // DSH supplies peer modules through its loader in production. The isolated
  // test uses this workspace's pinned alpha peers, never the ambient user's home.
  symlinkSync(resolve(import.meta.dirname, '../node_modules/.pnpm/node_modules'), join(root, 'node_modules'), 'dir');
  applySubscriptionCatalogPatch(root);
  const moduleAdapter = await import(pathToFileURL(join(root, 'lib/providers/codex.js')));
  const moduleErrors = await import(pathToFileURL(join(root, 'lib/providers/common.js')));
  // Also execute the actual bundled entry DSH loads. Only the disposable test
  // copy exposes its internal class; production exports are unchanged.
  const bundlePath = join(root, 'lib/index.js');
  writeFileSync(bundlePath, readFileSync(bundlePath, 'utf8') + '\nexport { CodexAdapter as CatalogTestAdapter, OAuthEndpointError as CatalogTestError };\n');
  const bundle = await import(pathToFileURL(bundlePath));
  for (const [label, CodexAdapter, OAuthEndpointError] of [
    ['module', moduleAdapter.CodexAdapter, moduleErrors.OAuthEndpointError],
    ['bundle', bundle.CatalogTestAdapter, bundle.CatalogTestError],
  ]) await t.test(label, async () => {
  let loggedIn = true;
  const tokens = { defaultAccount: async () => 'fixture', list: async () => loggedIn ? [{ key: 'fixture' }] : [],
    hasSession: async () => loggedIn, session: async () => ({}) };
  const adapter = new CodexAdapter({ tokens, discovery: true, models: [{ id: 'legacy-fallback' }],
    fetchFn: async () => { throw new Error('network must be mocked'); }, clientVersion: '0.153.4' });
  const known = [{ id: 'gpt-6-astra', name: 'GPT-6 Astra', priority: 0, description: 'fixture discovered model' }];
  await adapter.catalog.refresh(async () => known);
  adapter.catalog.ttlMs = 0;
  adapter.fetchCatalog = async () => { throw new Error('temporary network failure'); };
  const fallback = await adapter.listOwnModels('codex', 'fixture');
  assert.deepEqual(fallback.map(model => model.id), ['gpt-6-astra']);
  assert.equal(fallback[0].provider, 'codex');
  assert.equal(fallback[0].priority, 0);
  assert.ok(fallback[0].inputModalities.includes('image'));
  assert.equal((await adapter.discovered('gpt-6-astra', 'fixture')).id, 'gpt-6-astra');
  // A successful replacement remains authoritative, including removal of a model.
  await adapter.catalog.inflight?.catch(() => {});
  adapter.fetchCatalog = async () => [{ id: 'replacement-model', name: 'Replacement' }];
  assert.deepEqual((await adapter.listOwnModels('codex', 'fixture')).map(model => model.id), ['replacement-model']);
  loggedIn = false;
  assert.deepEqual(await adapter.listOwnModels('codex', 'fixture'), []);
  loggedIn = true;
  const cancelled = AbortSignal.abort(new Error('fixture cancellation'));
  adapter.fetchCatalog = async () => { throw cancelled.reason; };
  await assert.rejects(adapter.listOwnModels('codex', 'fixture', cancelled));
  adapter.catalog.invalidate();
  adapter.fetchCatalog = async () => { throw new Error('cold network failure'); };
  assert.deepEqual((await adapter.listOwnModels('codex', 'fixture')).map(model => model.id), ['legacy-fallback']);
  // A failed authentication retry invalidates last-known, retaining upstream fallback semantics.
  await adapter.catalog.refresh(async () => known);
  let authAttempts = 0;
  adapter.fetchCatalog = async () => { authAttempts++; throw new OAuthEndpointError('fixture auth failure', 401); };
  assert.deepEqual((await adapter.listOwnModels('codex', 'fixture')).map(model => model.id), ['legacy-fallback']);
  assert.equal(authAttempts, 2);
  assert.equal(adapter.catalog.lastKnown(), undefined);
  });
});
