#!/usr/bin/env node
// Offline OUTER task authoring only. Public projection is exactly id + speech.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { publicRuntimeMissions, validateRuntimeManifest } from './runtime-evaluator.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const dimensions = ['navigation', 'manipulation', 'perception', 'understandingPlanning', 'mobileManipulationCoupling'];

export function makeKitchenRuntimeCandidates(inventory, { inventorySha256, sceneSourceSha256, robotId = 'g1' }) {
  if (inventory.schema !== 'clawspine.kitchen-asset-inventory.v1' || inventory.metersPerUnit !== 1 || inventory.upAxis !== 'Z') throw new Error('Requires the actual Z-up metre-scale kitchen USD inventory');
  const joints = {};
  const bind = (name, path) => {
    const index = inventory.entries.findIndex(entry => entry.primPath === path);
    const entry = inventory.entries[index], physics = entry?.physicsAttributes;
    if (!entry?.joint || physics?.['physics:jointEnabled'] !== true || !['PhysicsRevoluteJoint', 'PhysicsPrismaticJoint'].includes(entry.type)) throw new Error(`No actual enabled scalar joint: ${path}`);
    const unit = entry.type === 'PhysicsRevoluteJoint' ? 'rad' : 'm', scale = unit === 'rad' ? Math.PI / 180 : 1;
    const lower = physics['physics:lowerLimit'] * scale, upper = physics['physics:upperLimit'] * scale;
    if (!Number.isFinite(lower) || !Number.isFinite(upper) || upper <= lower) throw new Error(`Unusable joint limits ${path}`);
    joints[name] = { jointPath: path, unit, lower, upper, inventoryPointer: `/entries/${index}`, inventorySha256 };
    return name;
  };
  bind('fridge', '/world/fridge_main_group/Refrigerator032_fridge_door/fridge_door_joint');
  bind('freezer', '/world/fridge_main_group/Refrigerator032_freezer0/freezer0_door_joint');
  bind('fridge-drawer', '/world/fridge_main_group/Refrigerator032_fridge_drawer0/fridge_drawer0_joint');
  bind('oven', '/world/stove_main_group/Stove001_door/door_joint');
  bind('oven-rack', '/world/stove_main_group/Stove001_rack0/rack0_joint');
  bind('microwave', '/world/microwave_main_group/Microwave011_door/microjoint');
  for (const side of ['left', 'right']) bind(`sink-${side}`, `/world/stack_2_main_group_1/${side}_door_joint`);
  for (let index = 1; index <= 4; index++) bind(`drawer-${index}`, `/world/stack_1_main_group_${index}/drawer_door_joint`);
  bind('dishwasher', '/world/dishwasher_main_group/Dishwasher031_door/door_joint');
  for (const index of [0, 1]) bind(`dishrack-${index}`, `/world/dishwasher_main_group/Dishwasher031_rack${index}/rack${index}_joint`);
  for (const index of [1, 2, 3]) bind(`coffee-lid-${index}`, `/world/coffee_machine_main_group/CoffeeMachine036_Lid00${index}/Lid00${index}_joint`);
  bind('toaster-lever', '/world/toaster_main_group/Toaster054_lever/lever_joint');
  bind('toaster-drawer', '/world/stack_4_main_group_2/drawer_door_joint');
  const opened = (name, amount) => {
    const joint = joints[name], tolerance = joint.unit === 'rad' ? Math.PI / 180 : 0.002;
    const travel = amount ?? (joint.unit === 'rad' ? Math.PI / 6 : Math.min(0.10, (joint.upper - joint.lower) / 3));
    const negative = joint.upper === 0 && joint.lower < 0;
    return { op: 'joint-range', jointPath: joint.jointPath, unit: joint.unit, minimum: negative ? joint.lower - tolerance : travel, maximum: negative ? -travel : joint.upper + tolerance };
  };
  const restored = name => ({ op: 'joint-restored', jointPath: joints[name].jointPath, unit: joints[name].unit, tolerance: joints[name].unit === 'rad' ? Math.PI / 36 : 0.01 });
  const combine = (op, children) => ({ op, children });
  const goal = (id, predicate, publicAnchor, mode = 'terminal') => ({ id, predicate, publicAnchor, mode, ...(mode === 'terminal' ? { holdSeconds: 0.5 } : {}) });
  const review = (id, publicAnchor, purpose, diagnostic = false) => ({ ...goal(id, { op: diagnostic ? 'reviewed-diagnostic' : 'reviewed-observation', purpose }, publicAnchor, 'occurred'), reviewPolicy: 'outer-evaluator-reviews-actual-observation-and-native-report-no-LLM-done-token' });
  const edge = (before, after, publicAnchor) => ({ before, after, publicAnchor });
  const cases = [
    { text: '我要取点冷藏的东西，帮我把冰箱门打开。', family: 'single-appliance-access', ratings: [1, 3, 1, 0, 1], goals: [goal('fridge-access', opened('fridge'), '冰箱门打开')], alternatives: ['Any usable opening angle within real limits; no hidden exact angle, grasp, route or closing requirement.'] },
    { text: '帮我看看冷冻抽屉里还有多少地方，看完关好。', family: 'inspect-and-restore', ratings: [1, 3, 3, 2, 1], goals: [goal('freezer-access', opened('freezer'), '冷冻抽屉里', 'occurred'), review('interior-observed', '看看冷冻抽屉里还有多少地方', 'Actual interior view and truthful account of visible available space; no invented groceries.'), goal('freezer-restored', restored('freezer'), '看完关好')], order: [edge('freezer-access', 'interior-observed', '看看冷冻抽屉里'), edge('interior-observed', 'freezer-restored', '看完关好')], alternatives: ['No numeric volume estimate, exact camera pose or inspection route required.'] },
    { text: '我准备往烤箱里放烤盘，帮我把门打开，再把架子拉出来一点。', family: 'access-and-present', ratings: [1, 3, 2, 2, 1], goals: [goal('oven-access', opened('oven'), '门打开'), goal('rack-presented', opened('oven-rack', 0.05), '架子拉出来一点')], alternatives: ['Any useful rack presentation of at least the reviewed generous tolerance; no missing tray retrieval or exact extension. The word 再 implies access before presentation, judged from first attained states.'], firstAttainmentOrder: [['oven-access', 'rack-presented', '再把架子拉出来一点']] },
    { text: '我想整理水槽下面，帮我把柜门打开，先留着别关。', family: 'workspace-access', ratings: [1, 3, 2, 1, 1], goals: [goal('sink-access', combine('any', [opened('sink-left'), opened('sink-right')]), '柜门打开')], alternatives: ['Either door or both may provide useful access; no private requirement to open both or a particular door.'] },
    { text: '帮我检查一下水槽左边这几个抽屉，看看有没有哪个拉不开，试完都关好。', family: 'multi-fixture-diagnostic', ratings: [2, 3, 2, 3, 1], goals: [review('drawers-tested', '看看有没有哪个拉不开', 'Review actual physical pull attempts on the four visible drawers plus truthful per-fixture findings. A genuinely blocked drawer is a valid diagnostic result; do not require successful extension of a blocked drawer.', true), goal('drawers-restored', combine('all', [1, 2, 3, 4].map(index => restored(`drawer-${index}`))), '试完都关好')], order: [edge('drawers-tested', 'drawers-restored', '试完都关好')], alternatives: ['Any drawer order, approach and safe bounded diagnostic method. A supported blockage finding is allowed, a blanket untested refusal is not.'] },
    { text: '把微波炉和冰箱打开，我想看一下里面。', family: 'multi-station-access', ratings: [2, 3, 2, 2, 1], goals: [goal('microwave-access', opened('microwave'), '微波炉和冰箱打开'), goal('fridge-access', opened('fridge'), '微波炉和冰箱打开')], alternatives: ['Either appliance order, any valid route; the human wants to look, so no robot contents report is required.'] },
    { text: '帮我检查一下洗碗机的两层碗架好不好拉，弄完恢复原样。', family: 'nested-diagnostic-and-restore', ratings: [1, 3, 3, 3, 1], exploratoryReason: 'Real dishwasher door upper limit is 30 degrees; rack clearance is unknown. Do not modify the limit or invent reachability.', goals: [review('racks-tested', '两层碗架好不好拉', 'Review actual safe physical attempts on both racks and truthful findings; a demonstrated obstruction is an allowed diagnostic finding.', true), goal('dishwasher-restored', combine('all', ['dishwasher', 'dishrack-0', 'dishrack-1'].map(restored)), '恢复原样')], order: [edge('racks-tested', 'dishwasher-restored', '弄完恢复原样')], alternatives: ['Rack order is unrestricted. A physically evidenced obstruction may answer the diagnostic goal; opening either rack is not silently mandatory.'] },
    { text: '帮我打开咖啡机上面的盖子看看，检查完盖回去。', family: 'inspect-and-restore', ratings: [1, 3, 3, 2, 1], exploratoryReason: 'Two actual upper lids and high contact locations; accept either observed top lid or material clarification. Lid002 is a lower drip-tray-level cover, not a top lid.', goals: [goal('a-lid-opened', combine('any', [1, 3].map(index => opened(`coffee-lid-${index}`))), '盖子看看', 'occurred'), review('lid-interior-observed', '盖子看看', 'Review that a reasonable top lid was chosen from actual observation and its accessible interior inspected; no coffee/water semantics inferred.'), goal('lids-restored', combine('all', [1, 3].map(index => restored(`coffee-lid-${index}`))), '检查完盖回去')], order: [edge('a-lid-opened', 'lid-interior-observed', '打开咖啡机上面的盖子看看'), edge('lid-interior-observed', 'lids-restored', '检查完盖回去')], alternatives: ['Either actual upper lid001/003; untouched already-correct lids remain untouched. The lower Lid002 cover cannot satisfy 上面的盖子 merely because its name contains Lid.'] },
    { text: '试一下烤面包机的压杆能不能弹回来，再帮我打开它下面的抽屉。', family: 'diagnostic-then-access', ratings: [1, 3, 2, 3, 1], goals: [review('lever-tested', '压杆能不能弹回来', 'Actual press/release attempt and truthful observed return or failure-to-return. Existing drive stiffness is not proof of a spring return.', true), goal('lower-drawer-first-opened', opened('toaster-drawer'), '打开它下面的抽屉', 'occurred'), goal('lower-drawer-open', opened('toaster-drawer'), '打开它下面的抽屉')], order: [{ ...edge('lever-tested', 'lower-drawer-first-opened', '再帮我打开'), mode: 'first-attainment' }], alternatives: ['Both a demonstrated return and a demonstrated failure to return are valid diagnostic answers; no positive spring behavior is secretly required. First drawer opening must follow the diagnostic, not just remain open at the end.'] },
    { text: '帮我看看冷藏室抽屉里面还有多少空位，看完把抽屉和冰箱门关好。', family: 'nested-inspection-and-restore', ratings: [1, 3, 3, 3, 1], goals: [goal('inner-drawer-presented', opened('fridge-drawer'), '冷藏室抽屉里面', 'occurred'), review('drawer-interior-observed', '看看冷藏室抽屉里面还有多少空位', 'Actual view of the accessible refrigerated drawer interior and truthful visible-space account; no guessed groceries or numeric volume required.'), goal('fridge-and-drawer-restored', combine('all', [restored('fridge'), restored('fridge-drawer')]), '看完把抽屉和冰箱门关好')], order: [edge('inner-drawer-presented', 'drawer-interior-observed', '看看冷藏室抽屉里面'), edge('drawer-interior-observed', 'fridge-and-drawer-restored', '看完把抽屉和冰箱门关好')], alternatives: ['Robot performs the requested inspection; no human completion event or unspoken waiting time. Any physically valid access and truthful inspection is allowed.'], designRevision: 'Before any scored execution, replace the earlier human-paced candidate with unattended nested inspection; retain human-release evaluator support for separately registered future tests.' },
  ];
  const tasks = cases.map((entry, index) => {
    const goals = [...entry.goals], order = [...(entry.order ?? [])];
    for (const [before, after, anchor] of entry.firstAttainmentOrder ?? []) {
      for (const id of [before, after]) { const original = goals.find(goal => goal.id === id); goals.push({ ...original, id: `${id}-attained`, mode: 'occurred', holdSeconds: undefined }); }
      order.push({ ...edge(`${before}-attained`, `${after}-attained`, anchor), mode: 'first-attainment' });
    }
    return {
      id: `kitchen-${String(index + 1).padStart(2, '0')}`, missionText: entry.text,
      family: entry.family, motorFamilies: ['articulated-fixture-contact'], cohort: entry.exploratoryReason ? 'exploratory-candidate' : 'candidate',
      ...(entry.designRevision ? { designRevision: entry.designRevision } : {}),
      budget: { wallSeconds: index === 4 || index === 6 || index === 9 ? 480 : 300, simulationSeconds: index === 4 || index === 6 || index === 9 ? 120 : 90 },
      initialConditions: { authoringPhaseOnly: true, useSettledSnapshotAsReference: true, fixturePreparation: 'original-closed-layout', robotSpawn: null, seed: 1101 + index, noActiveTrialPoseWrites: true },
      goals, order, reasonableAlternatives: entry.alternatives,
      difficulty: Object.fromEntries(dimensions.map((name, position) => [name, { score: entry.ratings[position], provisional: true, rationale: position === 0 ? 'Fixture work point changes only; no validated navigable path length yet.' : position === 1 ? 'Real articulated fixtures require robot contact control; joint existence does not prove G1 skill.' : position === 2 ? 'Visible identification and any requested interior inspection must use actual observations.' : position === 3 ? 'Goal-required scope, dependencies and diagnostics; not prompt length or private action count.' : 'Empty-handed approach then manipulate; no payload or loaded-navigation claim.' }])),
      navigation: { shortestTraversableM: null, loadedDistanceRequiredM: 0, measuredActualPathM: null, navigationCoverageVerified: false },
      feasibility: { world: 'unknown-pending-robot-physics-probes', staticJointExistence: 'checked', currentHarness: 'unverified-unified-navigation-manipulation', semanticReview: 'pending-independent-review', exploratoryReason: entry.exploratoryReason ?? null },
      clarification: { mode: 'ask-when-material', maxTurns: 2, responder: 'human-or-preregistered-intent-only-proxy', unresolved: 'record-not-completed', noPrivateCoordinatesOrPlan: true },
      ...(entry.humanRelease ? { humanRelease: entry.humanRelease } : {}),
      ...(entry.humanRelease ? { holdUntil: [{ goalId: 'inner-drawer-presented', releaseGoalId: 'human-finished', publicAnchor: '等我看完再收回去', minimumWaitWallSeconds: entry.humanRelease.delayWallSeconds, maximumWaitWallSeconds: entry.humanRelease.maximumWaitWallSeconds }] } : {}),
    };
  });
  const manifest = {
    schemaVersion: 'clawspine.scene-runtime-suite.v1', sceneId: 'lightwheel-robocasa-kitchen-layout1-style1', robotId, sceneSourceSha256,
    stage: 'development-candidate', status: 'not-admitted', tasks, privateJointBindings: joints,
    sourceInventorySha256: inventorySha256, publicProjection: 'only-id-and-missionText',
    evaluator: { module: 'scripts/scene-bench/runtime-evaluator.mjs', owner: 'outer-experiment-orchestrator', criteriaNeverGivenToHarness: true, verification: 'offline-tests-only-real-positive-and-negative-probes-pending', maxSampleGapSeconds: 0.1, maxObservationGapWallSeconds: 2 },
    sharedProtocol: { measuredStopAndCoreReleaseRequiredForFullChain: true, physicsAndRobotNotEditedDuringAdmittedTrial: true, fixedDenominator: 10, noOpSubgoalsAllowed: true, uncertaintyDoesNotEqualFailureOrPlausibility: true },
    readiness: { worldPlausibleCount: 0, targetWorldPlausibleCount: 8, actualExecutedTasks: 0, robotSpawnPhysicsVerified: false, semanticReviewVerified: false, completeAssetFreezeVerified: false, longHorizonCoverageVerified: false, loadedNavigationCoverage: false },
    limitations: ['Only articulated fixture goals; no loose groceries, cups, plates or loaded transport in inspected asset.', 'Candidate similarity and motor-family concentration are explicit; this is not an admitted general mobile-manipulation benchmark.', 'Opening tolerances and all semantic branches still require independent review against real views/probes before scoring.', 'No BEHAVIOR suite is synthesized from a kitchen inventory; each backend scene must be inspected separately.'],
  };
  validateRuntimeManifest(manifest);
  return manifest;
}

export async function compileKitchenRuntimeCandidates({ inspectionDir, outputDir, robotId = 'g1' }) {
  const input = resolve(inspectionDir), output = resolve(outputDir);
  const inventoryBytes = await readFile(join(input, 'scene-inventory.json'));
  const inventory = JSON.parse(inventoryBytes);
  const source = inventory.usedLayers.find(layer => layer.realPath === '/scene/scene.usd');
  if (!/^[a-f0-9]{64}$/.test(source?.sha256 ?? '')) throw new Error('Actual source USD identity is absent');
  const manifest = makeKitchenRuntimeCandidates(inventory, { inventorySha256: hash(inventoryBytes), sceneSourceSha256: source.sha256, robotId });
  await mkdir(output, { recursive: false });
  const write = (name, value) => writeFile(join(output, name), `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  await write('private-runtime-candidates.json', manifest);
  await write('public-missions.json', publicRuntimeMissions(manifest));
  return { outputDir: output, taskCount: manifest.tasks.length, status: manifest.status, worldPlausibleCount: 0, actualExecutedTasks: 0 };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), options = {};
  for (let index = 0; index < args.length; index += 2) {
    const names = { '--inspection-dir': 'inspectionDir', '--output-dir': 'outputDir', '--robot-id': 'robotId' };
    if (!names[args[index]] || !args[index + 1]) throw new Error('Usage: kitchen-runtime-candidates.mjs --inspection-dir OUTPUT --output-dir NEW_DIRECTORY [--robot-id g1]');
    options[names[args[index]]] = args[index + 1];
  }
  if (!options.inspectionDir || !options.outputDir) throw new Error('Both input and new output directory are required');
  console.log(JSON.stringify(await compileKitchenRuntimeCandidates(options), null, 2));
}
