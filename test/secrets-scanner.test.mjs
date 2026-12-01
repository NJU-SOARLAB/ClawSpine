import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

async function scan(source) {
  const root = await mkdtemp(join(tmpdir(), 'clawspine-secrets-test-'));
  try {
    const repo = join(root, 'repo');
    await mkdir(join(repo, 'scripts'), { recursive: true });
    await copyFile(new URL('../scripts/check_secrets.sh', import.meta.url), join(repo, 'scripts/check_secrets.sh'));
    await writeFile(join(repo, 'fixture.txt'), source);
    return spawnSync('bash', [join(repo, 'scripts/check_secrets.sh')], { encoding: 'utf8' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('ordinary task identifiers are not credential tokens', async () => {
  const result = await scan('task-bearing-milestone\ntask-initial-settled-arrangement\nask-when-material\n');
  assert.equal(result.status, 0, result.stderr);
});

test('actual prefix-shaped credentials after punctuation, whitespace or quotes remain detected without printing them', async () => {
  const synthetic = ['s', 'k', '-', 'x'.repeat(24)].join('');
  for (const source of [synthetic, 'Bearer ' + synthetic, 'token="' + synthetic + '"', '/' + synthetic, 'Bearer-' + synthetic]) {
    const result = await scan(source);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /fixture\.txt/);
    assert.ok(!(result.stdout + result.stderr).includes(synthetic));
  }
});

test('non-prefix plaintext API assignments and the other credential prefix stay detected', async () => {
  const sources = ['api_' + 'key: ' + 'a'.repeat(24), ['c', 'r', '_', 'b'.repeat(32)].join('')];
  for (const source of sources) {
    const result = await scan(source);
    assert.equal(result.status, 1);
    assert.ok(!(result.stdout + result.stderr).includes(source));
  }
});
