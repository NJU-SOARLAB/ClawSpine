import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { smokeConfiguration, smokeModels, WHOLE_BODY_SMOKE_GOAL, readWholeBodyFacts } from '../scripts/scene-bench/run-whole-body-smoke.mjs';

test('single native smoke freezes a spoken goal and exact model roles, never a VLA fallback', () => {
  const cfg = smokeConfiguration([]);
  assert.equal(cfg.controlMode, 'whole_body'); assert.equal(cfg.skipBuild, true);
  assert.equal(cfg.sceneId, 'lightwheel-robocasa-kitchen-layout1-style1');
  assert.ok(WHOLE_BODY_SMOKE_GOAL.includes('一小段'));
  const models = smokeModels();
  for (const id of ['mission-operator', 'mission-agent', 'hr-whole-body', 'vision-observer']) assert.deepEqual(models[id], { provider: 'codex', model: 'gpt-6-astra' });
  assert.equal(models['hr-safeguard'].provider, 'deepseek-official');
  assert.equal(models['hr-manipulation'], undefined);
  for (const argv of [['--control-mode', 'vla'], ['--prepare-only'], ['--mission', 'hidden plan'], ['--api-key', 'not-allowed']]) assert.throws(() => smokeConfiguration(argv));
});

function fixture({ badIdentity = false, regression = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'whole-body-raw-facts-'));
  const identity = { robotId: 'g1', ownerId: 'owner', runId: 'run', sourceSessionId: 'whole-body-session', episodeId: 'episode', physicalInvocationId: 'call' };
  const events = [{ event: 'whole-body-segment-started', identity, vlaClientInstantiated: false },
    { event: 'core-release-acknowledged', identity: badIdentity ? { ...identity, ownerId: 'other' } : identity }];
  const samples = [1, 2].map((n, index) => ({
    pose: { position: { x: n * 0.1, y: 0, z: 0.78 } }, joints: { right_elbow_joint: { position: 0.2 * n } },
    execution: { executionId: 'exec', identity, skill: 'whole_body', status: index ? 'stopped' : 'active',
      controllerQuiescent: Boolean(index), wholeBodyControlSteps: regression && index ? 0 : n,
      request: { upperJointPositions: { right_elbow_joint: 0.4 }, velocity: { frame: 'body', vx: 0.1, vy: 0, wz: 0 }, durationMs: 1000 } },
  }));
  for (const [file, rows] of [['events.jsonl', events], ['audit.jsonl', samples]]) writeFileSync(join(root, file), rows.map(x => JSON.stringify(x)).join('\n') + '\n');
  return root;
}

test('raw body facts measure actual counters and exact release identity, not semantic success', async () => {
  const facts = await readWholeBodyFacts(fixture());
  assert.equal(facts.totals.wholeBodyControlSteps, 2);
  assert.equal(facts.totals.policyQueriesCompleted, 0);
  assert.equal(facts.nonzeroWholeBodyVelocityExecutions, 1);
  assert.equal(facts.executions[0].coreReleaseAcknowledged, true);
  assert.equal(facts.nativeClientInstantiated, false);
  assert.equal(facts.netPlanarDisplacementM, 0.1);
  assert.equal(facts.jointRanges.right_elbow_joint.max, 0.4);
  assert.equal(facts.semanticGoalJudgment, null);
  assert.equal((await readWholeBodyFacts(fixture({ badIdentity: true }))).executions[0].coreReleaseAcknowledged, false);
  await assert.rejects(readWholeBodyFacts(fixture({ regression: true })), /regressing/);
});
