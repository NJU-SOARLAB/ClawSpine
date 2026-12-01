#!/usr/bin/env node
import { hostname } from 'node:os';
import { createServer } from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { rsiOptions, launchRsi } from '../launch_dsh_rsi.mjs';
import { claimTrial, shardTrials, hash } from './contract.mjs';
import { executeNativeTrial } from './native-trial.mjs';

async function freePorts(count) {
  const servers = [], ports = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = createServer(); servers.push(server);
      await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
      ports.push(server.address().port);
    }
  } finally { await Promise.all(servers.map(server => new Promise(done => server.close(done)))); }
  return ports;
}

export async function runWorker(options) {
  const batch = JSON.parse(readFileSync(options.batch, 'utf8'));
  if (options.batchHash && hash(batch) !== options.batchHash) throw new Error('Batch differs from the frozen release');
  const rank = Number(options.rank ?? process.env.RANK ?? 0), worldSize = Number(options.worldSize ?? process.env.WORLD_SIZE ?? 1);
  const identity = { rank, worldSize, host: hostname(), pid: process.pid, gpu: options.gpu,
    cudaVisibleDevices: process.env.CUDA_VISIBLE_DEVICES ?? null, renderGpu: options.renderGpu };
  const results = [];
  for (const trial of shardTrials(batch, rank, worldSize)) {
    const output = claimTrial(resolve(options.output), trial, identity);
    const [port, backend, policy] = await freePorts(3);
    const args = ['--skip-build', '--no-open', '--web-access', 'local', '--no-inherit-providers',
      '--port', String(port), '--backend-port', String(backend), '--policy-port', String(policy),
      '--run-dir', join(output, 'runtime'), '--settings-file', join(output, 'settings/native.json'),
      '--model-provider', batch.model.provider, '--model', batch.model.model,
      '--gpu', String(options.gpu ?? '0'), '--seed', String(trial.seed), '--gpu-wait-seconds', '0',
      '--runtime-backend', options.runtimeBackend ?? 'docker',
      ...(options.renderGpu !== undefined ? ['--render-gpu', String(options.renderGpu)] : []),
      ...(options.isaacPython ? ['--isaac-python', options.isaacPython] : []),
      ...(options.modelBaseURL ? ['--model-base-url', options.modelBaseURL] : [])];
    let result, launchState;
    try {
      launchState = await launchRsi(rsiOptions(args), { onReady: async ({ state, signal }) => {
        launchState = state;
        result = await executeNativeTrial({ state, signal, trial, expectedModel: batch.model, output });
      } });
    } catch (error) {
      result ??= { trialId: trial.id, status: 'infrastructure-error-before-admission', taskSuccess: null, infrastructurePassed: false };
      result.launchError = String(error.message).replace(/https?:\/\/[^\s"']+/g, '[private-url]');
    }
    try { launchState = JSON.parse(readFileSync(join(output, 'runtime/run.json'), 'utf8')); } catch {}
    result = { ...result, worker: identity, cleanup: launchState?.cleanup,
      infrastructurePassed: result?.infrastructurePassed === true && launchState?.cleanup?.dshStopped === true
        && (launchState.cleanup.ownedContainersCleaned === true || launchState.cleanup.ownedProcessesCleaned === true),
      completedAt: new Date().toISOString() };
    writeFileSync(join(output, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    results.push(result);
    console.log(JSON.stringify({ trialId: trial.id, status: result.status, infrastructurePassed: result.infrastructurePassed, taskSuccess: result.taskSuccess }));
  }
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const names = { '--batch': 'batch', '--output': 'output', '--rank': 'rank', '--world-size': 'worldSize',
    '--gpu': 'gpu', '--render-gpu': 'renderGpu', '--runtime-backend': 'runtimeBackend', '--isaac-python': 'isaacPython', '--model-base-url': 'modelBaseURL', '--batch-hash': 'batchHash' }, options = {};
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = names[process.argv[i]], value = process.argv[i + 1];
    if (!key || !value || options[key] !== undefined) throw new Error('Invalid worker option'); options[key] = value;
  }
  if (!options.batch || !options.output) throw new Error('Use --batch MANIFEST --output NEW_BATCH_DIRECTORY');
  await runWorker(options);
}
