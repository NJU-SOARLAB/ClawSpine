import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const hash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
export const BOX_TASK = '把货架上的小棕色箱子搬到旁边桌上的蓝色筐里。';

/** Outer experiment data. Only missionText is submitted to the native agent. */
export function makeBatch({ releaseId, repeats = 2, wallSeconds = 300, model = { provider: 'deepseek-official', model: 'deepseek-flash' } }) {
  if (!releaseId || !Number.isInteger(repeats) || repeats < 1 || !Number.isFinite(wallSeconds) || wallSeconds <= 0) throw new Error('Invalid batch dimensions');
  return { schema: 'clawspine.parallel-trials.v1', releaseId, model, taskFamilies: 1,
    mode: 'independent-module-evolution-development', retries: 'none-after-admission',
    trials: Array.from({ length: repeats }, (_, repeat) => ({
      id: 'galileo-box-' + hash({ releaseId, repeat, model }).slice(0, 16), repeat,
      taskId: 'galileo-box-transfer', missionText: BOX_TASK, seed: 42, wallSeconds,
    })) };
}

export function shardTrials(batch, rank, worldSize) {
  if (!Number.isInteger(worldSize) || worldSize < 1 || !Number.isInteger(rank) || rank < 0 || rank >= worldSize) throw new Error('Invalid worker rank');
  return batch.trials.filter((_, index) => index % worldSize === rank);
}

/** Atomic admission means Ray retries cannot silently run/score a trial twice. */
export function claimTrial(outputRoot, trial, worker) {
  mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
  const directory = join(outputRoot, trial.id);
  mkdirSync(directory, { mode: 0o700 });
  writeFileSync(join(directory, 'claim.json'), JSON.stringify({ schema: 'clawspine.trial-claim.v1', trialId: trial.id,
    worker, claimedAt: new Date().toISOString(), recovery: 'manual-new-attempt-only' }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return directory;
}

export function aggregateBatch(batch, results) {
  const ids = new Set();
  for (const result of results) {
    if (!batch.trials.some(trial => trial.id === result.trialId) || ids.has(result.trialId)) throw new Error('Unknown or duplicate trial result');
    ids.add(result.trialId);
  }
  const rows = batch.trials.map(trial => results.find(result => result.trialId === trial.id) ?? { trialId: trial.id, status: 'not-run', taskSuccess: null });
  return { schema: 'clawspine.parallel-results.v1', releaseId: batch.releaseId, planned: rows.length,
    taskFamilies: batch.taskFamilies, started: rows.filter(row => row.status !== 'not-run').length,
    completed: rows.filter(row => !['not-run', 'incomplete-attempt'].includes(row.status)).length,
    incompleteAttempts: rows.filter(row => row.status === 'incomplete-attempt').length,
    infrastructurePassed: rows.filter(row => row.infrastructurePassed === true).length,
    taskSuccesses: rows.filter(row => row.taskSuccess === true).length,
    notRun: rows.filter(row => row.status === 'not-run').length, trials: rows,
    interpretation: 'Repeated single-task development benchmark, not diverse capability or sandboxed autonomous RSI certification.' };
}

export function collectBatch(batch, outputRoot) {
  const results = [];
  for (const trial of batch.trials) {
    try { results.push(JSON.parse(readFileSync(join(outputRoot, trial.id, 'result.json'), 'utf8'))); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try {
        const claim = JSON.parse(readFileSync(join(outputRoot, trial.id, 'claim.json'), 'utf8'));
        results.push({ trialId: trial.id, status: 'incomplete-attempt', taskSuccess: null,
          infrastructurePassed: false, worker: claim.worker, claimedAt: claim.claimedAt,
          reason: 'Claim exists without a terminal receipt; may still be running or have been interrupted. No automatic retry.' });
      } catch (claimError) { if (claimError.code !== 'ENOENT') throw claimError; }
    }
  }
  return aggregateBatch(batch, results);
}
