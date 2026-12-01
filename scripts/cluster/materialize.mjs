#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hash, makeBatch } from './contract.mjs';

const require = createRequire(new URL('../../packages/dsh-bundle/package.json', import.meta.url));
const { stringify: yaml } = require('yaml');
const allowed = new Set(['id', 'main', 'cluster', 'image', 'deploymentDirectory', 'resultDirectory',
  'workerRepositories', 'nodeBin', 'isaacPython', 'providerKeyFile', 'repeats', 'wallSeconds', 'workers',
  'gpuCount', 'model', 'modelBaseURL', 'runtimeEnvironment', 'condaPreset']);
const repositoryFields = new Set(['path', 'commit', 'deploymentURL']);
// Only explicit non-secret runtime inputs. GPU/rank assignment remains owned by
// Ray; provider credentials continue to use the opaque providerKeyFile reference.
const runtimeEnvironmentNames = new Set(['CLAWSPINE_ASSET_CACHE_SEED', 'CLAWSPINE_ARENA_ROOT', 'CLAWSPINE_PYTHON_OVERLAY',
  'CLAWSPINE_ISAAC_PYTHON', 'PYTHONUNBUFFERED']);

function record(value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.has(key))) {
    throw new Error(`Unsupported ${label} configuration fields`);
  }
}
function text(value, label) {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f\x7f<>]|\$\{|\b(?:TODO|REPLACE_ME|CHANGEME)\b/i.test(value)
      || /(?:sk-[A-Za-z0-9_.-]{16,}|Bearer\s+\S+)/i.test(value)) throw new Error(`Invalid or placeholder ${label}; never supply secret values`);
  return value;
}
function absolute(value, label) {
  text(value, label);
  if (!isAbsolute(value) || resolve(value) !== value || dirname(value) === value) throw new Error(`${label} must be a normalized absolute non-root path`);
  return value;
}
function commit(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value) || /^0{40}$/.test(value)) throw new Error('Each commit must be a full non-placeholder 40-character SHA');
  return value;
}
function remoteURL(value) {
  text(value, 'repository URL');
  if (value.includes('://')) {
    let url;
    try { url = new URL(value); } catch { throw new Error('Invalid repository URL'); }
    if (!['https:', 'ssh:', 'file:'].includes(url.protocol) || url.password || url.search || url.hash
        || (url.protocol !== 'ssh:' && url.username)) throw new Error('Repository URL must not contain credentials or query parameters');
  } else if (!isAbsolute(value) && !/^[\w.-]+@[\w.-]+:[\w./-]+$/.test(value)) throw new Error('Unsupported repository transport');
  return value;
}
function integer(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${label} must be a positive integer`);
  return value;
}
function overlap(a, b) {
  const within = (parent, child) => { const path = relative(parent, child); return path === '' || (!path.startsWith('..' + '/') && path !== '..' && !isAbsolute(path)); };
  return within(a, b) || within(b, a);
}

function git(path, args, stage) {
  try {
    return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', timeout: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 4 * 1024 * 1024 }).trim();
  } catch { throw new Error(`Frozen Git verification failed at ${stage}; check repository access separately`); }
}

/** Uses a fresh bare receiver, not stale origin/* tracking refs. No source fetch,
 * checkout, commit, push, worktree edit, GPU allocation or credential read. */
export function verifyRepository(spec) {
  record(spec, repositoryFields, 'repository');
  const deploymentURL = spec.deploymentURL === undefined ? undefined : remoteURL(spec.deploymentURL);
  const path = realpathSync(absolute(spec.path, 'repository path')), expected = commit(spec.commit);
  if (git(path, ['rev-parse', 'HEAD'], 'HEAD') !== expected) throw new Error('Repository HEAD differs from the frozen commit');
  if (git(path, ['status', '--porcelain=v1', '--untracked-files=normal'], 'clean tree')) throw new Error('Repository must be clean, including untracked files');
  const origin = remoteURL(git(path, ['remote', 'get-url', 'origin'], 'origin URL'));
  const receiver = mkdtempSync(join(tmpdir(), 'clawspine-pushed-'));
  try {
    git(receiver, ['init', '--bare', '--quiet'], 'temporary receiver');
    git(receiver, ['fetch', '--quiet', '--no-tags', '--depth=1', origin, expected], 'independent origin fetch');
    if (git(receiver, ['rev-parse', 'FETCH_HEAD^{commit}'], 'fetched identity') !== expected) throw new Error('Origin does not supply the expected commit');
  } finally { rmSync(receiver, { recursive: true, force: true }); }
  // Detect concurrent edits during network verification; source remains untouched.
  if (git(path, ['rev-parse', 'HEAD'], 'final HEAD') !== expected
      || git(path, ['status', '--porcelain=v1', '--untracked-files=normal'], 'final clean tree')) throw new Error('Repository changed during provenance verification');
  return { path, commit: expected, origin, verification: 'clean-head-and-independent-origin-fetch',
    ...(deploymentURL ? { deploymentURL, deploymentVerification: deploymentURL === origin
      ? 'same-as-independently-verified-origin' : 'not-verified-by-materializer' } : {}) };
}

export function validateMaterialization(input, outputDirectory) {
  record(input, allowed, 'materializer');
  const output = absolute(outputDirectory, 'output directory');
  const id = text(input.id, 'release id');
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(id)) throw new Error('Release id must be a path-safe identifier');
  if (!['baidu_4090', 'baidu_rtx6000'].includes(input.cluster)) throw new Error('Select the declared baidu_4090 or baidu_rtx6000 RTX resource pool');
  const image = text(input.image, 'image reference');
  if (!/^[\w.-]+(?::\d+)?\/[\w./-]+(?::[\w.-]+|@sha256:[a-f0-9]{64})$/.test(image)
      || /:latest$/i.test(image) || /@sha256:0{64}$/.test(image)
      || (!/[.:]/.test(image.split('/')[0]) && image.split('/')[0] !== 'localhost')) throw new Error('Provide a full registry/image reference with an explicit version or SHA-256 digest, not latest');
  const deploymentDirectory = absolute(input.deploymentDirectory ?? output, 'deployment directory');
  const resultDirectory = absolute(input.resultDirectory ?? join(deploymentDirectory, 'results'), 'result directory');
  const repeats = integer(input.repeats ?? 2, 'repeats'), workers = integer(input.workers ?? Math.min(2, repeats), 'workers');
  const gpuCount = integer(input.gpuCount ?? workers, 'GPU count');
  if (workers > repeats || gpuCount > workers) throw new Error('Use at most one GPU per worker and at most one worker per trial');
  const wallSeconds = input.wallSeconds ?? 300;
  if (!Number.isFinite(wallSeconds) || wallSeconds <= 0) throw new Error('wallSeconds must be finite and positive');
  const runtimeEnvironment = input.runtimeEnvironment ?? {};
  record(runtimeEnvironment, runtimeEnvironmentNames, 'non-secret runtime environment');
  for (const [name, value] of Object.entries(runtimeEnvironment)) {
    if (name === 'PYTHONUNBUFFERED') text(value, 'runtime environment value');
    else absolute(value, 'runtime environment path');
  }
  const condaPreset = input.condaPreset === undefined ? undefined : text(input.condaPreset, 'Conda preset');
  record(input.model ?? {}, new Set(['provider', 'model']), 'model');
  const model = input.model ?? { provider: 'deepseek-official', model: 'deepseek-flash' };
  text(model.provider, 'model provider'); text(model.model, 'model identifier');
  let modelBaseURL;
  if (input.modelBaseURL !== undefined) {
    text(input.modelBaseURL, 'model endpoint');
    let parsed; try { parsed = new URL(input.modelBaseURL); } catch { throw new Error('Invalid model endpoint'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error('Model endpoint must not contain credentials, query parameters or fragments');
    modelBaseURL = input.modelBaseURL;
  }
  const workerRepositories = input.workerRepositories;
  record(workerRepositories, new Set(Array.from({ length: workers }, (_, i) => String(i))), 'worker repositories');
  if (Object.keys(workerRepositories).length !== workers) throw new Error('Provide one private repository path for every worker rank');
  const foundation = { main: join(deploymentDirectory, 'foundation/ClawSpine'), playground: join(deploymentDirectory, 'foundation/ClawSpine/playground') };
  const codeRoots = Object.values(workerRepositories).map(path => absolute(path, 'worker repository'));
  const workerRoots = codeRoots.map(path => dirname(path));
  for (let i = 0; i < workerRoots.length; i++) {
    if (workerRoots.some((path, j) => j !== i && overlap(workerRoots[i], path))
        || overlap(workerRoots[i], dirname(foundation.main)) || overlap(workerRoots[i], resultDirectory)) throw new Error('Worker code, foundation and result paths must be independently owned and non-overlapping');
  }
  if (overlap(dirname(foundation.main), resultDirectory)) throw new Error('Foundation and results must not overlap');
  record(input.main, repositoryFields, 'repository');
  absolute(input.main.path, 'repository path'); commit(input.main.commit);
  if (input.main.deploymentURL !== undefined) remoteURL(input.main.deploymentURL);
  return { ...input, id, image, output, deploymentDirectory, resultDirectory, repeats, workers, gpuCount, wallSeconds,
    model, ...(modelBaseURL ? { modelBaseURL } : {}), foundation, runtimeEnvironment, ...(condaPreset ? { condaPreset } : {}),
    nodeBin: absolute(input.nodeBin, 'Node bin directory'), isaacPython: absolute(input.isaacPython, 'Isaac interpreter'),
    providerKeyFile: absolute(input.providerKeyFile, 'provider key file reference') };
}

export function materialize(input, outputDirectory) {
  const cfg = validateMaterialization(input, outputDirectory);
  try {
    lstatSync(cfg.output);
    throw Object.assign(new Error('Output already exists; choose a new release directory'), { code: 'EEXIST' });
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const main = verifyRepository(cfg.main);
  const batch = makeBatch({ releaseId: cfg.id, repeats: cfg.repeats, wallSeconds: cfg.wallSeconds, model: cfg.model });
  const release = { schema: 'clawspine.cluster-release.v1', id: cfg.id,
    commits: { main: main.commit },
    sourceVerification: { main }, cluster: cfg.cluster, image: cfg.image,
    imageIdentity: cfg.image.includes('@sha256:') ? 'digest-pinned' : 'explicit-tag-runtime-digest-not-yet-verified',
    foundation: { repositories: cfg.foundation, preparation: 'caller-prepared-pinned-checkouts', access: 'read-only-by-contract-not-an-adversarial-sandbox' },
    workerRepositories: cfg.workerRepositories, nodeBin: cfg.nodeBin, isaacPython: cfg.isaacPython,
    ...(Object.keys(cfg.runtimeEnvironment).length ? { runtimeEnvironment: cfg.runtimeEnvironment } : {}),
    ...(cfg.condaPreset ? { condaPreset: cfg.condaPreset } : {}),
    providerEnvFile: cfg.providerKeyFile, batch: join(cfg.deploymentDirectory, 'batch.json'), batchSha256: hash(batch),
    workers: cfg.workers, gpuCount: cfg.gpuCount, ...(cfg.modelBaseURL ? { modelBaseURL: cfg.modelBaseURL } : {}) };
  const job = { config_version: 1, run_id: cfg.id, cluster: cfg.cluster, image: cfg.image,
    md_ai_kit_version: '2.1.1', num_workers: cfg.workers, num_gpus: cfg.gpuCount, check_all_reduce: false,
    ...(Object.keys(cfg.runtimeEnvironment).length ? { os_env_vars: cfg.runtimeEnvironment } : {}),
    ...(cfg.condaPreset ? { conda_preset: cfg.condaPreset } : {}),
    // Central rejects dest_dir even though the older client Git utility accepts
    // it. Its source checkout and the caller's immutable foundation are separate.
    git_workspace: { repos: [{ repo_url: main.deploymentURL ?? main.origin, commit_sha: main.commit }] },
    cwd: cfg.foundation.main, tasks: [{ name: 'native-single-task', type: 'parallel_map',
      entry: join(cfg.foundation.main, 'scripts/cluster/benchmark_worker.py'),
      args: ['--release', join(cfg.deploymentDirectory, 'release.json'), '--output', cfg.resultDirectory] }] };
  const files = { 'batch.json': JSON.stringify(batch, null, 2) + '\n', 'release.json': JSON.stringify(release, null, 2) + '\n', 'job.yaml': yaml(job, { lineWidth: 0 }) };
  // mkdir is the exclusive claim. A duplicate/symlink/existing directory fails;
  // no previous job is overwritten. Partial I/O failure retains its directory.
  mkdirSync(cfg.output, { mode: 0o700 });
  for (const [name, bytes] of Object.entries(files)) writeFileSync(join(cfg.output, name), bytes, { flag: 'wx', mode: 0o600 });
  const receipt = { schema: 'clawspine.materialized-release.v1', releaseId: cfg.id,
    generatedAt: new Date().toISOString(), submitted: false,
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, { sha256: hash(bytes), bytes: Buffer.byteLength(bytes) }])) };
  writeFileSync(join(cfg.output, 'materialized.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { outputDirectory: cfg.output, deploymentDirectory: cfg.deploymentDirectory, release, batch, job, receipt };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 4 || args[0] !== '--config' || args[2] !== '--output-dir') throw new Error('Usage: node scripts/cluster/materialize.mjs --config INPUT.json --output-dir NEW_PRIVATE_DIRECTORY');
    let input;
    try { input = JSON.parse(readFileSync(args[1], 'utf8')); } catch { throw new Error('Cannot read materializer input as JSON; input content is not printed'); }
    const result = materialize(input, args[3]);
    console.log(JSON.stringify({ releaseId: result.release.id, outputDirectory: result.outputDirectory,
      deploymentDirectory: result.deploymentDirectory, files: Object.keys(result.receipt.files), submitted: false }));
  } catch (error) { console.error(error.code ? `Materialization failed (${error.code}); no existing output was overwritten` : error.message); process.exitCode = 1; }
}
