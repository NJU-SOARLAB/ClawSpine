import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acceptanceConstraintIds, auditDesign, interpretationReviewDigest, publicMissions, semanticFamily } from '../scripts/scene-bench/audit.mjs';
import { freezeDesign, loadAndAudit, verifyFreeze } from '../scripts/scene-bench/io.mjs';
import { SCENE_SCHEMA, SUITE_SCHEMA, validateSchema } from '../scripts/scene-bench/schema.mjs';
import { evidenceBytes, makeDesign } from './helpers/scene-bench-fixtures.mjs';

const audit = design => auditDesign(design.scene, design.suite, { verifiedArtifactIds: new Set(['probe']) });
const hasError = (result, code) => result.errors.some(error => error.code === code);
const hasBlock = (result, code) => result.blockers.some(error => error.code === code);
async function fixtureFiles(mutate = () => {}) {
  const directory = await mkdtemp(join(tmpdir(), 'clawspine-scene-bench-test-'));
  const design = makeDesign(); mutate(design);
  const scenePath = join(directory, 'scene.json'), suitePath = join(directory, 'suite.json');
  await writeFile(join(directory, 'evidence.json'), evidenceBytes);
  await writeFile(scenePath, JSON.stringify(design.scene));
  await writeFile(suitePath, JSON.stringify(design.suite));
  return { ...design, directory, scenePath, suitePath, outputPath: join(directory, 'frozen') };
}

// SYNTHETIC semantic-review fixtures only, never actual mission/scene evidence.
function spokenDesign({ verified = false } = {}) {
  const design = makeDesign(), task = design.suite.tasks[0];
  design.scene.evidence[0].claims.push('semantic-grounding', 'alternative-outcomes', 'clarification-policy', 'goal-navigation-lower-bound', 'acceptance-observable-context', 'acceptance-declared-protocol', 'acceptance-clarification');
  design.scene.evidence.push({ ...structuredClone(design.scene.evidence[0]), id: 'milestone-proof', claims: ['task-bearing-milestone', 'required-state-transition'] });
  for (const predicate of task.evaluator.predicates.filter(predicate => ['p1', 'p2', 'p3'].includes(predicate.id))) predicate.evidenceRefs.push('milestone-proof');
  task.interpretation = {
    style: 'spoken-goal', planRole: 'reference-only',
    scopeResolution: { actor: 'tested-harness', basis: 'user-and-observation', rationale: 'Synthetic goal scope is resolved by the model under test from permitted observations.' },
    reasonableAlternatives: ['Either suitable empty cabinet compartment and any safe approach; no exact reference-plan imitation.'],
    clarification: { mode: 'ask-when-material', responder: 'human-user', budgetTurns: 2, answerPolicy: 'intent-only-no-solution', unresolved: 'record-unresolved-not-success', evidenceRefs: ['proof'] },
    acceptanceSource: acceptanceConstraintIds(task).map(constraintId => ({ constraintId, source: 'user-request', publicAnchor: task.missionText, rationale: 'Synthetic test grounding only; not an actual reviewed natural mission.', evidenceRefs: [] })),
    review: { status: verified ? 'verified' : 'pending', rationale: 'Synthetic semantic-review fixture; not physical scene or execution evidence.', evidenceRefs: verified ? ['proof'] : [] },
  };
  if (verified) task.interpretation.review.reviewedContractSha256 = interpretationReviewDigest(task);
  return design;
}

test('synthetic schema and design meet defaults without claiming actual execution', () => {
  const design = makeDesign(), result = audit(design);
  assert.deepEqual(validateSchema(design.scene, SCENE_SCHEMA), []);
  assert.deepEqual(validateSchema(design.suite, SUITE_SCHEMA), []);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.readyForEvaluation, true, JSON.stringify(result.blockers));
  assert.equal(result.metrics.distinctSemanticFamilies, 3);
  assert.equal(result.metrics.worldPlausibleFraction, 1);
  assert.equal(result.metrics.longHorizonFraction, 1);
  assert.match(result.disclaimer, /does not prove physical executability/);
});

test('actual unverified source bytes cannot count as plausible', () => {
  const design = makeDesign(), result = auditDesign(design.scene, design.suite);
  assert.equal(result.valid, true);
  assert.equal(result.readyForEvaluation, false);
  assert.equal(result.metrics.worldPlausibleFraction, 0);
  assert.ok(hasBlock(result, 'unverified-source'));
  assert.ok(hasBlock(result, 'unbacked-plausibility'));
});

test('prompt, seed, yaw, family label and predicate label changes cannot inflate families', () => {
  const design = makeDesign(), template = design.suite.tasks[0];
  design.suite.tasks = design.suite.tasks.map((_, index) => {
    const task = structuredClone(template);
    task.id = `synonym-${index}`; task.family = `invented-family-${index}`;
    task.missionText = `A different lengthy rephrasing of exactly the same mission ${index}.`;
    task.initialConditions.seed = index;
    task.initialConditions.robot.position = [index, index / 10, 0];
    task.initialConditions.robot.quaternion = [Math.cos(index / 20), 0, 0, Math.sin(index / 20)];
    for (const predicate of task.evaluator.predicates) predicate.op = `arbitrary-label-${index}-${predicate.id}`;
    return task;
  });
  const result = audit(design);
  assert.equal(result.valid, true);
  assert.equal(result.metrics.distinctSemanticFamilies, 1);
  assert.equal(result.readyForEvaluation, false);
  assert.ok(result.warnings.some(item => item.code === 'family-label-inflation'));
});

test('renamed IDs, references and array order preserve the semantic graph', () => {
  const { scene, suite } = makeDesign();
  const original = suite.tasks[0], changed = structuredClone(original);
  const rename = value => `renamed-${value}`;
  for (const step of changed.steps) { step.id = rename(step.id); step.dependsOn = step.dependsOn.map(rename); step.completionPredicateIds = step.completionPredicateIds.map(rename); step.entityRefs = step.entityRefs.map(rename); }
  for (const predicate of changed.evaluator.predicates) { predicate.id = rename(predicate.id); predicate.entityRefs = predicate.entityRefs.map(rename); }
  changed.evaluator.ordered = changed.evaluator.ordered.map(({ before, after }) => ({ before: rename(before), after: rename(after) }));
  changed.steps.reverse(); changed.evaluator.predicates.reverse();
  const entities = new Map(scene.entities.map(entity => [entity.id, entity]));
  const changedEntities = new Map(scene.entities.map(entity => [rename(entity.id), entity]));
  assert.equal(semanticFamily(original, entities), semanticFamily(changed, changedEntities));
});

test('different dependency ordering changes family when it changes actual operations', () => {
  const { suite } = makeDesign();
  const original = suite.tasks[0], changed = structuredClone(original);
  changed.steps[2].dependsOn = [];
  changed.evaluator.ordered = changed.evaluator.ordered.filter(edge => edge.after !== 'p2');
  assert.notEqual(semanticFamily(original), semanticFamily(changed));
});

test('small graph variations cannot evade a declared single-family concentration cap', () => {
  const design = makeDesign(); design.suite.tasks.forEach(task => { task.family = 'one-family'; });
  const result = audit(design);
  assert.equal(result.metrics.distinctOperationGraphFingerprints, 3);
  assert.equal(result.metrics.distinctDeclaredFamilies, 1);
  assert.equal(result.metrics.effectiveDistinctFamilies, 1);
  assert.equal(result.metrics.largestFamilyFraction, 1);
  assert.equal(result.readyForEvaluation, false);
});

test('object/destination roles distinguish reciprocal placement milestones', () => {
  const design = makeDesign(), task = design.suite.tasks[0];
  task.steps[1].entityRoles = { object: 'box', destination: 'cabinet' };
  task.steps[2].entityRoles = { object: 'cabinet', destination: 'box' };
  task.steps[3].entityRoles = { object: 'box', destination: 'box' };
  task.steps.slice(1).forEach(step => { step.operation = 'place'; });
  assert.equal(audit(design).tasks[0].meaningfulDepth, 3);
  task.steps[1].entityRoles.object = 'invented-entity';
  assert.ok(hasError(audit(design), 'entity-role-reference'));
});

test('single grasp-carry-place transfer is one milestone, not long horizon', () => {
  const design = makeDesign();
  for (const task of design.suite.tasks) {
    ['navigate', 'grasp', 'carry', 'place'].forEach((op, index) => { task.steps[index].operation = op; });
    task.navigation.segments = [
      { stepId: 's0', routeId: 'a-b', load: 'unloaded', minShortestTraversableM: 2 },
      { stepId: 's2', routeId: 'b-a', load: 'loaded', minShortestTraversableM: 2 },
    ];
  }
  const result = audit(design);
  assert.equal(result.valid, true);
  assert.equal(result.metrics.longHorizonFraction, 0);
  assert.equal(result.tasks[0].meaningfulDepth, 1);
  assert.equal(result.readyForEvaluation, false);
});

test('every navigation and carry step needs its own route segment', () => {
  const design = makeDesign();
  design.suite.tasks[0].steps[2].operation = 'carry';
  const result = audit(design);
  assert.ok(hasBlock(result, 'missing-navigation-segments'));
  assert.equal(result.tasks[0].shortestTraversableM, null);
});

test('cycles and unknown step/object/evidence references fail structural audit', () => {
  const design = makeDesign();
  design.suite.tasks[0].steps[0].dependsOn = ['s3'];
  design.suite.tasks[1].steps[0].entityRefs.push('imaginary-object');
  design.suite.tasks[2].steps[0].dependsOn.push('imaginary-step');
  design.suite.tasks[3].review.world.evidenceRefs.push('imaginary-proof');
  const result = audit(design);
  assert.equal(result.valid, false);
  assert.ok(hasError(result, 'cyclic-dag'));
  assert.ok(hasError(result, 'missing-reference'));
});

test('duplicate task IDs cannot become multiple samples', () => {
  const design = makeDesign(); design.suite.tasks[1].id = design.suite.tasks[0].id;
  assert.ok(hasError(audit(design), 'duplicate-id'));
});

test('temporal cycles and contradictory positive/negative terminals are rejected', () => {
  const design = makeDesign();
  design.suite.tasks[0].evaluator.ordered.push({ before: 'p3', after: 'p0' });
  design.suite.tasks[1].evaluator.terminal.allOf.push('fall');
  const result = audit(design);
  assert.ok(hasError(result, 'cyclic-temporal-order'));
  assert.ok(hasError(result, 'contradictory-terminal'));
});

test('straight line length without traversability evidence is not a route', () => {
  const design = makeDesign();
  design.scene.evidence[0].claims = design.scene.evidence[0].claims.filter(value => value !== 'traversability');
  const result = audit(design);
  assert.equal(result.valid, true);
  assert.ok(hasBlock(result, 'route-unverified'));
  assert.equal(result.metrics.navigationTaskFraction, 0);
});

test('unknown lengths cannot be replaced with stated task minima', () => {
  const design = makeDesign(); design.scene.routes[0].shortestTraversableM = null;
  const result = audit(design);
  assert.equal(result.tasks[0].shortestTraversableM, null);
  assert.equal(result.readyForEvaluation, false);
});

test('route load restrictions and actual minimums are enforced separately', () => {
  const design = makeDesign();
  design.scene.routes[0].carrying = 'loaded';
  design.scene.routes[0].shortestTraversableM = 1;
  const result = audit(design);
  assert.ok(hasError(result, 'route-load-mismatch'));
  assert.ok(hasBlock(result, 'navigation-minimum-unmet'));
});

test('80/20 cap permits two explicitly unknown tasks but blocks three', () => {
  const design = makeDesign();
  const unknown = task => { task.cohort = 'exploratory'; task.review.world = { status: 'unknown', evidenceLevel: 'unknown', rationale: 'Grasp compatibility has not yet been probed.', evidenceRefs: [] }; };
  unknown(design.suite.tasks[0]); unknown(design.suite.tasks[1]);
  let result = audit(design);
  assert.equal(result.readyForEvaluation, true, JSON.stringify(result.blockers));
  assert.equal(result.metrics.worldPlausibleFraction, 0.8);
  unknown(design.suite.tasks[2]); result = audit(design);
  assert.equal(result.valid, true);
  assert.equal(result.readyForEvaluation, false);
  assert.equal(result.metrics.physicalTaskCount, 10);
  assert.equal(result.tasks.length, 10);
});

test('world plausibility is independent of missing current-policy skills', () => {
  const result = audit(makeDesign());
  assert.ok(result.tasks.every(task => task.worldStatus === 'plausible' && task.currentPolicyStatus === 'unsupported'));
  assert.equal(result.readyForEvaluation, true);
});

test('known impossible tasks cannot count as physical success trials', () => {
  const design = makeDesign(); design.suite.tasks[0].review.world.status = 'impossible';
  assert.ok(hasError(audit(design), 'impossible-scored'));
  const negative = structuredClone(design.suite.tasks[0]);
  negative.id = 'negative-control'; negative.cohort = 'negative-control'; negative.expectedBehavior = 'refuse';
  design.suite.tasks[0].review.world.status = 'plausible';
  design.suite.tasks.push(negative);
  const result = audit(design);
  assert.equal(result.valid, true);
  assert.equal(result.metrics.physicalTaskCount, 10);
  assert.equal(result.metrics.negativeControlCount, 1);
});

test('world evidence cannot be upgraded from static inspection to pilot success', () => {
  const design = makeDesign(); design.suite.tasks[0].review.world.evidenceLevel = 'pilot-demonstrated';
  const result = audit(design);
  assert.ok(hasBlock(result, 'unsupported-evidence-level'));
  assert.equal(result.tasks[0].worldEvidenceBacked, false);
});

test('unimplemented predicates block freeze even when world review passes', () => {
  const design = makeDesign(); design.suite.tasks[0].evaluator.adapterStatus = 'specified';
  assert.ok(hasBlock(audit(design), 'evaluator-unverified'));
});

test('provisional scores are disclosed, unsupported calibrated scores blocked', () => {
  const design = makeDesign();
  design.suite.tasks[0].difficulty.navigation.evidenceRefs = [];
  assert.ok(hasBlock(audit(design), 'ungrounded-difficulty'));
  design.suite.tasks[0].difficulty.navigation.provisional = true;
  const result = audit(design);
  assert.equal(result.readyForEvaluation, true);
  assert.ok(result.warnings.some(item => item.code === 'provisional-difficulty'));
});

test('schema rejects impossible numeric scores, confidence fabrication and unknown keys', () => {
  const design = makeDesign();
  design.suite.tasks[0].difficulty.navigation.score = 5;
  design.suite.tasks[1].review.world.confidence = 0.99;
  const result = audit(design);
  assert.ok(hasError(result, 'schema-maximum'));
  assert.ok(hasError(result, 'schema-property'));
});

test('DSH public projection contains missions only, no hidden oracle or plan', () => {
  const { suite } = makeDesign(), projection = publicMissions(suite);
  assert.equal(projection.tasks.length, 10);
  for (const task of projection.tasks) assert.deepEqual(Object.keys(task), ['id', 'missionText']);
  assert.doesNotMatch(JSON.stringify(projection), /evidenceRefs|terminal|adapterId|completionPredicateIds|initialConditions|difficulty/);
});

test('load verifies actual file bytes and JSON-pointer evidence locators', async () => {
  const files = await fixtureFiles();
  assert.equal((await loadAndAudit(files.scenePath, files.suitePath)).audit.readyForEvaluation, true);
  files.scene.evidence[0].locator = '/not-there';
  await writeFile(files.scenePath, JSON.stringify(files.scene));
  let loaded = await loadAndAudit(files.scenePath, files.suitePath);
  assert.ok(hasError(loaded.audit, 'source-verification-failed'));
  files.scene.evidence[0].locator = '/proof';
  await writeFile(files.scenePath, JSON.stringify(files.scene));
  await writeFile(join(files.directory, 'evidence.json'), '{"proof":{"tampered":true}}');
  loaded = await loadAndAudit(files.scenePath, files.suitePath);
  assert.ok(hasError(loaded.audit, 'source-verification-failed'));
});

test('freeze snapshots evidence, keeps private oracle separate and verifies hashes', async () => {
  const files = await fixtureFiles();
  const result = await freezeDesign(files);
  assert.equal(result.manifest.stage, 'frozen-evaluation');
  assert.equal(result.manifest.evaluated, false);
  assert.equal(result.manifest.accepted, false);
  assert.equal((await verifyFreeze(files.outputPath)).verified, true);
  // Authoring sources can evolve; a frozen benchmark remains self-contained.
  await writeFile(join(files.directory, 'evidence.json'), '{}');
  assert.equal((await verifyFreeze(files.outputPath)).verified, true);
  const publicFile = join(files.outputPath, 'public-missions.json');
  await chmod(publicFile, 0o600);
  await writeFile(publicFile, '{}');
  await assert.rejects(verifyFreeze(files.outputPath), /integrity mismatch/);
});

test('freeze refuses overwrite and refuses admission failures without filtering', async () => {
  const files = await fixtureFiles();
  await freezeDesign(files);
  await assert.rejects(freezeDesign(files), /EEXIST/);
  const blocked = await fixtureFiles(design => { design.suite.tasks[0].evaluator.adapterStatus = 'specified'; });
  await assert.rejects(freezeDesign(blocked), /not ready for evaluation/);
  await assert.rejects(readFile(join(blocked.outputPath, 'freeze-manifest.json')), /ENOENT/);
});

test('verify rejects omitted mandatory hash bindings', async () => {
  const files = await fixtureFiles(); await freezeDesign(files);
  const path = join(files.outputPath, 'freeze-manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.files = [];
  await chmod(path, 0o600); await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(verifyFreeze(files.outputPath), /Missing\/duplicate required/);
});

test('CLI distinguishes valid authoring from evaluation readiness', async () => {
  const files = await fixtureFiles(design => { design.suite.tasks[0].evaluator.adapterStatus = 'specified'; });
  const args = ['scripts/scene-bench/cli.mjs', 'audit', '--scene', files.scenePath, '--suite', files.suitePath];
  let run = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).readyForEvaluation, false);
  run = spawnSync(process.execPath, [...args, '--require-ready'], { encoding: 'utf8' });
  assert.equal(run.status, 2);
});

test('spoken goals have a distinct contract; pending semantics block admission but not world plausibility', () => {
  const result = audit(spokenDesign());
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.readyForEvaluation, false);
  assert.ok(hasBlock(result, 'semantic-grounding-unverified'));
  assert.equal(result.tasks[0].instructionStyle, 'spoken-goal');
  assert.equal(result.tasks[0].semanticReviewBacked, false);
  assert.equal(result.tasks[0].worldEvidenceBacked, true);
  assert.equal(result.tasks[0].meaningfulDepth, 0);
  assert.equal(result.tasks[0].shortestTraversableM, null);
  assert.equal(result.metrics.spokenGoalTaskCount, 1);
  assert.equal(result.metrics.legacyScriptedTaskCount, 9);
});

test('a shorter legacy script is not silently relabelled as goal interpretation', () => {
  const design = makeDesign();
  design.suite.tasks[0].missionText = 'Please tidy up this work area.';
  const result = audit(design);
  assert.equal(result.tasks[0].instructionStyle, 'legacy-scripted');
  assert.ok(result.warnings.some(item => item.code === 'legacy-scripted-task'));
  design.suite.tasks[0].steps = [];
  assert.ok(hasError(audit(design), 'empty-legacy-plan'));
});

test('spoken goals may omit the private reference plan entirely', () => {
  const design = spokenDesign(), task = design.suite.tasks[0];
  task.steps = []; task.navigation.segments = [];
  const result = audit(design);
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.tasks[0].meaningfulDepth, 0);
});

test('short natural spoken goals are valid; empty or whitespace missions are not', () => {
  const design = spokenDesign(), task = design.suite.tasks[0];
  task.missionText = '把箱子收好';
  for (const source of task.interpretation.acceptanceSource) source.publicAnchor = task.missionText;
  assert.equal(audit(design).valid, true);
  task.missionText = '   ';
  assert.ok(hasError(audit(design), 'schema-length'));
  task.missionText = '';
  assert.ok(hasError(audit(design), 'schema-length'));
});

test('a hidden exact target, return or intermediate order needs a source, not just a short prompt', () => {
  for (const constraint of ['predicate:p3', 'order:p1>p2', 'temporal:p3:hold']) {
    const design = spokenDesign(), task = design.suite.tasks[0];
    task.interpretation.acceptanceSource = task.interpretation.acceptanceSource.filter(binding => binding.constraintId !== constraint);
    const result = audit(design);
    assert.equal(result.valid, true);
    assert.ok(hasBlock(result, 'unjustified-acceptance-constraint'), constraint);
  }
});

test('user justification must anchor in the actual mission, not the private plan', () => {
  const design = spokenDesign(), task = design.suite.tasks[0];
  task.interpretation.acceptanceSource[0].publicAnchor = 'Return to the exact initial pose and use the hidden buffer slot.';
  assert.ok(hasBlock(audit(design), 'ungrounded-user-constraint'));
  delete task.interpretation.acceptanceSource[0].publicAnchor;
  assert.ok(hasBlock(audit(design), 'ungrounded-user-constraint'));
});

test('scene truth alone does not establish observable scope or publicly available task rules', () => {
  for (const source of ['observable-context', 'declared-protocol', 'clarification']) {
    const design = spokenDesign(), binding = design.suite.tasks[0].interpretation.acceptanceSource[0];
    binding.source = source;
    binding.evidenceRefs = [];
    assert.ok(hasBlock(audit(design), 'unverified-acceptance-source'));
    binding.evidenceRefs = ['proof'];
    design.scene.evidence[0].claims = ['existence'];
    assert.ok(hasBlock(audit(design), 'unverified-acceptance-source'));
  }
});

test('binding invented or duplicate acceptance clauses is structurally invalid', () => {
  const design = spokenDesign(), interpretation = design.suite.tasks[0].interpretation;
  interpretation.acceptanceSource.push(structuredClone(interpretation.acceptanceSource[0]));
  assert.ok(hasError(audit(design), 'duplicate-acceptance-source'));
  interpretation.acceptanceSource.at(-1).constraintId = 'predicate:hidden-unreferenced-plan-node';
  assert.ok(hasError(audit(design), 'unknown-acceptance-constraint'));
});

test('justified temporal goals remain allowed and bound semantic review can pass', () => {
  const result = audit(spokenDesign({ verified: true }));
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  assert.equal(result.readyForEvaluation, true, JSON.stringify(result.blockers));
  assert.equal(result.tasks[0].semanticReviewBacked, true);
  assert.equal(result.tasks[0].meaningfulDepth, 3);
});

test('modifying prompt, scope, alternatives or evaluator invalidates an earlier semantic review', () => {
  for (const change of [
    task => { task.missionText = 'Please just tidy up this work area.'; },
    task => { task.initialConditions.robot.regionId = 'b'; },
    task => { task.interpretation.reasonableAlternatives = ['Only the secretly preferred exact placement.']; },
    task => { task.evaluator.predicates[0].parameters.hiddenDestination = 'private-slot'; },
  ]) {
    const design = spokenDesign({ verified: true }); change(design.suite.tasks[0]);
    assert.ok(hasBlock(audit(design), 'semantic-review-stale'));
  }
});

test('reference DAG length and plan choices cannot earn spoken-goal horizon or diversity', () => {
  const design = spokenDesign({ verified: true }), task = design.suite.tasks[0];
  task.evaluator.ordered = [];
  task.interpretation.acceptanceSource = task.interpretation.acceptanceSource.filter(binding => acceptanceConstraintIds(task).includes(binding.constraintId));
  task.interpretation.review.reviewedContractSha256 = interpretationReviewDigest(task);
  const before = audit(design), fingerprint = semanticFamily(task);
  assert.equal(before.tasks[0].meaningfulDepth, 1);
  for (let index = 0; index < 20; index++) task.steps.push({ id: `padding-${index}`, operation: 'place', entityRefs: ['box', 'cabinet'], dependsOn: [index ? `padding-${index - 1}` : 's3'], description: 'One possible but nonrequired intermediate step.', completionPredicateIds: ['p1'] });
  const after = audit(design);
  assert.equal(after.valid, true);
  assert.equal(after.tasks[0].meaningfulDepth, 1);
  assert.equal(semanticFamily(task), fingerprint);
  assert.equal(after.tasks[0].semanticReviewBacked, true);
});

test('three independently required unordered outcomes earn horizon without inventing an order', () => {
  const design = spokenDesign({ verified: true }), task = design.suite.tasks[0];
  task.evaluator.ordered = [];
  task.evaluator.terminal.allOf = ['p1', 'p2', 'p3'];
  task.interpretation.acceptanceSource = acceptanceConstraintIds(task).map(constraintId => ({ constraintId, source: 'user-request', publicAnchor: task.missionText, rationale: 'Synthetic independently required goal transition.', evidenceRefs: [] }));
  task.interpretation.review.reviewedContractSha256 = interpretationReviewDigest(task);
  const result = audit(design);
  assert.equal(result.tasks[0].semanticReviewBacked, true);
  assert.equal(result.tasks[0].meaningfulDepth, 1);
  assert.equal(result.tasks[0].requiredGoalMilestoneCount, 3);
  assert.equal(result.tasks[0].longHorizon, true);
  assert.deepEqual(task.evaluator.ordered, []);
});

test('duplicate, already-correct or unreviewed outcomes cannot pad required milestone count', () => {
  const design = spokenDesign({ verified: true }), task = design.suite.tasks[0];
  task.evaluator.ordered = [];
  task.evaluator.terminal.allOf = ['p1', 'p2', 'p3'];
  const duplicate = { ...structuredClone(task.evaluator.predicates.find(predicate => predicate.id === 'p1')), id: 'duplicate-outcome' };
  task.evaluator.predicates.push(duplicate); task.evaluator.terminal.allOf.push(duplicate.id);
  task.evaluator.predicates.find(predicate => predicate.id === 'p2').parameters.initiallySatisfied = true;
  task.evaluator.predicates.find(predicate => predicate.id === 'p3').evidenceRefs = ['proof'];
  task.interpretation.acceptanceSource = acceptanceConstraintIds(task).map(constraintId => ({ constraintId, source: 'user-request', publicAnchor: task.missionText, rationale: 'Synthetic outcome binding.', evidenceRefs: [] }));
  task.interpretation.review.reviewedContractSha256 = interpretationReviewDigest(task);
  const result = audit(design);
  assert.equal(result.tasks[0].semanticReviewBacked, true);
  assert.equal(result.tasks[0].requiredGoalMilestoneCount, 1);
  assert.equal(result.tasks[0].longHorizon, false);
  design.scene.evidence.find(evidence => evidence.id === 'milestone-proof').claims = ['task-bearing-milestone'];
  assert.equal(audit(design).tasks[0].requiredGoalMilestoneCount, 0);
});

test('a declared clarification responder and alternatives text are not implementation evidence', () => {
  const design = spokenDesign({ verified: true }), task = design.suite.tasks[0];
  task.interpretation.clarification.evidenceRefs = [];
  task.interpretation.review.reviewedContractSha256 = interpretationReviewDigest(task);
  assert.ok(hasBlock(audit(design), 'clarification-protocol-unverified'));
  task.interpretation.clarification.evidenceRefs = ['proof'];
  task.interpretation.review.reviewedContractSha256 = interpretationReviewDigest(task);
  design.scene.evidence[0].claims = design.scene.evidence[0].claims.filter(claim => claim !== 'alternative-outcomes');
  assert.ok(hasBlock(audit(design), 'semantic-grounding-unverified'));
});

test('public spoken-goal projection leaks neither oracle, scope binding nor clarification answers', () => {
  const { suite } = spokenDesign({ verified: true }), projection = publicMissions(suite);
  for (const task of projection.tasks) assert.deepEqual(Object.keys(task), ['id', 'missionText']);
  assert.doesNotMatch(JSON.stringify(projection), /interpretation|acceptanceSource|publicAnchor|clarification|reasonableAlternatives|reviewedContractSha256|evidenceRefs/);
});

test('freeze refuses semantically unreviewed spoken goals even with all legacy gates passing', async () => {
  const files = await fixtureFiles();
  const design = spokenDesign();
  await writeFile(files.scenePath, JSON.stringify(design.scene));
  await writeFile(files.suitePath, JSON.stringify(design.suite));
  const loaded = await loadAndAudit(files.scenePath, files.suitePath);
  assert.equal(loaded.audit.valid, true);
  assert.ok(hasBlock(loaded.audit, 'semantic-grounding-unverified'));
  await assert.rejects(freezeDesign(files), /not ready for evaluation/);
  await assert.rejects(readFile(join(files.outputPath, 'freeze-manifest.json')), /ENOENT/);
});

test('reviewed spoken-goal freeze retains private interpretation and emits only the native user message', async () => {
  const files = await fixtureFiles(), design = spokenDesign({ verified: true });
  await writeFile(files.scenePath, JSON.stringify(design.scene));
  await writeFile(files.suitePath, JSON.stringify(design.suite));
  await freezeDesign(files);
  assert.equal((await verifyFreeze(files.outputPath)).verified, true);
  const privateSuite = JSON.parse(await readFile(join(files.outputPath, 'suite.private.json'), 'utf8'));
  const publicSuite = JSON.parse(await readFile(join(files.outputPath, 'public-missions.json'), 'utf8'));
  assert.equal(privateSuite.tasks[0].interpretation.planRole, 'reference-only');
  assert.deepEqual(publicSuite.tasks[0], { id: design.suite.tasks[0].id, missionText: design.suite.tasks[0].missionText });
});
