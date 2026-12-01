import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedAssetCache } from '../scripts/rsi/asset-cache.mjs';

test('copies public asset bytes into private cache without shared locks or writes to seed', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-asset-cache-'));
  try {
    const seed = join(root, 'seed'), target = join(root, 'worker');
    mkdirSync(join(seed, 'https'), { recursive: true });
    writeFileSync(join(seed, 'https/fixture.usd'), 'fixture');
    writeFileSync(join(seed, '_cache.json'), '{}'); writeFileSync(join(seed, '_cache.lock'), 'foreign-lock');
    assert.equal(seedAssetCache(target, seed).seeded, true);
    assert.equal(existsSync(join(target, 'ov/client/_cache.lock')), false);
    writeFileSync(join(target, 'ov/client/https/fixture.usd'), 'worker-copy');
    assert.equal(readFileSync(join(seed, 'https/fixture.usd'), 'utf8'), 'fixture');
    assert.throws(() => seedAssetCache(target, seed));
    assert.deepEqual(seedAssetCache(target), { seeded: false });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
