import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const pointerPattern = /^version https:\/\/git-lfs.github.com\/spec\/v1\noid sha256:([0-9a-f]{64})\nsize ([0-9]+)\n?$/;

async function sha256(file) {
  const digest = createHash('sha256');
  for await (const block of createReadStream(file)) digest.update(block);
  return digest.digest('hex');
}

/** Replace only committed LFS pointers in a task-owned `git archive` export.
 * This uses Git's immutable pointer blob, not a mutable worktree manifest.
 * Older host git-lfs does not implement `ls-files --json`.
 */
export async function materializeLfs({ sourceDir, contextDir }) {
  const source = await realpath(sourceDir);
  const context = await realpath(contextDir);
  if (source === context || source.startsWith(context + sep)) {
    throw new Error('Build context must not be the source checkout or its parent');
  }
  const records = execFileSync('git', ['-C', source, 'ls-tree', '--full-tree', '-r', '-z', 'HEAD'],
    { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\0').filter(Boolean);
  const entries = records.map((record) => /^(100644|100755) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(record)).filter(Boolean);
  const blobSizes = new Map(execFileSync('git', ['-C', source, 'cat-file', '--batch-check=%(objectname) %(objectsize)'], {
    input: entries.map((entry) => entry[2]).join('\n') + '\n', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  }).trim().split('\n').map((line) => { const [oid, size] = line.split(' '); return [oid, Number(size)]; }));
  const files = [];
  for (const parsed of entries) {
    const [, , blob, relative] = parsed;
    // Inspect the committed blob size, not the archive entry: some Git/LFS
    // versions already smudge exports, and those bytes still need verification.
    if (blobSizes.get(blob) > 1024) continue;
    const destination = resolve(context, relative);
    const original = resolve(source, relative);
    if (!destination.startsWith(context + sep) || !original.startsWith(source + sep)) {
      throw new Error('Committed path escaped its checkout/build context');
    }
    let archivedStat;
    try { archivedStat = await lstat(destination); } catch (error) {
      if (error.code === 'ENOENT') continue; // A Git export-ignore path is not in the context.
      throw error;
    }
    if (!archivedStat.isFile()) throw new Error(`Unexpected archive entry type: ${relative}`);
    const committed = execFileSync('git', ['-C', source, 'cat-file', 'blob', blob], { maxBuffer: 2048 });
    const pointer = pointerPattern.exec(committed.toString('utf8'));
    if (!pointer) continue;
    const [, expectedDigest, sizeText] = pointer;
    const expectedSize = Number(sizeText);
    if (!Number.isSafeInteger(expectedSize)) throw new Error(`Invalid LFS size: ${relative}`);
    const originalStat = await lstat(original);
    if (!originalStat.isFile() || originalStat.size !== expectedSize) {
      throw new Error(`LFS payload absent, symlinked, or wrong size: ${relative}`);
    }
    if ((await realpath(original)) !== original) throw new Error(`LFS payload traverses a symlink: ${relative}`);
    if ((await sha256(original)) !== expectedDigest) throw new Error(`LFS payload SHA-256 mismatch: ${relative}`);
    if (archivedStat.size === committed.length && (await readFile(destination)).equals(committed)) {
      await copyFile(original, destination);
    } else if (archivedStat.size !== expectedSize || (await sha256(destination)) !== expectedDigest) {
      throw new Error(`Archive LFS content differs from pinned Git blob: ${relative}`);
    }
    // Verify the bytes actually copied, closing the check/copy race.
    if ((await lstat(destination)).size !== expectedSize || (await sha256(destination)) !== expectedDigest) {
      throw new Error(`Copied LFS payload changed during export: ${relative}`);
    }
    files.push({ path: relative, bytes: expectedSize, sha256: expectedDigest });
  }
  return { schema: 'clawspine.vla-build-lfs.v1', status: 'verified', files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('Usage: node materialize_lfs.mjs SOURCE_CHECKOUT ARCHIVE_CONTEXT');
  console.log(JSON.stringify(await materializeLfs({ sourceDir: process.argv[2], contextDir: process.argv[3] }), null, 2));
}
