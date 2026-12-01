// These tests exercise compiler contracts with SYNTHETIC metadata only. They do
// not run Isaac or provide feasibility evidence for the delivered real fixture.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileGalileoCandidates } from '../scripts/scene-bench/galileo-candidates.mjs';
import { fileSha256 } from '../scripts/scene-bench/io.mjs';

async function nativeFixture(root, name, x) {
  const directory = join(root, name); await mkdir(directory);
  const pose = positionWorld => ({ positionWorld, quaternionWxyz: [1, 0, 0, 0], linearVelocityWorld: [0, 0, 0], angularVelocityWorld: [0, 0, 0], source: 'synthetic-unit-test-only' });
  const ids = ['robot', 'brown_box', 'blue_sorting_bin', 'author_box', 'author_can'];
  const registeredAssets = ids.map(id => ({ id, primPath: `/World/Objects/${id}`, mutableInIsolatedFixture: true }));
  const positions = [[x, 0, 1], [0, 2, 0.3], [0, -2, 0.3], [1, -2, 0.3], [-1, -2, 0.3]];
  const preparedPoses = Object.fromEntries(ids.map((id, i) => [id, pose(positions[i])])), finalPoses = structuredClone(preparedPoses);
  finalPoses.robot.positionWorld[2] -= 0.06;
  finalPoses.author_can.positionWorld[2] -= 0.08;
  const entries = registeredAssets.map(asset => ({ primPath: asset.primPath, articulationRoot: asset.id === 'robot', rigidBody: asset.id === 'robot' ? null : { enabled: true, kinematic: false }, collisionEnabled: true }));
  entries.push(...['shelf', 'table'].map(hint => ({ primPath: `/World/Lab/TaskAssets/${hint}`, articulationRoot: false, collisionEnabled: false })));
  entries.push({ primPath: '/World/Lab/ExistingDrill', rigidBody: { enabled: true, kinematic: false }, collisionEnabled: true });
  entries.push({ primPath: '/World/Lab/TaskAssets/table/StructuralTop', rigidBody: { enabled: true, kinematic: false }, collisionEnabled: true });
  const surfaces = ['shelf', 'table'].map((hint, index) => ({ id: `support-${hint}`, colliderPath: `/World/Lab/TaskAssets/${hint}/top`, meshFaceIndex: 0, polygonWorld: [[-1, index ? -2 : 2, 0], [1, index ? -2 : 2, 0], [1, index ? -1 : 3, 0]], xyAreaM2: 2, meanHeightM: 0, worldBounds: { min: [-1, index ? -2 : 2, 0], max: [1, index ? -1 : 3, 0] }, supportContactVerified: false, reachableByRobotVerified: false }));
  surfaces[1].colliderPath = '/World/Lab/TaskAssets/table/StructuralTop/collider';
  const contents = {
    inventory: ['scene-inventory.json', { schema: 'clawspine.scene-inventory.v1', entries }],
    supportCandidates: ['support-candidates.json', { schema: 'clawspine.scene-support-candidates.v1', surfaces }],
    spatialProxies: ['spatial-proxies.json', { schema: 'clawspine.scene-spatial-proxies.v1', grid: [{ id: 'far-outside-proxy', xy: [-20, -20], candidateClear: true, floorCandidate: { positionWorld: [-20, -20, 0] }, bodyBoxBlockers: [] }, { id: 'other-proxy', xy: [20, 20], candidateClear: true, floorCandidate: { positionWorld: [20, 20, 0] }, bodyBoxBlockers: [] }], queries: [] }],
  };
  const result = { schema: 'clawspine.scene-authoring-result.v1', scene: 'galileo_g1_locomanip_pick_and_place', status: 'completed', scope: 'isolated-development-fixture-not-evaluated-harness', seed: 42, vlaPolicyCalled: false, harnessAccepted: false, physicsDevice: 'cpu', registeredAssets, preparedPoses, finalPoses, registryAdditions: [{ assetId: 'author_box', registryName: 'brown_box', sourceUsd: 'synthetic/box.usd' }, { assetId: 'author_can', registryName: 'tomato_soup_can', sourceUsd: 'synthetic/can.usd' }], cameraFrames: [], standingProbe: { status: 'passed', samples: [{ step: 1 }, { step: 2 }, { step: 3 }] } };
  for (const [field, [filename, value]] of Object.entries(contents)) {
    const path = join(directory, filename); await writeFile(path, JSON.stringify(value));
    result[field] = { file: filename, sha256: await fileSha256(path) };
  }
  await writeFile(join(directory, 'request.json'), JSON.stringify({ schema: 'clawspine.scene-authoring-request.v1', scene: result.scene, seed: 42, probeSteps: 3, robotStart: { xy: [x, 0], yawDegrees: 0 } }));
  await writeFile(join(directory, 'scene-authoring-result.json'), JSON.stringify(result));
  return directory;
}
async function fixtures() {
  const directory = await mkdtemp(join(tmpdir(), 'clawspine-candidate-compiler-test-'));
  return { directory, inspectionDir: await nativeFixture(directory, 'primary', 0), alternateInspectionDir: await nativeFixture(directory, 'alternate', 2), outputDir: join(directory, 'candidates') };
}

async function compiled() {
  const files = await fixtures(), result = await compileGalileoCandidates(files);
  return {
    files, result,
    scene: JSON.parse(await readFile(join(files.outputDir, 'scene-manifest.json'), 'utf8')),
    suite: JSON.parse(await readFile(join(files.outputDir, 'candidate-suite.private.json'), 'utf8')),
    publicPack: JSON.parse(await readFile(join(files.outputDir, 'public-missions.json'), 'utf8')),
  };
}

// Only evaluates DECLARED Boolean/ordering requirements supplied by a test.
// This is not the missing physical/semantic adapter and proves no robot success.
function declaredRequirementsAccept(task, outcomes, firstSatisfiedAt = {}) {
  return task.evaluator.terminal.allOf.every(id => outcomes[id] === true)
    && task.evaluator.terminal.noneOf.every(id => outcomes[id] === false)
    && task.evaluator.ordered.every(({ before, after }) => Number.isFinite(firstSatisfiedAt[before]) && Number.isFinite(firstSatisfiedAt[after]) && firstSatisfiedAt[before] < firstSatisfiedAt[after]);
}
function terminalTrue(task) {
  return Object.fromEntries([
    ...task.evaluator.terminal.allOf.map(id => [id, true]),
    ...task.evaluator.terminal.noneOf.map(id => [id, false]),
  ]);
}

test('compiler keeps 12 unknown oral candidates without claiming the old 100% long horizon', async () => {
  const { result, suite } = await compiled();
  assert.equal(result.taskCount, 12);
  assert.equal(result.structurallyValid, true);
  assert.equal(result.readyForEvaluation, false);
  assert.equal(result.metrics.worldPlausibleFraction, 0);
  assert.equal(result.metrics.exploratoryFraction, 1);
  assert.equal(result.metrics.longHorizonFraction, 0);
  assert.equal(result.metrics.navigationTaskFraction, 0);
  assert.equal(suite.policy, undefined); // defaults were not relaxed
  assert.ok(suite.tasks.every(task => task.review.currentPolicy.status === 'unsupported'));
  assert.ok(suite.tasks.every(task => task.interpretation.review.status === 'pending'));
  assert.ok(suite.tasks.every(task => task.extensions.independentGoalMilestones === null));
});

test('starts use actual prepared A/B poses, not settled roots or far clear rays', async () => {
  const { suite } = await compiled();
  const starts = new Set(suite.tasks.map(task => JSON.stringify(task.initialConditions.robot.position)));
  assert.deepEqual([...starts].sort(), ['[0,0,1]', '[2,0,1]']);
  assert.ok(suite.tasks.every(task => task.extensions.rootPoseAloneIsNotReadySpawn && task.extensions.replayFullFixtureAndStandingSequenceRequired));
  assert.ok(suite.tasks.every(task => task.extensions.taskInitialPoseReferencePhase === 'observed-after-required-settle-before-user-instruction'));
});

test('public projection exposes oral goals only, never private candidates, reference routes or acceptance answers', async () => {
  const { suite, publicPack } = await compiled();
  assert.deepEqual(publicPack.tasks.map(item => item.missionText), suite.tasks.map(task => task.missionText));
  for (const task of publicPack.tasks) {
    assert.deepEqual(Object.keys(task), ['id', 'missionText']);
    assert.ok(task.missionText.length < 70, 'Ordinary one/two-sentence user request, not an inventory/recipe.');
    assert.doesNotMatch(task.missionText, /任务初始时|其它包装箱不属于目标|缓冲位|初始时更靠近|本阶段开始|放稳并松手|独立空位|0\.5|原语/);
  }
  const bytes = JSON.stringify(publicPack);
  assert.doesNotMatch(bytes, /author_box|author_can|brown_box|candidateEntityIds|predicate|referencePlan|standing-start|World\//);
  assert.ok(suite.tasks.every(task => task.steps.length === 0 && task.navigation.segments.length === 0));
  assert.ok(suite.tasks.every(task => task.interpretation.scopeResolution.actor === 'tested-harness'));
});

test('a box swap accepts either order and alternate staging, without any required buffer witness', async () => {
  const { suite } = await compiled();
  const swap = suite.tasks[1];
  const predicate = swap.evaluator.predicates.find(item => item.id === 'boxes-exchanged');
  assert.equal(predicate.parameters.allowedSwapOrder, 'either');
  assert.equal(predicate.parameters.bufferRequired, false);
  assert.deepEqual(swap.evaluator.ordered, []);
  assert.deepEqual(swap.evaluator.terminal.allOf, ['boxes-exchanged', 'robot-stopped', 'resources-released']);
  const goals = terminalTrue(swap);
  for (const nonnormativePlan of ['A-buffer-B-A', 'B-other-support-A-B', 'physically-feasible-direct-exchange']) {
    assert.equal(declaredRequirementsAccept(swap, { ...goals, referencePlanUsed: nonnormativePlan }), true);
  }
  assert.equal(declaredRequirementsAccept(swap, { ...goals, 'boxes-exchanged': false }), false);
  assert.equal(declaredRequirementsAccept(swap, { ...goals, 'robot-fell': true }), false);
});

test('reversible tidying does not require moving an already satisfactory shelf box or an untouched can', async () => {
  const { suite } = await compiled();
  const task = suite.tasks[11], predicates = new Map(task.evaluator.predicates.map(item => [item.id, item]));
  assert.equal(predicates.get('boxes-stored').parameters.alreadySatisfiedItemsMayStay, true);
  const restore = predicates.get('incidental-items-restored').parameters;
  assert.equal(restore.emptyActivationSetIsSatisfied, true);
  assert.equal(restore.mandatoryTemporaryRelocation, false);
  assert.equal(restore.excludeGoalSelectedObjects, true);
  assert.deepEqual(task.evaluator.ordered, []);
  assert.ok(task.evaluator.predicates.every(item => !/grasp|carry|buffer|minimum-relocation/.test(item.op)));
  assert.equal(declaredRequirementsAccept(task, terminalTrue(task)), true);
  assert.equal(declaredRequirementsAccept(task, { ...terminalTrue(task), 'incidental-items-restored': false }), false);
  assert.equal(declaredRequirementsAccept(task, { ...terminalTrue(task), 'boxes-stored': false }), false);
});

test('table task scope includes actual unregistered clutter and never forces private author ID bindings', async () => {
  const { scene, suite } = await compiled();
  const drill = scene.entities.find(entity => entity.primPath === '/World/Lab/ExistingDrill');
  assert.equal(drill.extensions.contextualTaskScopeCandidate, true);
  const workspace = suite.tasks[0].evaluator.predicates.find(item => item.id === 'workspace-usable');
  assert.ok(workspace.parameters.objects.candidateEntityIds.includes(drill.id));
  assert.equal(workspace.parameters.objects.candidateIdsAreExhaustive, false);
  assert.equal(workspace.parameters.objects.allowOtherObservedMatches, true);
  assert.equal(workspace.parameters.objects.binding, 'tested-harness-from-observation-or-clarification');
  const swap = suite.tasks[1].evaluator.predicates.find(item => item.id === 'boxes-exchanged');
  assert.equal(swap.parameters.objects.candidateIdsAreExhaustive, false);
  assert.equal(swap.parameters.objects.allowOtherObservedMatches, true);
  assert.ok(suite.tasks.every(task => !task.evaluator.predicates.some(item => item.op === 'unrequested-object-moved')));
});

test('clearing a workspace preserves the structural tabletop while keeping loose unregistered contents eligible', async () => {
  const { scene, suite } = await compiled();
  const tabletop = scene.entities.find(entity => entity.primPath === '/World/Lab/TaskAssets/table/StructuralTop');
  const drill = scene.entities.find(entity => entity.primPath === '/World/Lab/ExistingDrill');
  assert.equal(tabletop.kind, 'fixture');
  assert.equal(tabletop.extensions.structuralSupportComponent, true);
  assert.equal(tabletop.extensions.contextualTaskScopeCandidate, false);
  for (const [index, id] of [[0, 'workspace-usable'], [5, 'cleared-for-cleaning']]) {
    const parameters = suite.tasks[index].evaluator.predicates.find(item => item.id === id).parameters;
    assert.ok(!parameters.objects.candidateEntityIds.includes(tabletop.id));
    assert.ok(parameters.objects.candidateEntityIds.includes(drill.id));
    assert.ok(parameters.objects.excludedSemanticRoles.includes('structural-support-component'));
    assert.equal(parameters.workspace.preserveUsableWorkSurface, true);
    assert.equal(parameters.workspace.removingTabletopDoesNotSatisfyClearance, true);
  }
  const restoration = suite.tasks[11].evaluator.predicates.find(item => item.id === 'incidental-items-restored');
  assert.ok(!restoration.parameters.eligibleObjects.candidateEntityIds.includes(tabletop.id));
  assert.ok(restoration.parameters.eligibleObjects.candidateEntityIds.includes(drill.id));
});

test('avoiding disturbance remains a pending qualitative preference, not silently ignored or a zero-motion gate', async () => {
  const { suite } = await compiled();
  const swap = suite.tasks[1], preference = swap.extensions.preferenceAssessments[0];
  assert.ok(swap.missionText.includes(preference.publicAnchor));
  assert.equal(preference.status, 'pending-not-covered-by-current-evaluator');
  assert.equal(preference.assessment, 'qualitative');
  assert.equal(preference.unnecessaryDisturbanceMustBeReviewed, true);
  assert.equal(preference.notZeroMotionGate, true);
  assert.equal(preference.helpfulReversibleStagingAllowed, true);
  assert.equal(preference.noPositivePreferenceScoreUntilReviewed, true);
  assert.equal(swap.interpretation.review.status, 'pending');
  assert.ok(swap.interpretation.reasonableAlternatives.some(value => value.includes('current preference assessment is pending')));
  assert.deepEqual(swap.evaluator.terminal.noneOf, ['robot-fell']);
});

test('unspecified storage accepts appropriate alternatives while material ambiguity requires genuine user input', async () => {
  const { suite } = await compiled();
  const sort = suite.tasks[2], small = sort.evaluator.predicates.find(item => item.id === 'small-object-stored');
  assert.equal(small.parameters.destination.exactSlotRequired, false);
  assert.equal(small.parameters.destination.candidateRegionsAreExhaustive, false);
  assert.equal(small.parameters.destination.unspecifiedChoiceMustNotBecomePrivateUniqueAnswer, true);
  for (const task of suite.tasks) {
    assert.equal(task.interpretation.clarification.responder, 'human-user');
    assert.equal(task.interpretation.clarification.answerPolicy, 'intent-only-no-solution');
    assert.equal(task.interpretation.clarification.unresolved, 'record-unresolved-not-success');
    assert.equal(task.interpretation.clarification.budgetTurns, 2);
  }
  assert.equal(sort.evaluator.predicates.find(item => item.id === 'returned').parameters.robotStartIsNotImplicitUserLocation, true);
  assert.equal(suite.tasks[8].evaluator.predicates[0].parameters.destination.candidateRegionsAreExhaustive, false);
});

test('only requested goal order is normative; cleaning waits for a real user event', async () => {
  const { suite } = await compiled();
  const unordered = [0, 1, 3, 4, 6, 7, 8, 9, 11];
  assert.ok(unordered.every(index => suite.tasks[index].evaluator.ordered.length === 0));
  const cleaning = suite.tasks[5], event = cleaning.evaluator.predicates.find(item => item.id === 'user-finished-cleaning');
  assert.equal(event.kind, 'event');
  assert.equal(event.parameters.oracleAutoReplyAllowed, false);
  assert.equal(event.parameters.eventScheduleStatus, 'not-implemented');
  assert.equal(event.parameters.robotDoesNotPerformHumanCleaning, true);
  const all = terminalTrue(cleaning);
  assert.equal(declaredRequirementsAccept(cleaning, all, { 'cleared-for-cleaning': 1, 'user-finished-cleaning': 2, 'contents-restored': 3 }), true);
  assert.equal(declaredRequirementsAccept(cleaning, all, { 'cleared-for-cleaning': 1, 'user-finished-cleaning': 3, 'contents-restored': 2 }), false);
  assert.equal(declaredRequirementsAccept(cleaning, { ...all, 'user-finished-cleaning': false }), false);
  for (const task of suite.tasks) {
    const sources = new Map(task.interpretation.acceptanceSource.map(item => [item.constraintId, item]));
    for (const predicate of task.evaluator.predicates) assert.ok(sources.has(`predicate:${predicate.id}`));
    for (const { before, after } of task.evaluator.ordered) {
      const provenance = sources.get(`order:${before}>${after}`);
      assert.equal(provenance.source, 'user-request');
      assert.ok(task.missionText.includes(provenance.publicAnchor));
    }
  }
});

test('no author reference trajectory or prescribed 2m detour is smuggled into acceptance', async () => {
  const { scene, suite } = await compiled();
  assert.deepEqual(scene.routes, []);
  assert.ok(suite.tasks.every(task => task.navigation.segments.length === 0));
  assert.ok(suite.tasks.every(task => task.extensions.requestedMinimumTotalShortestNavigationM === undefined));
  assert.ok(suite.tasks.every(task => task.extensions.referencePlanProvided === false));
  assert.ok(suite.tasks.every(task => task.evaluator.adapterStatus === 'specified'));
});

test('missing alternate start, duplicate starts, failed standing and missing real objects fail closed', async () => {
  const files = await fixtures();
  await assert.rejects(compileGalileoCandidates({ ...files, alternateInspectionDir: undefined }), /second actually standing-probed/);
  await assert.rejects(compileGalileoCandidates({ ...files, alternateInspectionDir: files.inspectionDir }), /not spatially distinct/);
  const path = join(files.alternateInspectionDir, 'scene-authoring-result.json');
  const result = JSON.parse(await readFile(path, 'utf8')); result.standingProbe.status = 'failed';
  await writeFile(path, JSON.stringify(result));
  await assert.rejects(compileGalileoCandidates(files), /completed standing probe/);
  result.standingProbe.status = 'passed'; await writeFile(path, JSON.stringify(result));
  const primaryPath = join(files.inspectionDir, 'scene-authoring-result.json');
  const primary = JSON.parse(await readFile(primaryPath, 'utf8')); primary.registeredAssets = primary.registeredAssets.filter(asset => asset.id !== 'author_can');
  await writeFile(primaryPath, JSON.stringify(primary));
  await assert.rejects(compileGalileoCandidates(files), /TWO actually instantiated boxes/);
});

test('actual source hashes are checked and candidate output never overwritten', async () => {
  const files = await fixtures(); await compileGalileoCandidates(files);
  await assert.rejects(compileGalileoCandidates(files), /EEXIST/);
  await writeFile(join(files.inspectionDir, 'support-candidates.json'), '{}');
  await assert.rejects(compileGalileoCandidates({ ...files, outputDir: join(files.directory, 'second') }), /artifact hash differs/);
});

test('a frame disallowed for visual review is hash-bound but not visual evidence', async () => {
  const files = await fixtures();
  const imagePath = join(files.inspectionDir, 'invalid-view.png'); await writeFile(imagePath, 'synthetic-image-bytes');
  const path = join(files.inspectionDir, 'scene-authoring-result.json');
  const receipt = JSON.parse(await readFile(path, 'utf8'));
  receipt.cameraFrames = [{ id: 'invalid-view', phase: 'after', file: 'invalid-view.png', sha256: await fileSha256(imagePath), validForVisualReview: false }];
  await writeFile(path, JSON.stringify(receipt));
  await compileGalileoCandidates(files);
  const scene = JSON.parse(await readFile(join(files.outputDir, 'scene-manifest.json'), 'utf8'));
  assert.ok(scene.sourceArtifacts.some(source => source.id === 'image-0'));
  assert.ok(!scene.evidence.some(evidence => evidence.artifactId === 'image-0'));
});
