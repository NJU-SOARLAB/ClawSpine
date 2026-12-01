#!/usr/bin/env node
/** Read-only source/license integrity audit; no simulator/environment imports. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'promotion-manifest.json')));
assert.equal(manifest.deploymentStatus, 'promotion-candidate-not-active-deployment');
assert.equal(manifest.promotionGpuTested, false);
assert.equal(manifest.currentPrivateLauncherChanged, false);
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const knownChanges = new Set(['runtime/probe_og_scene.py', 'runtime/test_probe_configuration.py']);
const hashes = new Map();
for (const row of manifest.files) {
  assert.ok(!row.path.startsWith('/') && !row.path.split('/').includes('..'));
  const path = join(root, row.path), stat = lstatSync(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink(), row.path);
  assert.equal(stat.size, row.bytes, row.path);
  assert.equal(sha(path), row.promotedSha256, row.path);
  if (knownChanges.has(row.path)) assert.equal(row.status, 'promotion-only-change');
  else { assert.equal(row.status, 'byte-identical'); assert.equal(row.sourceSha256, row.promotedSha256); }
  hashes.set(row.path, row.promotedSha256);
}
assert.equal(hashes.size, 52);
for (const group of ['g1-adapter', 'arena-policy-client']) {
  const upstream = JSON.parse(readFileSync(join(root, group, 'source-manifest.json')));
  assert.equal(upstream.arenaRevision, 'aad4f25f44cc439c363c2b60f1fd170dfd10d2a5');
  for (const row of upstream.files) assert.equal(sha(join(root, group, row.vendored)), row.vendoredSha256, row.vendored);
  assert.ok(readFileSync(join(root, group, 'LICENSE-ARENA.md'), 'utf8').includes('Apache License'));
}
assert.ok(readFileSync(join(root, 'g1-adapter/LICENSE-ISAACLAB.txt'), 'utf8').length > 1000);
let sourceBytes = 0;
function walk(path) {
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    assert.ok(!entry.isSymbolicLink(), 'No links to external private data: ' + entry.name);
    assert.notEqual(entry.name, '__pycache__');
    assert.ok(!/\.(onnx|safetensors|usd[ac]?|pt|npy|png|jpe?g|key|token|pyc)$/i.test(entry.name), 'External/binary artifact included: ' + entry.name);
    const child = join(path, entry.name);
    if (entry.isDirectory()) walk(child); else sourceBytes += lstatSync(child).size;
  }
}
walk(root);
assert.ok(sourceBytes < 1024 * 1024, 'Promotion unexpectedly exceeds a small source-only closure');
console.log(JSON.stringify({ schema: 'clawspine.og-promotion-integrity.v1', filesVerified: hashes.size,
  sourceBytes, upstreamManifestsVerified: 2, promotionOnlyChanges: [...knownChanges],
  noExternalAssetsOrCredentials: true, simulatorStarted: false, activeDeploymentChanged: false,
  gpuValidationClaimed: false }, null, 2));
