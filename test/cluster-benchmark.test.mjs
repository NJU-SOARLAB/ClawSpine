import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeBatch, shardTrials, claimTrial, aggregateBatch, collectBatch } from '../scripts/cluster/contract.mjs';
import { nativeModelSelection } from '../scripts/rsi/model-selection.mjs';
import { nativeRsiPatch } from '../scripts/rsi/profile.mjs';
import { rsiOptions } from '../scripts/launch_dsh_rsi.mjs';
import { measuredBoxGoal } from '../scripts/cluster/native-trial.mjs';

test('native model routing is independent of low reflex and does not demand subscriptions for DeepSeek', () => {
  const cfg = rsiOptions(['--model-provider', 'deepseek-official', '--model', 'deepseek-flash']);
  const selection = nativeModelSelection(cfg);
  assert.equal(selection.provider, 'deepseek-official'); assert.equal(selection.model, 'deepseek-flash');
  const patch = nativeRsiPatch({ runDir: '/tmp/r', workspace: '/tmp/r/w', backendPort: 28561, selection });
  assert.doesNotMatch(patch, /subscriptions|gpt-6|hr-whole-body/);
  assert.match(patch, /deepseek-official/);
  assert.equal(nativeModelSelection().model, 'gpt-6-astra');
});

test('process backend requires explicit render binding; Docker and process accept a GPU UUID', () => {
  assert.throws(() => rsiOptions(['--runtime-backend', 'process']), /render-gpu/);
  const cfg = rsiOptions(['--runtime-backend', 'process', '--gpu', 'GPU-abcd-1234', '--render-gpu', '1']);
  assert.equal(cfg.gpu, 'GPU-abcd-1234'); assert.equal(cfg.renderGpu, '1');
  assert.throws(() => rsiOptions(['--gpu', '0,1']));
});

test('single task repeats shard deterministically without duplicating families', () => {
  const batch = makeBatch({ releaseId: 'fixture', repeats: 5 });
  assert.equal(batch.taskFamilies, 1);
  assert.deepEqual([...shardTrials(batch, 0, 2), ...shardTrials(batch, 1, 2)].map(row => row.id).sort(), batch.trials.map(row => row.id).sort());
  assert.throws(() => shardTrials(batch, 2, 2));
  assert.notEqual(batch.trials[0].id, makeBatch({ releaseId: 'new' }).trials[0].id);
});

test('claimed trial cannot be retried implicitly or counted twice; missing stays in denominator', () => {
  const root = mkdtempSync(join(tmpdir(), 'clawspine-batch-'));
  try {
    const batch = makeBatch({ releaseId: 'fixture' }), trial = batch.trials[0];
    claimTrial(root, trial, { rank: 0 });
    assert.throws(() => claimTrial(root, trial, { rank: 1 }), { code: 'EEXIST' });
    const incomplete = collectBatch(batch, root);
    assert.equal(incomplete.started, 1); assert.equal(incomplete.completed, 0);
    assert.equal(incomplete.incompleteAttempts, 1); assert.equal(incomplete.notRun, 1);
    const row = { trialId: trial.id, status: 'timeout', infrastructurePassed: true, taskSuccess: false };
    const result = aggregateBatch(batch, [row]);
    assert.equal(result.planned, 2); assert.equal(result.infrastructurePassed, 1); assert.equal(result.taskSuccesses, 0); assert.equal(result.notRun, 1);
    assert.throws(() => aggregateBatch(batch, [row, row]));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('outer measured containment rejects a dropped box, moving box and unknown evidence', () => {
  const objects = { brown_box: { bounds: { min: [0.1, 0.1, 0.1], max: [0.2, 0.2, 0.2] }, linearVelocity: [0, 0, 0] }, blue_sorting_bin: { bounds: { min: [0, 0, 0], max: [1, 1, 0.5] } } };
  assert.equal(measuredBoxGoal({ objects }).passed, null); // One frame cannot prove released placement/dwell.
  assert.equal(measuredBoxGoal({ objects }).candidate, true);
  objects.brown_box.bounds.min[2] = -1;
  assert.equal(measuredBoxGoal({ objects }).passed, false);
  objects.brown_box.bounds.min[2] = 0.1; objects.brown_box.linearVelocity = [1, 0, 0];
  assert.equal(measuredBoxGoal({ objects }).passed, false);
  assert.equal(measuredBoxGoal({}).passed, null);
});
