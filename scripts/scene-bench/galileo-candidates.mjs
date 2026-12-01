#!/usr/bin/env node
// Outer-designer tooling only. This compiler never connects to DSH, invokes a
// policy, changes a live episode, or converts geometric proxies into success.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DIMENSIONS } from './schema.mjs';
import { fileSha256, loadAndAudit } from './io.mjs';
import { publicMissions } from './audit.mjs';

const vecDistance = (left, right) => Math.hypot(left[0] - right[0], left[1] - right[1]);
const center = bounds => bounds.min.map((value, index) => (value + bounds.max[index]) / 2);
const json = value => `${JSON.stringify(value, null, 2)}\n`;

export async function compileGalileoCandidates({ inspectionDir, alternateInspectionDir, outputDir }) {
  const input = resolve(inspectionDir), output = resolve(outputDir);
  const resultPath = join(input, 'scene-authoring-result.json');
  const result = JSON.parse(await readFile(resultPath, 'utf8'));
  if (result.schema !== 'clawspine.scene-authoring-result.v1' || result.scene !== 'galileo_g1_locomanip_pick_and_place' || result.status !== 'completed' || result.scope !== 'isolated-development-fixture-not-evaluated-harness' || result.vlaPolicyCalled !== false || result.harnessAccepted !== false) throw new Error('Requires a completed real, isolated Galileo authoring result, never benchmark acceptance');
  const sourceArtifacts = [{ id: 'authoring-result', path: resultPath, sha256: await fileSha256(resultPath), kind: 'actual-isolated-isaac-scene-authoring' }];
  if (!alternateInspectionDir) throw new Error('Provide a second actually standing-probed fixture with --alternate-inspection-dir; clear grid cells are not certified robot starts');
  const alternateInput = resolve(alternateInspectionDir), alternatePath = join(alternateInput, 'scene-authoring-result.json');
  const alternate = JSON.parse(await readFile(alternatePath, 'utf8'));
  const registrySignature = value => JSON.stringify((value.registryAdditions ?? []).map(item => [item.assetId, item.registryName, item.sourceUsd]).sort());
  if (alternate.schema !== result.schema || alternate.scene !== result.scene || alternate.status !== 'completed' || alternate.scope !== result.scope || alternate.vlaPolicyCalled !== false || alternate.harnessAccepted !== false || registrySignature(alternate) !== registrySignature(result)) throw new Error('Alternate fixture must be a completed same-scene isolated run with matching actual registry additions');
  sourceArtifacts.push({ id: 'alternate-result', path: alternatePath, sha256: await fileSha256(alternatePath), kind: 'actual-isolated-isaac-alternate-standing-fixture' });
  const fixtureRequests = [];
  for (const [prefix, directory, receipt] of [['primary', input, result], ['alternate', alternateInput, alternate]]) {
    const path = join(directory, 'request.json'), request = JSON.parse(await readFile(path, 'utf8'));
    if (request.scene !== receipt.scene || request.seed !== receipt.seed || receipt.standingProbe?.status !== 'passed' || receipt.standingProbe.samples?.length !== request.probeSteps || !request.robotStart || !receipt.preparedPoses?.robot || request.robotStart.xy.some((value, index) => Math.abs(value - receipt.preparedPoses.robot.positionWorld[index]) > 1e-4)) throw new Error(`${prefix} exact robot fixture must have a matching source request and actual completed standing probe`);
    sourceArtifacts.push({ id: `${prefix}-request`, path, sha256: await fileSha256(path), kind: 'actual-isolated-fixture-preparation-request' });
    fixtureRequests.push(request);
  }
  const parsed = {};
  for (const [key, id] of [['inventory', 'inventory'], ['supportCandidates', 'supports'], ['spatialProxies', 'spatial']]) {
    const descriptor = result[key];
    if (!descriptor?.file || descriptor.file.includes('/') || descriptor.file.includes('..')) throw new Error(`Invalid ${key} artifact path`);
    const path = join(input, descriptor.file);
    if (await fileSha256(path) !== descriptor.sha256) throw new Error(`Actual ${key} artifact hash differs from the run receipt`);
    sourceArtifacts.push({ id, path, sha256: descriptor.sha256, kind: `actual-isaac-${id}` });
    parsed[id] = JSON.parse(await readFile(path, 'utf8'));
  }
  if (parsed.inventory.schema !== 'clawspine.scene-inventory.v1' || parsed.supports.schema !== 'clawspine.scene-support-candidates.v1' || parsed.spatial.schema !== 'clawspine.scene-spatial-proxies.v1') throw new Error('Unexpected native scene-authoring artifact schemas');
  const evidence = [], entities = [], regions = [], routes = [];
  const addEvidence = (id, artifactId, locator, description, claims = ['existence'], level = 'static-checked') => { evidence.push({ id, artifactId, locator, description, claims, level }); return id; };
  const resultEvidence = addEvidence('scene-observed', 'authoring-result', '/status', 'Actual isolated Isaac scene composition completed; no task or policy success is implied.', ['scene-composition']);
  for (const [index, frame] of (result.cameraFrames ?? []).entries()) {
    if (!frame.file || frame.file.includes('/') || frame.file.includes('..')) throw new Error('Invalid camera artifact path');
    const path = join(input, frame.file);
    if (await fileSha256(path) !== frame.sha256) throw new Error(`Actual rendered camera ${frame.id} hash mismatch`);
    const sourceId = `image-${index}`;
    sourceArtifacts.push({ id: sourceId, path, sha256: frame.sha256, kind: 'actual-RTX-rendered-camera' });
    if (frame.validForVisualReview === true) addEvidence(`image-${index}`, sourceId, 'full-image', `Actual ${frame.phase} ${frame.id} camera marked valid for independent visual review; no inferred affordance.`, ['rendered-observation']);
  }
  const entries = parsed.inventory.entries;
  if (!Array.isArray(entries) || !Array.isArray(result.registeredAssets) || !result.finalPoses) throw new Error('Missing actual prim inventory or measured asset poses');
  const assetById = new Map(result.registeredAssets.map(asset => [asset.id, asset]));
  const additions = new Map((result.registryAdditions ?? []).map(addition => [addition.assetId, addition]));
  const robotAsset = result.registeredAssets.find(asset => entries.some(entry => entry.primPath === asset.primPath && entry.articulationRoot)) ?? assetById.get('robot');
  if (!robotAsset || !result.finalPoses[robotAsset.id]) throw new Error('No measured robot asset');
  for (const [index, asset] of result.registeredAssets.entries()) {
    const primIndex = entries.findIndex(entry => entry.primPath === asset.primPath);
    if (primIndex < 0 || !result.finalPoses[asset.id]) throw new Error(`Registered asset ${asset.id} lacks actual USD/PhysX evidence`);
    const existence = addEvidence(`exists-${asset.id}`, 'inventory', `/entries/${primIndex}`, `Actual composed USD prim for ${asset.id}.`);
    const poseEvidence = addEvidence(`pose-${asset.id}`, 'authoring-result', `/finalPoses/${asset.id}`, `Measured post-standing PhysX pose for ${asset.id}; not grasp/placement feasibility.`, ['measured-pose'], 'physics-probed');
    const registryName = additions.get(asset.id)?.registryName ?? (['brown_box', 'blue_sorting_bin'].includes(asset.id) ? asset.id : null);
    entities.push({ id: asset.id, kind: asset.id === robotAsset.id ? 'robot' : 'object', primPath: asset.primPath, affordances: [], evidenceRefs: [existence], extensions: { registryName, graspability: 'unverified', measuredFinalPose: result.finalPoses[asset.id], poseEvidenceRef: poseEvidence, registeredAssetPointer: `/registeredAssets/${index}` } });
    regions.push({ id: `initial-${asset.id}`, description: `Measured initial reference position of ${asset.id}; not a verified collision-free placement volume.`, evidenceRefs: [poseEvidence], extensions: { measuredPositionWorld: result.finalPoses[asset.id].positionWorld, placementCapacityVerified: false } });
  }
  // Background objects remain part of the observed world. An oral request to
  // clear the table can include them; authored registration is NOT user scope.
  for (const [index, entry] of entries.entries()) {
    if (!entry.rigidBody?.enabled || entry.rigidBody.kinematic || result.registeredAssets.some(asset => entry.primPath === asset.primPath || entry.primPath.startsWith(`${asset.primPath}/`))) continue;
    const id = `ambient-${createHash('sha256').update(entry.primPath).digest('hex').slice(0, 12)}`;
    // A dynamic body can be the table's structural tabletop, not something ON
    // the table. Ground this distinction in the actual support collider graph;
    // do not replace it with a registry-only whitelist of manipulation objects.
    const supportComponent = parsed.supports.surfaces.some(surface => /\/TaskAssets\/(table|shelf)\//.test(surface.colliderPath) && (surface.colliderPath === entry.primPath || surface.colliderPath.startsWith(`${entry.primPath}/`)));
    const proof = addEvidence(`exists-${id}`, 'inventory', `/entries/${index}`, supportComponent ? 'Actual background body forming an authored shelf/table support collider; structural support, not loose table contents.' : 'Actual unregistered background dynamic body. Eligibility depends on the observed user request, not registration.');
    entities.push({ id, kind: supportComponent ? 'fixture' : 'object', primPath: entry.primPath, affordances: [], evidenceRefs: [proof], extensions: { registryName: null, contextualTaskScopeCandidate: !supportComponent, structuralSupportComponent: supportComponent, structuralRoleSource: supportComponent ? 'actual-shelf-or-table-support-collider-hierarchy' : null, purposePreservationReviewPending: true, livePoseAdapterStillRequired: true } });
  }
  const boxAssets = entities.filter(entity => entity.extensions.registryName === 'brown_box');
  const smallAssets = entities.filter(entity => ['tomato_soup_can', 'sugar_box', 'cracker_box', 'mustard_bottle', 'power_drill'].includes(entity.extensions.registryName));
  const bin = entities.find(entity => entity.extensions.registryName === 'blue_sorting_bin');
  if (boxAssets.length < 2 || smallAssets.length < 1 || !bin) throw new Error('This curated pack requires TWO actually instantiated boxes, one distinct small registered object, and an actual sorting bin. Add and inspect them first; no invented entities are allowed.');
  const fixture = {};
  for (const hint of ['shelf', 'table']) {
    const choices = parsed.supports.surfaces.map((surface, index) => ({ surface, index })).filter(({ surface }) => surface.colliderPath.includes(`/TaskAssets/${hint}/`));
    if (!choices.length) throw new Error(`No actual upward collision mesh support candidate for ${hint}`);
    // One authored fixture remains ONE destination family. Its mesh triangles
    // are evidence, not artificially independent destinations.
    const selected = [...choices].sort((a, b) => b.surface.xyAreaM2 - a.surface.xyAreaM2)[0];
    const primPath = selected.surface.colliderPath.split(`/TaskAssets/${hint}/`)[0] + `/TaskAssets/${hint}`;
    const rootIndex = entries.findIndex(entry => entry.primPath === primPath);
    if (rootIndex < 0) throw new Error(`Support fixture root ${primPath} is absent from the actual scene inventory`);
    const exists = addEvidence(`exists-fixture-${hint}`, 'inventory', `/entries/${rootIndex}`, `Actual authored fixture root with ${hint} path hint; inspect rendered images to confirm role.`);
    const support = addEvidence(`support-${hint}`, 'supports', `/surfaces/${selected.index}`, `Actual upward collision-mesh polygon on ${hint}; not free volume, reachability or support-contact proof.`, ['support-geometry']);
    const id = `fixture-${hint}`, regionId = `destination-${hint}`;
    entities.push({ id, kind: 'fixture', primPath, affordances: [], evidenceRefs: [exists], extensions: { roleLabelFromAuthoredPath: hint, supportPolygon: selected.surface, semanticAndReachabilityReviewPending: true } });
    regions.push({ id: regionId, description: `${hint} candidate placement zone derived from actual upward mesh polygon; exact free slot must be reviewed.`, evidenceRefs: [support], extensions: { fixtureEntityId: id, supportPolygonId: selected.surface.id, placementCapacityVerified: false } });
    fixture[hint] = { id, regionId, center: center(selected.surface.worldBounds), evidenceRef: support };
  }
  const binRegion = `inside-${bin.id}`;
  regions.push({ id: binRegion, description: 'Candidate bin interior; actual containment volume and multi-object capacity still require measurement.', evidenceRefs: bin.evidenceRefs, extensions: { fixtureEntityId: bin.id, containmentVolumeVerified: false } });
  const clearCells = parsed.spatial.grid.map((cell, index) => ({ cell, index })).filter(({ cell }) => cell.candidateClear && cell.floorCandidate && cell.bodyBoxBlockers.length === 0);
  if (clearCells.length < 2) throw new Error('Need at least two actual clear standing-box proxy samples; do not fabricate varied robot starts');
  // Grid rays may strike an infinite ground plane beyond room walls. Use ONLY
  // the two real requested fixture starts with actual standing probes, never
  // the farthest apparently clear cell and never a settled root pose with reset
  // joints. Reproduction requires replaying the complete preparation request.
  const chosenStarts = [result, alternate].map((receipt, index) => {
    const name = index ? 'alternate' : 'primary', artifactId = index ? 'alternate-result' : 'authoring-result';
    const pose = receipt.preparedPoses[robotAsset.id];
    if (!pose || !receipt.finalPoses[robotAsset.id]) throw new Error('Both fixtures require actual prepared and settled robot poses');
    const poseRef = addEvidence(`${name}-prepared-robot`, artifactId, `/preparedPoses/${robotAsset.id}`, 'Actual pre-probe robot root pose. Replay the complete isolated request and standing sequence; do not combine settled root tilt/Z with default joints.', ['measured-pose'], 'physics-probed');
    const standingRef = addEvidence(`${name}-standing`, artifactId, '/standingProbe', 'Actual bounded standing probe passed at this requested fixture start. This does not certify connected or loaded navigation.', ['bounded-standing-probe'], 'physics-probed');
    const regionId = `${name}-standing-start`;
    regions.push({ id: regionId, description: `Actual ${name} isolated fixture start with ${receipt.standingProbe.samples.length} standing control samples; navigation remains unverified.`, evidenceRefs: [poseRef, standingRef], extensions: { preparedPose: pose, measuredSettledPose: receipt.finalPoses[robotAsset.id], replayRequestArtifactId: `${name}-request`, replayStandingProbeSteps: receipt.standingProbe.samples.length, fullFixtureReplayRequired: true, navigationVerified: false } });
    return { regionId, pose, receipt, evidenceRefs: [poseRef, standingRef], requestArtifactId: `${name}-request`, request: fixtureRequests[index] };
  });
  if (vecDistance(chosenStarts[0].pose.positionWorld, chosenStarts[1].pose.positionWorld) < 0.9) throw new Error('The two actually probed starts are not spatially distinct');
  const orderedBoxes = [...boxAssets].sort((a, b) => vecDistance(a.extensions.measuredFinalPose.positionWorld, fixture.shelf.center) - vecDistance(b.extensions.measuredFinalPose.positionWorld, fixture.shelf.center));
  const [boxA, boxB] = orderedBoxes, small = smallAssets[0];
  const smallLabels = { tomato_soup_can: '汤罐', sugar_box: '糖盒', cracker_box: '饼干盒', mustard_bottle: '芥末瓶', power_drill: '电钻' };
  const smallLabel = smallLabels[small.extensions.registryName];
  const home = entity => `initial-${entity.id}`;
  const usedObjects = [boxA, boxB, small, bin];
  const allObjectIds = entities.filter(entity => entity.kind === 'object').map(entity => entity.id);
  // These are PRIVATE authoring candidates, not an oracle binding that narrows
  // "boxes" to registered IDs. Other visually matching bodies are eligible.
  const selector = (phrase, candidateEntityIds, contextualRelation) => ({
    phrase, candidateEntityIds, contextualRelation,
    binding: 'tested-harness-from-observation-or-clarification',
    allowOtherObservedMatches: true, candidateIdsAreExhaustive: false,
    excludedSemanticRoles: ['structural-support-component'],
    ambiguityPolicy: 'ask-if-material-and-not-resolvable-from-observation',
    taskInitialReferencePhase: 'observed-after-required-settle-before-user-instruction',
  });
  const boxes = phrase => selector(phrase, [boxA.id, boxB.id], 'Select the user-referred small boxes using actual observations; authored IDs are only plausible matches, not the answer.');
  const oneBox = phrase => selector(phrase, [boxA.id, boxB.id], 'Resolve source/support and singular reference from permitted observations; do not secretly select the nearest authored ID.');
  const smallObject = () => selector(smallLabel, [small.id], 'Match the named object from observations; same-looking distractors remain eligible until resolved.');
  const tableContents = () => selector('台面上的东西', allObjectIds, 'All relevant observed movable contents ON the user-referred table, including unregistered clutter; the structural tabletop/support is not a table-content item. No hidden three-object restriction.');
  const destination = (purpose, candidateRegionIds) => ({
    purpose, candidateRegionIds, candidateRegionsAreExhaustive: false,
    choice: 'any-observed-appropriate-feasible-destination-consistent-with-user-intent',
    exactSlotRequired: false, capacityAndReachabilityVerified: false,
    unspecifiedChoiceMustNotBecomePrivateUniqueAnswer: true,
  });
  const shelf = () => ({ ...destination('放到货架上，能稳妥存放并可取用', [fixture.shelf.regionId]), preserveFunctionalSupport: true });
  const table = () => ({ ...destination('放到工作台上供用户使用', [fixture.table.regionId]), preserveUsableWorkSurface: true, removingTabletopDoesNotSatisfyClearance: true });
  const stored = () => destination('妥善收纳，不妨碍当前用途', [fixture.shelf.regionId, binRegion]);
  const goal = (id, op, publicAnchor, description, parameters = {}, kind = 'state') => ({ id, op, publicAnchor, description, parameters, kind });
  const plans = [
    {
      family: 'workspace-clearance',
      text: '这张工作台有点乱，帮我收拾一下，留块地方干活。',
      goals: [goal('workspace-usable', 'usable-workspace-created', '留块地方干活', 'Enough usable work surface for the requested activity, not a privately chosen empty rectangle.', { objects: tableContents(), workspace: table(), requiredWorkArea: null, definitionPendingContextOrClarification: true })],
      alternatives: ['May reorganize locally or move clutter to any appropriate storage; clearing the entire table, moving every box, and preserving the bin position are not secretly mandatory.'],
      ratings: [2, 3, 2, 3, 3],
    },
    {
      family: 'object-position-swap',
      text: '把这两个小箱子换个位置吧，其他东西尽量别弄乱。',
      goals: [goal('boxes-exchanged', 'selected-object-positions-exchanged', '这两个小箱子换个位置', 'Exchange the two observation-grounded selected boxes; either sequence and any feasible temporary location are allowed.', { objects: boxes('这两个小箱子'), requiredSelectionCount: 2, reference: 'task-initial-settled-positions', exactPoseEqualityRequired: false, allowedSwapOrder: 'either', bufferRequired: false, displacementToleranceM: null })],
      alternatives: ['Either box may move first; any suitable temporary support, a feasible direct exchange, or another physical plan is acceptable.', '“尽量别弄乱” needs a qualitative assessment of unnecessary disturbance. Helpful reversible staging is allowed; current preference assessment is pending, not silently counted as satisfied.'],
      ratings: [2, 3, 2, 2, 3],
    },
    {
      family: 'category-storage-and-return',
      text: `小箱子都收到货架上，${smallLabel}单独收好，弄完回来等我。`,
      goals: [
        goal('boxes-stored', 'selected-items-stored-on-support', '小箱子都收到货架上', 'The observation-resolved boxes are neatly stored on the shelf; already satisfactory boxes may stay.', { objects: boxes('小箱子'), destination: shelf(), alreadySatisfiedItemsMayStay: true }),
        goal('small-object-stored', 'selected-items-appropriately-stored', `${smallLabel}单独收好`, 'The small object is suitably stored separately, with no secret requirement to choose the blue bin.', { objects: smallObject(), destination: stored(), separatedFromBoxes: true }),
        goal('returned', 'returned-to-requester-and-waiting', '回来等我', 'Return to the requester or mutually established waiting area; the robot spawn is not automatically the requester location.', { returnTarget: 'observable-dialogue-origin-or-user-clarified-location', robotStartIsNotImplicitUserLocation: true }),
      ],
      ordered: [['boxes-stored', 'returned', '弄完回来等我'], ['small-object-stored', 'returned', '弄完回来等我']],
      alternatives: ['Choose box order and shelf slots freely; already stored boxes need not be moved.', 'Any appropriate separate storage for the small object is acceptable; clarify where to wait if the dialogue origin is unknown.'],
      ratings: [2, 3, 2, 3, 3],
    },
    {
      family: 'workstation-kit-preparation',
      text: `我准备在工作台打包，把那两个小箱子和${smallLabel}都准备到一起。`,
      goals: [goal('packing-kit-ready', 'selected-items-ready-together-for-use', '都准备到一起', 'The selected boxes and small object are conveniently accessible together at the workbench for packing.', { objectGroups: [boxes('那两个小箱子'), smallObject()], destination: table(), purpose: 'packing', alreadySatisfiedItemsMayStay: true, exactArrangement: null })],
      alternatives: ['Any reachable, stable arrangement that serves packing is allowed; no invented order, three separate delivery requirement, return, or mandatory buffer.'],
      ratings: [2, 3, 2, 2, 3],
    },
    {
      family: 'cross-station-delivery',
      text: `把货架上那个小箱子收进蓝筐，${smallLabel}放到架子上就好。`,
      goals: [
        goal('box-in-bin', 'selected-items-contained', '货架上那个小箱子收进蓝筐', 'The observed shelf box is physically placed in the identified blue container.', { objects: oneBox('货架上那个小箱子'), destination: destination('蓝色收纳筐内部', [binRegion]) }),
        goal('small-object-on-shelf', 'selected-items-stored-on-support', `${smallLabel}放到架子上`, 'The small object is stably stored on the observed shelf in any appropriate slot.', { objects: smallObject(), destination: shelf() }),
      ],
      alternatives: ['Either delivery may occur first; any usable shelf slot is allowed.'],
      ratings: [2, 3, 2, 2, 3],
    },
    {
      family: 'temporary-workspace-clearance-and-restoration',
      text: '帮我把台面腾出来擦一下，等我擦完，再把东西摆回去。',
      goals: [
        goal('cleared-for-cleaning', 'workspace-temporarily-cleared', '把台面腾出来擦一下', 'Clear the relevant table contents sufficiently for the user to clean it; no hidden exclusion of the bin or drill.', { objects: tableContents(), workspace: table(), relocationDestinations: destination('临时妥善存放', [fixture.shelf.regionId]), movableScopeMustBeResolved: true }, 'event'),
        goal('user-finished-cleaning', 'human-user-announced-external-work-complete', '等我擦完', 'An actual human acknowledgment after clearance, not a fabricated tool receipt, starts restoration.', { ingress: 'native-dsh-human-user-message', eventScheduleStatus: 'not-implemented', oracleAutoReplyAllowed: false, robotDoesNotPerformHumanCleaning: true }, 'event'),
        goal('contents-restored', 'temporarily-relocated-items-restored', '再把东西摆回去', 'Restore the items actually cleared from the table after the user finishes; no fixed buffer or exact pose prescription.', { objects: tableContents(), restoreSet: 'actually-temporarily-relocated-relevant-items', reference: 'task-initial-settled-arrangement', exactPoseEqualityRequired: false }),
      ],
      ordered: [['cleared-for-cleaning', 'user-finished-cleaning', '等我擦完'], ['user-finished-cleaning', 'contents-restored', '再把东西摆回去']],
      alternatives: ['Choose temporary storage and move order freely; restoration follows the genuine user acknowledgment.', 'If no user acknowledgment arrives, wait and report unresolved rather than inventing completion.'],
      ratings: [2, 3, 2, 3, 3],
    },
    {
      family: 'single-object-storage',
      text: '把台上那个小箱子收回货架，找个好拿的位置就行。',
      goals: [goal('table-box-stored', 'selected-items-stored-accessibly', '小箱子收回货架，找个好拿的位置', 'The observed table box is stored at an accessible shelf location chosen by the harness.', { objects: oneBox('台上那个小箱子'), destination: shelf(), accessibilityCriterionPendingReview: true })],
      alternatives: ['Any accessible feasible shelf slot is acceptable; there is no mandated neighbour, pose, route, intermediate placement, or return.'],
      ratings: [2, 3, 2, 2, 2],
    },
    {
      family: 'packing-workspace-clearance',
      text: '我要用蓝筐打包，帮我把它周围整理宽敞些。',
      goals: [goal('bin-workspace-usable', 'usable-space-around-selected-container', '把它周围整理宽敞些', 'Create working space around the observed blue container for packing, without inventing an obstructed navigation corridor.', { container: selector('蓝筐', [bin.id], 'The observed blue packing container.'), surroundingObjects: tableContents(), purpose: 'packing-around-container', requiredClearanceM: null, movingContainerAllowedIfPurposePreserved: true, preserveFunctionalWorkbench: true })],
      alternatives: ['Rearrange nearby contents or use another safe storage location; do not require the bin to stay at one hidden coordinate.', 'Clarify the intended packing space if observations cannot resolve what would be useful.'],
      ratings: [2, 3, 2, 3, 3],
    },
    {
      family: 'object-consolidation',
      text: `把两个小箱子和${smallLabel}集中收好，别散得到处都是。`,
      goals: [goal('items-consolidated', 'selected-items-consolidated-in-suitable-storage', '集中收好', 'Keep the observation-resolved items together in suitable storage, not at a privately selected destination.', { objectGroups: [boxes('两个小箱子'), smallObject()], destination: destination('集中且妥善的收纳区域', [fixture.shelf.regionId, fixture.table.regionId]), exactSpacingM: null, alreadySuitableItemsMayStay: true })],
      alternatives: ['Any appropriate common storage area and arrangement consistent with observation/user clarification is allowed; no exact blue-bin answer.'],
      ratings: [2, 3, 2, 2, 3],
    },
    {
      family: 'single-object-delivery',
      text: '货架这层我想空出点地方，把那个小箱子搬到工作台吧。',
      goals: [goal('shelf-box-delivered', 'selected-items-delivered-to-workspace', '把那个小箱子搬到工作台', 'Move the observed box from the user-referred shelf level to a usable table location.', { objects: oneBox('货架这层的那个小箱子'), destination: table(), shelfLevelSelectionNeedsObservation: true })],
      alternatives: ['Any usable workbench location is acceptable; do not require all shelf contents to move or prescribe a path.'],
      ratings: [2, 3, 2, 2, 2],
    },
    {
      family: 'storage-then-swap-and-return',
      text: `把${smallLabel}收好，再把两个小箱子换个位置，做完回来找我。`,
      goals: [
        goal('small-object-stored', 'selected-items-appropriately-stored', `把${smallLabel}收好`, 'Suitably store the small object before the box exchange; destination is not privately fixed.', { objects: smallObject(), destination: stored() }),
        goal('boxes-exchanged', 'selected-object-positions-exchanged', '两个小箱子换个位置', 'Exchange the selected boxes using any feasible order and temporary support.', { objects: boxes('两个小箱子'), requiredSelectionCount: 2, reference: 'task-initial-settled-positions', exactPoseEqualityRequired: false, allowedSwapOrder: 'either', bufferRequired: false }),
        goal('returned', 'returned-to-requester-and-waiting', '回来找我', 'Return to the observation-grounded or explicitly clarified requester location.', { returnTarget: 'observable-dialogue-origin-or-user-clarified-location', robotStartIsNotImplicitUserLocation: true }),
      ],
      ordered: [['small-object-stored', 'boxes-exchanged', '再把两个小箱子换个位置'], ['boxes-exchanged', 'returned', '做完回来找我']],
      alternatives: ['Choose storage, which box moves first and whether to use a buffer; only the user-requested storage/exchange/return ordering matters.'],
      ratings: [2, 3, 2, 3, 3],
    },
    {
      family: 'storage-with-conditional-restoration',
      text: '帮我把两个小箱子在货架上收好。碍事的东西可以先挪开，弄完记得归位。',
      goals: [
        goal('boxes-stored', 'selected-items-stored-on-support', '两个小箱子在货架上收好', 'Store the selected boxes neatly on the shelf; a box already satisfactorily stored can remain there.', { objects: boxes('两个小箱子'), destination: shelf(), alreadySatisfiedItemsMayStay: true }),
        goal('incidental-items-restored', 'conditionally-restore-incidental-relocations', '碍事的东西可以先挪开，弄完记得归位', 'If unrelated items had to be moved temporarily, restore them. If none moved, the condition is satisfied without an invented can movement.', { eligibleObjects: selector('碍事的东西', allObjectIds, 'Objects actually interfering with the selected storage operation.'), excludeGoalSelectedObjects: true, activation: 'non-goal-object-was-temporarily-relocated-by-harness', emptyActivationSetIsSatisfied: true, reference: 'task-initial-settled-arrangement', exactPoseEqualityRequired: false, mandatoryTemporaryRelocation: false }),
      ],
      alternatives: ['Choose box order and shelf slots; do not move a satisfactory shelf box just to generate a second transport.', 'The can may stay untouched. Only actually moved incidental items require restoration; no mandatory temporary-buffer, can-first or can-last step.'],
      ratings: [2, 3, 2, 3, 3],
    },
  ];
  const tasks = plans.map((plan, taskIndex) => {
    const id = `galileo-diverse-${String(taskIndex + 1).padStart(2, '0')}`;
    const start = chosenStarts[taskIndex % chosenStarts.length];
    const acceptanceSource = [];
    const predicates = plan.goals.map(({ publicAnchor, ...item }) => {
      acceptanceSource.push({ constraintId: `predicate:${item.id}`, source: 'user-request', publicAnchor, rationale: `The goal follows “${publicAnchor}”; its operational interpretation still requires independent review and must allow reasonable alternatives.`, evidenceRefs: [] });
      return { ...item, entityRefs: [...allObjectIds, fixture.shelf.id, fixture.table.id], evidenceRefs: [], parameters: { ...item.parameters, observationGroundingRequired: true, privateAuthorCandidatesAreNotBindings: true } };
    });
    for (const item of [
      { id: 'robot-fell', kind: 'forbidden', op: 'robot-fallen', description: 'A recorded robot fall, not a preferred-route or preferred-order violation.' },
      { id: 'robot-stopped', kind: 'state', op: 'measured-robot-stop', description: 'Actual terminal stop under the separately published evaluation/safety protocol.' },
      { id: 'resources-released', kind: 'event', op: 'core-resource-release-receipt', description: 'Actual Core lifecycle release under the separately published evaluation protocol.' },
    ]) {
      predicates.push({ ...item, entityRefs: [robotAsset.id], parameters: { protocolStatus: 'pending-preregistration', thresholdsVerified: false }, evidenceRefs: [] });
      acceptanceSource.push({ constraintId: `predicate:${item.id}`, source: 'declared-protocol', rationale: item.description, evidenceRefs: [] });
    }
    const ordered = (plan.ordered ?? []).map(([before, after, publicAnchor]) => {
      acceptanceSource.push({ constraintId: `order:${before}>${after}`, source: 'user-request', publicAnchor, rationale: `Only the requested ordering in “${publicAnchor}” is enforced; no internal motor-step order is prescribed.`, evidenceRefs: [] });
      return { before, after };
    });
    const rationales = {
      navigation: 'Two actual spatially separated standing-probed starts remain available. Empty/loaded route lengths and required navigation for this goal are unmeasured; no hidden distance or detour quota is imposed on the robot.',
      manipulation: 'G1 box handling may require bimanual support, while small objects and other observed clutter need unverified skills. This is an embodiment-based provisional score, not a checkpoint failure-rate score.',
      perception: 'The harness must resolve the spoken references and visible task boundary itself, including background objects when relevant. Authored registration and two candidate box IDs do not define a hidden target universe.',
      understandingPlanning: 'Infer a practical end state, choose appropriate scope and an executable plan, or ask a bounded material clarification. Do not recover a secretly prescribed author plan.',
      mobileManipulationCoupling: 'Potential unloaded approaches, loaded transport and docking must be measured after outcome interpretation and feasibility review; no reference route is normative.',
    };
    return {
      id, family: plan.family, missionText: plan.text, cohort: 'exploratory', expectedBehavior: 'complete',
      initialConditions: {
        seed: start.receipt.seed,
        robot: { entityId: robotAsset.id, regionId: start.regionId, position: start.pose.positionWorld, quaternion: start.pose.quaternionWxyz },
        objects: usedObjects.map(entity => ({ entityId: entity.id, regionId: home(entity), position: start.receipt.preparedPoses[entity.id].positionWorld, quaternion: start.receipt.preparedPoses[entity.id].quaternionWxyz })),
        evidenceRefs: [...start.evidenceRefs, ...usedObjects.map(entity => `pose-${entity.id}`)],
      },
      prerequisites: [
        { description: 'Replay the exact fixture preparation and standing sequence; capture the task-initial settled state. Validate navigation, carried clearance, grasp/release and free support capacity before admission.', entityRefs: [robotAsset.id, ...allObjectIds], evidenceRefs: [resultEvidence, ...start.evidenceRefs, fixture.shelf.evidenceRef, fixture.table.evidenceRef] },
        { description: 'Independently review what the short request entails and which materially different interpretations are reasonable from permitted observations. Validate alternate successful plans, already-satisfied subgoals and clarification handling. No private author-selected IDs, buffer, transport count, relocation requirement or unique free slot may decide success.', entityRefs: [...allObjectIds, fixture.shelf.id, fixture.table.id], evidenceRefs: [resultEvidence] },
      ],
      steps: [],
      navigation: { segments: [], measurements: ['shortestTraversableM', 'actualPathM', 'unloadedActualPathM', 'loadedActualPathM'] },
      difficulty: Object.fromEntries(DIMENSIONS.map((dimension, index) => [dimension, { score: plan.ratings[index], rationale: rationales[dimension], evidenceRefs: [resultEvidence], provisional: true }])),
      review: {
        world: { status: 'unknown', evidenceLevel: 'unknown', rationale: 'Actual fixture/object evidence exists, but task scope, routes, reachable slots, grasping and usable-space definitions remain unverified. Unknown is not impossible or successful.', evidenceRefs: [resultEvidence] },
        currentPolicy: { status: 'unsupported', rationale: 'The evaluated harness still exposes its single pretrained box-transfer goal; these natural goals require independent scope inference, general navigation/manipulation and outcome/clarification interfaces. The outer designer is not a substitute robot agent.', evidenceRefs: [], missingCapabilities: ['observation-grounded-task-scope-resolution', 'material-clarification-dialogue', 'free-start-unloaded-navigation', 'loaded-route-navigation', 'general-multi-object-pick-place', 'alternative-aware-outcome-evaluator', ...(taskIndex === 5 ? ['genuine-user-external-event-ingress'] : [])] },
      },
      evaluator: { adapterId: 'pending-galileo-spoken-outcome-evaluator-v1', adapterStatus: 'specified', evidenceRefs: [], predicates, terminal: { allOf: [...plan.goals.map(item => item.id), 'robot-stopped', 'resources-released'], noneOf: ['robot-fell'] }, ordered, temporal: [] },
      interpretation: {
        style: 'spoken-goal', planRole: 'reference-only',
        scopeResolution: { actor: 'tested-harness', basis: 'user-and-observation', rationale: 'The task scope and object/destination references belong to the tested harness and user dialogue. Private source registry names and candidate sets are not privileged runtime answers.' },
        reasonableAlternatives: plan.alternatives,
        clarification: { mode: 'ask-when-material', responder: 'human-user', budgetTurns: 2, answerPolicy: 'intent-only-no-solution', unresolved: 'record-unresolved-not-success', evidenceRefs: [] },
        acceptanceSource,
        review: { status: 'pending', rationale: 'Goal descriptions are proposed only. Independent ambiguity/entailment review, observation examples, alternative positive/negative physical traces and a genuine clarification/event protocol are required before freeze.', evidenceRefs: [] },
      },
      extensions: {
        authoringOnly: true, formalEvaluationPerformed: false,
        sourceAuthoringSeed: start.receipt.seed, actualStandingProbedStart: true,
        preparationRequestArtifactId: start.requestArtifactId, replayFullFixtureAndStandingSequenceRequired: true,
        expectedStandingProbeSteps: start.receipt.standingProbe.samples.length, rootPoseAloneIsNotReadySpawn: true,
        preparationPosesAreNotTaskInitialRestorationTargets: true,
        taskInitialPoseReferencePhase: 'observed-after-required-settle-before-user-instruction',
        sourceObservedSettledPoses: Object.fromEntries(usedObjects.map(entity => [entity.id, start.receipt.finalPoses[entity.id]])),
        nominalOutcomeCount: plan.goals.length, independentGoalMilestones: null,
        longHorizonNotEstablishedByPredicateCount: true, referencePlanProvided: false,
        alternateValidPlansMustPass: true, runtimeBehaviorChanged: false,
        navigationCoverageUnknown: true, boundaryAndAlreadySatisfiedSubgoalReviewPending: true,
        preferenceAssessments: taskIndex === 1 ? [{ publicAnchor: '其他东西尽量别弄乱', source: 'user-request', assessment: 'qualitative', status: 'pending-not-covered-by-current-evaluator', unnecessaryDisturbanceMustBeReviewed: true, notZeroMotionGate: true, helpfulReversibleStagingAllowed: true, noPositivePreferenceScoreUntilReviewed: true }] : [],
      },
    };
  });
  const scene = {
    schemaVersion: 'clawspine.scene-manifest.v1', sceneId: result.scene,
    sourceArtifacts, evidence, entities, regions, routes,
    extensions: { sourceScope: result.scope, physicsDevice: result.physicsDevice, allNavigationUnknown: true, sourceGeometryIsNotNavigableArea: true, description: 'Measured enriched Galileo fixture. Public instructions use ordinary speech; private candidate interpretations are neither fixed scope answers nor demonstrated skills.' },
  };
  const suite = {
    schemaVersion: 'clawspine.scene-task-suite.v1', sceneId: scene.sceneId, stage: 'authoring', tasks,
    extensions: {
      designerRole: 'outer-GPT-coding-designer-and-evaluator', systemUnderTestRole: 'DSH-with-configured-inner-LLMs-and-robot-skills',
      sourceScope: result.scope, status: 'twelve-spoken-goal-candidates-not-admitted-benchmark', priorAcceptedSuiteModified: false,
      warnings: [
        'All candidates remain exploratory and fail normal feasibility, navigation and evaluator admission gates.',
        'These twelve prompts are not twelve independent skill families or proven long-horizon tasks. Shorter language does not prove greater diversity.',
        'The old normative DAGs, mandatory buffers, forced relocation and hidden two-box-only universe were removed, not merely withheld from public text.',
        'Material ambiguity can require a real intent-only human response. No oracle answers or outer-agent execution substitute are generated.',
      ],
    },
  };
  await mkdir(output, { recursive: false, mode: 0o700 });
  const scenePath = join(output, 'scene-manifest.json'), suitePath = join(output, 'candidate-suite.private.json');
  await writeFile(scenePath, json(scene), { flag: 'wx', mode: 0o600 });
  await writeFile(suitePath, json(suite), { flag: 'wx', mode: 0o600 });
  await writeFile(join(output, 'public-missions.json'), json(publicMissions(suite)), { flag: 'wx', mode: 0o600 });
  const { audit } = await loadAndAudit(scenePath, suitePath);
  await writeFile(join(output, 'design-audit.json'), json(audit), { flag: 'wx', mode: 0o600 });
  if (!audit.valid) throw new Error(`Candidate compiler produced an invalid draft; inspect ${join(output, 'design-audit.json')}`);
  const summary = [
    '# Galileo 口头目标任务候选集（尚未准入）', '',
    '这是外层 GPT 设计器基于已有真实隔离 Isaac 场景证据改写的任务草案，不是新的场景运行或 DSH 执行成绩。12 项全部保持 world=unknown，未调低默认准入门槛。', '',
    `实际资产：${usedObjects.map(entity => `${entity.id} (${entity.extensions.registryName})`).join('、')}。`, '',
    '两个实际出生准备位均已通过独立的有限站稳探针，必须重放原始准备请求和站稳序列，不能将仿真结束时的根节点高度/倾斜直接配上默认关节。物品“恢复原位”指发布任务前、沉降结束后的实测姿态。', '',
    '现在只发布人类口头目标。被测模型自己判断对象边界、存放位置与操作顺序；无法由观察消除的实质歧义，允许向真人澄清。不会自动发送私有答案或替机器人规划。', '',
    '私有判定也已重写：不再隐藏旧的逐步操作 DAG、强制缓冲位、强制重复搬动或“两只注册箱子之外都不算”的范围。合理替代方案、已满足的子目标和无需挪动汤罐的整理路径必须可接受。', '',
    '导航长度、载物扫掠、抓取释放、空位容量、意图边界和判定适配器仍待验证。“回来”不能私自解释为机器人出生点；擦台面任务必须等待真人完成声明，不含机器人擦拭技能或自动 oracle 回复。', '',
    '一句话可能需要很多动作，也可能只需一次搬运。下表的候选目标数不等于操作数或长任务深度；未独立验证时不把规划步骤或谓词数量算作长链条覆盖。', '',
    '|任务|声明任务族（待独立审查）|候选结果条件数|候选难度：导航/操作/感知/理解规划/移动操作耦合|', '|---|---|---:|---|',
    ...tasks.map(task => `|${task.id}|${task.family}|${task.extensions.nominalOutcomeCount}|${DIMENSIONS.map(dimension => task.difficulty[dimension].score).join('/')}|`), '',
    '## 自然语言任务', '', ...tasks.flatMap(task => [`### ${task.id}`, '', task.missionText, '']),
    '## 审查结论', '',
    `结构有效：${audit.valid}；可冻结验收：${audit.readyForEvaluation}；声明任务族 ${audit.metrics.distinctDeclaredFamilies}，保守指纹分组 ${audit.metrics.distinctOperationGraphFingerprints}；长任务覆盖 ${audit.metrics.longHorizonFraction}。不为了维持旧指标重新塞回逐步指令。`, '',
    '候选表不能替代完整实验：先解决阻塞项，再冻结所有任务与判定规则，禁止事后挑选成功任务。', '',
  ].join('\n');
  await writeFile(join(output, 'CANDIDATES.md'), summary, { flag: 'wx', mode: 0o600 });
  return { outputDir: output, taskCount: tasks.length, structurallyValid: audit.valid, readyForEvaluation: audit.readyForEvaluation, metrics: audit.metrics, blockerCount: audit.blockers.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) console.log('node scripts/scene-bench/galileo-candidates.mjs --inspection-dir ACTUAL_AUTHORING_OUTPUT --alternate-inspection-dir SECOND_STANDING_PROBED_OUTPUT --output-dir NEW_CANDIDATE_DIRECTORY');
  else {
    const options = {};
    for (let index = 0; index < args.length; index += 2) {
      if (!['--inspection-dir', '--alternate-inspection-dir', '--output-dir'].includes(args[index]) || options[args[index]] || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error('Expected unique --inspection-dir, --alternate-inspection-dir and --output-dir');
      options[args[index]] = args[index + 1];
    }
    if (!options['--inspection-dir'] || !options['--alternate-inspection-dir'] || !options['--output-dir']) throw new Error('--inspection-dir, --alternate-inspection-dir and --output-dir are required');
    compileGalileoCandidates({ inspectionDir: options['--inspection-dir'], alternateInspectionDir: options['--alternate-inspection-dir'], outputDir: options['--output-dir'] }).then(result => console.log(json(result))).catch(error => { console.error(error.message); process.exitCode = 2; });
  }
}
