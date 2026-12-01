import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { materializeLfs } from './materialize_lfs.mjs';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'clawspine-lfs-fixture-'));
  const source = join(root, 'source');
  const context = join(root, 'context');
  await mkdir(source); await mkdir(context);
  const payload = Buffer.from('verified WBC binary bytes\0'.repeat(100));
  const digest = createHash('sha256').update(payload).digest('hex');
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${digest}\nsize ${payload.length}\n`;
  await writeFile(join(source, 'policy.onnx'), pointer);
  await writeFile(join(source, 'ordinary.txt'), 'ordinary committed text\n');
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=LFS Test', '-c', 'user.email=local-test@invalid', '-C', source, ...args], { stdio: 'pipe' });
  git('init', '--quiet'); git('add', 'policy.onnx', 'ordinary.txt'); git('commit', '-qm', 'fixture');
  await writeFile(join(context, 'policy.onnx'), pointer);
  await writeFile(join(context, 'ordinary.txt'), 'ordinary committed text\n');
  await writeFile(join(source, 'policy.onnx'), payload);
  return { source, context, payload, pointer, digest, git };
}

test('materializes only the verified committed LFS payload, not untracked files', async () => {
  const data = await fixture();
  await writeFile(join(data.source, 'untracked-secret.env'), 'must-not-be-exported');
  const result = await materializeLfs({ sourceDir: data.source, contextDir: data.context });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].sha256, data.digest);
  assert.deepEqual(await readFile(join(data.context, 'policy.onnx')), data.payload);
  await assert.rejects(readFile(join(data.context, 'untracked-secret.env')), { code: 'ENOENT' });
});

test('refuses missing/smudged-pointer payload and leaves archive pointer untouched', async () => {
  const data = await fixture();
  await writeFile(join(data.source, 'policy.onnx'), data.pointer);
  await assert.rejects(materializeLfs({ sourceDir: data.source, contextDir: data.context }), /wrong size/);
  assert.equal(await readFile(join(data.context, 'policy.onnx'), 'utf8'), data.pointer);
});

test('refuses same-size corrupted payload', async () => {
  const data = await fixture();
  await writeFile(join(data.source, 'policy.onnx'), Buffer.alloc(data.payload.length));
  await assert.rejects(materializeLfs({ sourceDir: data.source, contextDir: data.context }), /SHA-256 mismatch/);
});

test('refuses an altered archive pointer even if the payload matches its new digest', async () => {
  const data = await fixture();
  const replacement = Buffer.alloc(data.payload.length);
  const changed = data.pointer.replace(data.digest, createHash('sha256').update(replacement).digest('hex'));
  await writeFile(join(data.context, 'policy.onnx'), changed);
  await writeFile(join(data.source, 'policy.onnx'), replacement);
  await assert.rejects(materializeLfs({ sourceDir: data.source, contextDir: data.context }), /SHA-256 mismatch/);
});

test('verifies and counts already-smudged Git archive entries', async () => {
  const data = await fixture();
  await writeFile(join(data.context, 'policy.onnx'), data.payload);
  const result = await materializeLfs({ sourceDir: data.source, contextDir: data.context });
  assert.equal(result.files.length, 1);
  assert.equal(result.totalBytes, data.payload.length);
});

test('rejects corrupted already-smudged archive entries', async () => {
  const data = await fixture();
  await writeFile(join(data.context, 'policy.onnx'), Buffer.alloc(data.payload.length));
  await assert.rejects(materializeLfs({ sourceDir: data.source, contextDir: data.context }), /pinned Git blob/);
});

test('refuses overwriting the original source checkout', async () => {
  const data = await fixture();
  await assert.rejects(materializeLfs({ sourceDir: data.source, contextDir: data.source }), /source checkout/);
});

test('never follows an archive symlink', async () => {
  const data = await fixture();
  const maliciousContext = await mkdtemp(join(tmpdir(), 'clawspine-lfs-symlink-'));
  await symlink(join(data.source, 'policy.onnx'), join(maliciousContext, 'policy.onnx'));
  await assert.rejects(materializeLfs({ sourceDir: data.source, contextDir: maliciousContext }), /entry type/);
});
