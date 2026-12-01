import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildContinuationSelection, compareContinuationInputs, parseContinuationOptions, loadContinuationSource, CONTINUATION_INPUT } from '../scripts/scene-bench/continue-scene-experiment.mjs';

const manifest = { schemaVersion: 'clawspine.scene-runtime-suite.v1', sceneId: 'kitchen', robotId: 'g1-sim', tasks: Array.from({ length: 10 }, (_, index) => ({ id: `kitchen-${String(index + 1).padStart(2, '0')}`, missionText: '打开门。', budget: { wallSeconds: 300, simulationSeconds: 90 }, goals: [{ id: 'open', mode: 'occurred', publicAnchor: '打开门', predicate: { op: 'joint-range', jointPath: '/world/door', unit: 'rad', minimum: 0.5, maximum: 1.6 } }] })) };
const cleanup = { ownedContainersCleaned: true, dshStopped: true, dshForced: false, physicalDrainObserved: true };
function row(id, interrupted = false) { return { result: { taskId: id, status: interrupted ? 'review-pending' : 'budget-exhausted', fullChainPassed: false, goalAchieved: interrupted ? null : false, physicalTrial: true, cleanup,
  nativeDispatch: { endReason: interrupted ? 'outer-interrupted' : 'task-wall-budget-exhausted', timedOut: !interrupted, trialEpisodeId: `original:${id}` } }, source: { path: `/original/${id}/result.json`, sha256: 'a'.repeat(64) } }; }
const original = () => Array.from({ length: 5 }, (_, index) => row(manifest.tasks[index].id, index === 4));

test('the four completed failures remain selected and only interrupted 05 plus unrun 06..10 execute', () => {
  const input = original(), before = JSON.stringify(input);
  const plan = buildContinuationSelection({ manifest, original: input, continuationId: 'continuation-new' });
  assert.deepEqual(plan.carry.map(item => item.result.taskId), manifest.tasks.slice(0, 4).map(task => task.id));
  assert.deepEqual(plan.execute.map(item => item.taskId), manifest.tasks.slice(4).map(task => task.id));
  assert.equal(plan.excluded.length, 1); assert.equal(plan.excluded[0].taskId, 'kitchen-05');
  assert.equal(plan.plannedTaskDenominator, 10);
  assert.equal(plan.execute[0].attemptId, 'continuation-new:kitchen-05:new');
  assert.equal(JSON.stringify(input), before, 'source outcomes must not be changed');
});

test('a timed-out or completed original case05 may not be replaced as an interruption', () => {
  const input = original(); input[4] = row('kitchen-05');
  assert.throws(() => buildContinuationSelection({ manifest, original: input, continuationId: 'new' }), /Only.*interrupted/);
});

test('cannot retry earlier failures, mix task manifests or hide previous later attempts', () => {
  const missing = original().slice(1);
  assert.throws(() => buildContinuationSelection({ manifest, original: missing, continuationId: 'new' }), /01..04/);
  const later = original(); later.push(row('kitchen-06'));
  assert.throws(() => buildContinuationSelection({ manifest, original: later, continuationId: 'new' }), /already contain attempts/);
  const changed = structuredClone(manifest); changed.tasks[9].id = 'easier-alternative';
  assert.throws(() => buildContinuationSelection({ manifest: changed, original: original(), continuationId: 'new' }), /fixed kitchen/);
});

test('resume carries completed new failures without selection and preregisters only the interrupted tail', () => {
  const previous5 = row('kitchen-05'), previous6 = row('kitchen-06'), previous7 = row('kitchen-07', true);
  for (const value of [previous5, previous6, previous7]) value.source.path = value.source.path.replace('/original/', '/previous-continuation/');
  const plan = buildContinuationSelection({ manifest, original: original(), prior: [previous5, previous6, previous7], continuationId: 'resume-2' });
  assert.equal(plan.carry.length, 6);
  assert.deepEqual(plan.execute.map(item => item.taskId), ['kitchen-07', 'kitchen-08', 'kitchen-09', 'kitchen-10']);
  assert.deepEqual(plan.excluded.map(item => item.taskId), ['kitchen-05', 'kitchen-07']);
});

test('incomplete cleanup and non-prefix checkpoint histories fail closed', () => {
  const bad = original(); bad[4].result.cleanup = { ...cleanup, physicalDrainObserved: false };
  assert.throws(() => buildContinuationSelection({ manifest, original: bad, continuationId: 'new' }), /interrupted original 05/);
  assert.throws(() => buildContinuationSelection({ manifest, original: original(), prior: [row('kitchen-07')], continuationId: 'new' }), /unfinished earlier case/);
});

test('all old bytes and paths must match, and this module is the only allowed added input', () => {
  const original = { schemaVersion: 'clawspine.scene-experiment-inputs.v1', hashes: { sut: { path: '/sut', sha256: 'a'.repeat(64) }, judge: { path: '/judge', sha256: 'b'.repeat(64) } } };
  const current = { hashes: { ...structuredClone(original.hashes), [CONTINUATION_INPUT]: { path: '/continuation', sha256: 'c'.repeat(64) } } };
  assert.equal(compareContinuationInputs(original, current, '/continuation').valid, true);
  const changed = structuredClone(current); changed.hashes.sut.sha256 = 'd'.repeat(64);
  assert.equal(compareContinuationInputs(original, changed, '/continuation').valid, false);
  const addition = structuredClone(current); addition.hashes.newGoalJudge = { path: '/other', sha256: 'd'.repeat(64) };
  assert.equal(compareContinuationInputs(original, addition, '/continuation').valid, false);
  const removed = structuredClone(current); delete removed.hashes.judge;
  assert.equal(compareContinuationInputs(original, removed, '/continuation').valid, false);
  const moved = structuredClone(current); moved.hashes.sut.path = '/different-sut';
  assert.equal(compareContinuationInputs(original, moved, '/continuation').valid, false);
});

test('CLI prohibits overwrites and has no goal/model/task subset override', () => {
  const parsed = parseContinuationOptions(['--source-batch', '/original', '--output-dir', '/new', '--resume-from', '/checkpoint', '--gpu-wait-seconds', '900']);
  assert.equal(parsed.resumeFrom, '/checkpoint');
  assert.throws(() => parseContinuationOptions(['--source-batch', '/original', '--output-dir', '/original']), /overwrite/);
  assert.throws(() => parseContinuationOptions(['--source-batch', '/original', '--output-dir', '/new', '--task-id', 'kitchen-01']), /Invalid/);
});

test('production path reuses real launcher/dispatcher; it does not mock original cases or rewrite old sources', async () => {
  const source = await readFile(fileURLToPath(new URL('../scripts/scene-bench/continue-scene-experiment.mjs', import.meta.url)), 'utf8');
  assert.match(source, /await launchSim\(cfg/);
  assert.match(source, /await dispatchExperimentalTask\(/);
  assert.equal(source.includes('dependencies.launchSim'), false);
  assert.equal(source.includes('runSceneExperiment('), false);
  assert.match(source, /flag: 'wx'/);
});

test('real original batch is read-only and yields the explicitly authorized six-case continuation', async t => {
  const sourceBatch = '/home/user/.local/state/clawspine/scene-task-design/new-scene-tests.gsCnJxnE/kitchen-batch-v1';
  try { await readFile(joinPath(sourceBatch, 'experiment-freeze.json')); } catch (error) { if (error.code === 'ENOENT') { t.skip('external original research batch unavailable'); return; } throw error; }
  const data = await loadContinuationSource({ sourceBatch });
  assert.equal(Object.keys(data.inputs.value.hashes).length, 872);
  assert.equal(data.selection.carry.length, 4); assert.equal(data.selection.execute.length, 6);
  assert.equal(data.selection.execute[0].taskId, 'kitchen-05');
  assert.equal(data.manifest.value.tasks[4].initialConditions.robotSpawn.join(','), '2.5,-2,0,1.5707963267948966');
});
function joinPath(root, file) { return root + '/' + file; }
