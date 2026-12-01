import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { prepareReviewedKitchenManifest } from '../scripts/scene-bench/prepare-kitchen-experiment.mjs';
import { makeKitchenRuntimeCandidates } from '../scripts/scene-bench/kitchen-runtime-candidates.mjs';
import { publicRuntimeMissions } from '../scripts/scene-bench/runtime-evaluator.mjs';

// Uses the same actual scene fixture as the maintained evaluator regression.
const inventoryPath = '/home/user/.local/state/clawspine/kitchen-inspection/2026-09-12-NZLHhu/output/scene-inventory.json';
test('reviewed experiment preserves ten spoken goals and discloses below-gate feasibility', t => {
  let inventory;
  try { inventory = JSON.parse(readFileSync(inventoryPath)); }
  catch (error) { if (error.code === 'ENOENT') { t.skip('actual external research inventory not present'); return; } throw error; }
  const candidate = makeKitchenRuntimeCandidates(inventory, { inventorySha256: 'a'.repeat(64), sceneSourceSha256: 'b'.repeat(64), robotId: 'g1-sim' });
  const manifest = prepareReviewedKitchenManifest(candidate, []);
  assert.equal(manifest.tasks.length, 10);
  assert.equal(manifest.readiness.worldPlausibleCount, 6);
  assert.equal(manifest.readiness.materiallyUncertainWorldCount, 4);
  assert.equal(manifest.experiment.formalWorldAdmissionPassed, false);
  assert.equal(candidate.tasks[0].initialConditions.robotSpawn, null);
  assert.deepEqual(manifest.tasks.map(task => task.initialConditions.startId), ['B', 'A', 'B', 'C', 'A', 'B', 'C', 'C', 'A', 'B']);
  assert.deepEqual(manifest.tasks[0].initialConditions.robotSpawn, [0.9, -2, 0, Math.PI / 2]);
  const publicText = JSON.stringify(publicRuntimeMissions(manifest));
  for (const key of ['robotSpawn', 'jointPath', 'reviewResolution', 'privateJointBindings']) assert.equal(publicText.includes(key), false);
  assert.equal(manifest.tasks[9].humanRelease, undefined);
  assert.equal(manifest.tasks[9].difficulty.understandingPlanning.score, 2);
});
