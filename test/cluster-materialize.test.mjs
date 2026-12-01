import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hash } from '../scripts/cluster/contract.mjs';
import { materialize, validateMaterialization, verifyRepository } from '../scripts/cluster/materialize.mjs';

const require = createRequire(new URL('../packages/dsh-bundle/package.json', import.meta.url));
const { parse: parseYaml } = require('yaml');
function git(path, ...args) {
  return execFileSync('git', ['-C', path, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-materialize-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repository = name => {
    const path = join(root, name), remote = join(root, name + '.git');
    mkdirSync(path); mkdirSync(remote);
    git(remote, 'init', '--bare', '--quiet'); git(path, 'init', '--quiet');
    git(path, 'config', 'user.name', 'Fixture'); git(path, 'config', 'user.email', 'fixture@example.invalid');
    git(path, 'config', 'commit.gpgsign', 'false');
    writeFileSync(join(path, 'README.md'), 'isolated committed fixture\n');
    git(path, 'add', 'README.md'); git(path, 'commit', '--quiet', '-m', 'fixture');
    git(path, 'remote', 'add', 'origin', remote); git(path, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main');
    return { path, commit: git(path, 'rev-parse', 'HEAD') };
  };
  const config = { id: 'minimal-single-task-fixture', main: repository('main'),
    cluster: 'baidu_4090', image: 'registry.example.invalid/lab/isaac@sha256:' + 'a'.repeat(64),
    deploymentDirectory: '/data/experiments/release-fixture',
    workerRepositories: { 0: '/data/experiments/workers/rank0/ClawSpine', 1: '/data/experiments/workers/rank1/ClawSpine' },
    nodeBin: '/data/runtime/node/bin', isaacPython: '/data/runtime/isaac-python.sh',
    providerKeyFile: '/data/private/deepseek.key' };
  return { root, config, output: join(root, 'release') };
}

test('materializes md2.1.1 parallel_map, frozen unified foundation and private per-rank paths', t => {
  const { root, config, output } = fixture(t);
  const secret = 'sk-' + randomUUID().replaceAll('-', '');
  const privateKey = join(root, 'private-provider-key'); writeFileSync(privateKey, secret, { mode: 0o600 });
  config.providerKeyFile = privateKey;
  const result = materialize(config, output), job = parseYaml(readFileSync(join(output, 'job.yaml'), 'utf8'));
  assert.equal(job.md_ai_kit_version, '2.1.1'); assert.equal(job.num_workers, 2); assert.equal(job.num_gpus, 2);
  assert.equal(job.tasks[0].type, 'parallel_map');
  assert.deepEqual(job.tasks[0].args, ['--release', '/data/experiments/release-fixture/release.json', '--output', '/data/experiments/release-fixture/results']);
  assert.equal(job.git_workspace.repos[0].commit_sha, config.main.commit);
  assert.equal(job.git_workspace.repos.length, 1);
  assert.equal(job.git_workspace.repos[0].dest_dir, undefined);
  assert.equal(result.release.foundation.preparation, 'caller-prepared-pinned-checkouts');
  assert.equal(result.release.foundation.repositories.playground,
    '/data/experiments/release-fixture/foundation/ClawSpine/playground');
  assert.equal(result.release.sourceVerification.main.verification, 'clean-head-and-independent-origin-fetch');
  assert.equal(result.release.imageIdentity, 'digest-pinned');
  assert.equal(result.release.providerEnvFile, privateKey);
  assert.deepEqual(result.release.workerRepositories, config.workerRepositories);
  assert.deepEqual(result.batch.model, { provider: 'deepseek-official', model: 'deepseek-flash' });
  assert.equal(result.batch.trials.length, 2); assert.equal(result.batch.trials[0].wallSeconds, 300);
  assert.equal(result.receipt.submitted, false); assert.equal(result.release.batchSha256, hash(result.batch));
  assert.equal(statSync(output).mode & 0o777, 0o700);
  for (const name of ['batch.json', 'release.json', 'job.yaml', 'materialized.json']) {
    assert.equal(statSync(join(output, name)).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(output, name), 'utf8').includes(secret), false);
    if (name !== 'materialized.json') assert.equal(hash(readFileSync(join(output, name))), result.receipt.files[name].sha256);
  }
  assert.equal(git(config.main.path, 'status', '--porcelain'), '');
});

test('origin is verified independently: a forged local tracking ref cannot bless an unpushed commit', t => {
  const { config } = fixture(t);
  writeFileSync(join(config.main.path, 'README.md'), 'not pushed\n');
  git(config.main.path, 'add', 'README.md'); git(config.main.path, 'commit', '--quiet', '-m', 'unpushed');
  const unpushed = git(config.main.path, 'rev-parse', 'HEAD');
  git(config.main.path, 'update-ref', 'refs/remotes/origin/main', unpushed);
  assert.throws(() => verifyRepository({ path: config.main.path, commit: unpushed }), /independent origin fetch/);
  assert.equal(git(config.main.path, 'rev-parse', 'HEAD'), unpushed);
});

test('explicit non-secret runtime inputs and Conda preset use public job fields without inheriting submitter environment', t => {
  const { config, output } = fixture(t);
  config.runtimeEnvironment = {
    CLAWSPINE_ARENA_ROOT: '/data/runtime/arena', CLAWSPINE_PYTHON_OVERLAY: '/data/runtime/python-overlay',
    CLAWSPINE_ISAAC_PYTHON: '/isaac-sim/python.sh', PYTHONUNBUFFERED: '1',
  };
  config.condaPreset = 'isaaclab';
  const { job, release } = materialize(config, output);
  assert.deepEqual(job.os_env_vars, config.runtimeEnvironment);
  assert.equal(job.conda_preset, 'isaaclab');
  assert.deepEqual(release.runtimeEnvironment, config.runtimeEnvironment);
  assert.equal(release.condaPreset, 'isaaclab');
  const parsed = parseYaml(readFileSync(join(output, 'job.yaml'), 'utf8'));
  assert.deepEqual(parsed.os_env_vars, config.runtimeEnvironment);
  assert.equal(parsed.conda_preset, 'isaaclab');
  assert.equal(Object.hasOwn(job.os_env_vars, 'RANK'), false);
  assert.equal(Object.hasOwn(job.os_env_vars, 'CUDA_VISIBLE_DEVICES'), false);
});

test('deployment mirrors change only the scheduler checkout URL, not independently verified origin or SHA', t => {
  const { config, output } = fixture(t);
  config.main.deploymentURL = 'file:///not-mounted-locally/frozen-main.git';
  const { job, release } = materialize(config, output);
  assert.equal(job.git_workspace.repos[0].repo_url, config.main.deploymentURL);
  assert.equal(job.git_workspace.repos[0].commit_sha, config.main.commit);
  assert.equal(release.sourceVerification.main.origin, git(config.main.path, 'remote', 'get-url', 'origin'));
  assert.equal(release.sourceVerification.main.verification, 'clean-head-and-independent-origin-fetch');
  assert.equal(release.sourceVerification.main.deploymentURL, config.main.deploymentURL);
  assert.equal(release.sourceVerification.main.deploymentVerification, 'not-verified-by-materializer');
  // An unmounted mirror is allowed as deployment metadata, not a reason to
  // skip the source's independent publication check.
  git(config.main.path, 'remote', 'set-url', 'origin', '/not-mounted-locally/missing-origin.git');
  assert.throws(() => verifyRepository(config.main), /independent origin fetch/);
});

test('dirty/untracked source and wrong local SHA are rejected before output creation', t => {
  const { config, output } = fixture(t);
  writeFileSync(join(config.main.path, 'untracked.txt'), 'uncommitted');
  assert.throws(() => materialize(config, output), /clean/); assert.equal(existsSync(output), false);
  assert.throws(() => verifyRepository({ path: config.main.path, commit: 'f'.repeat(40) }), /HEAD differs/);
});

test('duplicate output and dangling output symlink never overwrite an existing release', t => {
  const { root, config, output } = fixture(t);
  materialize(config, output);
  const before = readFileSync(join(output, 'job.yaml'));
  assert.throws(() => materialize(config, output), { code: 'EEXIST' });
  assert.deepEqual(readFileSync(join(output, 'job.yaml')), before);
  const link = join(root, 'dangling'); symlinkSync(join(root, 'missing'), link);
  assert.throws(() => materialize(config, link), { code: 'EEXIST' });
});

test('protocol input rejects placeholders, embedded secrets, invalid paths and shared worker ownership', t => {
  const { config, output } = fixture(t);
  const invalid = [
    { main: { ...config.main, commit: 'main' } }, { main: { ...config.main, commit: '0'.repeat(40) } },
    { image: '<image>' }, { image: 'local/name:version' }, { image: 'registry.example/isaac:latest' },
    { image: 'registry.example/isaac@sha256:' + '0'.repeat(64) },
    { providerKeyFile: 'sk-' + 'fixture'.repeat(8) }, { apiKey: 'not-accepted' },
    { model: { provider: 'custom', model: 'demo', apiKey: 'not-accepted' } },
    { modelBaseURL: 'https://user:password@example.invalid/v1' },
    { modelBaseURL: 'https://example.invalid/v1?api_key=forbidden' },
    { workerRepositories: { 0: '/data/shared/ClawSpine', 1: '/data/shared/another' } },
    { workerRepositories: { 0: '/data/experiments/release-fixture/foundation/ClawSpine', 1: '/data/other/ClawSpine' } },
    { workerRepositories: { 0: '/data/experiments/release-fixture/results/ClawSpine', 1: '/data/other/ClawSpine' } },
    { workerRepositories: { 0: '/data/only/ClawSpine' } }, { workers: 3 }, { gpuCount: 3 },
    { isaacPython: 'python3' }, { nodeBin: '/data/../bin' }, { wallSeconds: Infinity },
    { runtimeEnvironment: { DEEPSEEK_API_KEY: 'not-accepted' } },
    { runtimeEnvironment: { CUDA_VISIBLE_DEVICES: '0' } }, { runtimeEnvironment: { NVIDIA_VISIBLE_DEVICES: 'all' } },
    { runtimeEnvironment: { RANK: '0' } }, { runtimeEnvironment: { WORLD_SIZE: '1' } },
    { runtimeEnvironment: { RAY_EXPERIMENTAL_NOSET_CUDA_VISIBLE_DEVICES: '1' } },
    { runtimeEnvironment: { CLAWSPINE_ARENA_ROOT: 'relative-path' } },
    { runtimeEnvironment: { PYTHONUNBUFFERED: true } },
    { runtimeEnvironment: { PYTHONUNBUFFERED: 'sk-' + 'fixture'.repeat(8) } },
    { condaPreset: 'sk-' + 'fixture'.repeat(8) },
    { main: { ...config.main, deploymentURL: 'https://user:password@example.invalid/repo.git' } },
    { main: { ...config.main, deploymentURL: 'https://example.invalid/repo.git?token=forbidden' } },
  ];
  for (const patch of invalid) assert.throws(() => validateMaterialization({ ...config, ...patch }, output));
  assert.throws(() => validateMaterialization(config, '/'));
  assert.equal(existsSync(output), false);
});

test('allows provider-neutral models, caller-owned relay and fewer GPUs than workers without changing task semantics', t => {
  const { config, output } = fixture(t);
  const accepted = validateMaterialization({ ...config, cluster: 'baidu_rtx6000', image: 'registry.example.invalid/isaac:5.1-frozen-build',
    gpuCount: 1, model: { provider: 'research-provider', model: 'candidate-v2' }, modelBaseURL: 'http://127.0.0.1:18888/v1' }, output);
  assert.equal(accepted.workers, 2); assert.equal(accepted.gpuCount, 1);
  assert.equal(accepted.model.model, 'candidate-v2');
});

test('a key path is opaque and is not read or required on the materializing machine', t => {
  const { config, output } = fixture(t);
  config.providerKeyFile = '/not-mounted-here/private/provider-key';
  const result = materialize(config, output);
  assert.equal(result.release.providerEnvFile, config.providerKeyFile);
});

test('credential-bearing origin and malformed secret input do not leak values in diagnostics', t => {
  const { root, config, output } = fixture(t);
  const secret = 'sk-' + randomUUID().replaceAll('-', '');
  git(config.main.path, 'remote', 'set-url', 'origin', `https://${secret}@example.invalid/repository.git`);
  try { verifyRepository(config.main); assert.fail('credential URL was accepted'); }
  catch (error) { assert.equal(error.message.includes(secret), false); assert.match(error.message, /secret|credentials/); }
  const malformed = join(root, 'malformed.json'); writeFileSync(malformed, '{bad JSON ' + secret);
  const process = spawnSync('node', ['scripts/cluster/materialize.mjs', '--config', malformed, '--output-dir', output], { encoding: 'utf8' });
  assert.equal(process.status, 1); assert.equal((process.stderr + process.stdout).includes(secret), false);
});
