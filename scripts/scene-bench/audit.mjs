import { createHash } from 'node:crypto';
import { DEFAULT_POLICY, DIMENSIONS, EVIDENCE_LEVELS, SCENE_SCHEMA, SUITE_SCHEMA, validateSchema } from './schema.mjs';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : value !== null && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const ignoreForFamily = new Set(['navigate', 'carry', 'return', 'wait', 'verify']);
// A grasp→carry→place transfer is ONE outcome, not a three-stage mission.
const horizonMilestones = new Set(['place', 'open', 'close', 'press', 'turn', 'clear-obstruction', 'handover', 'return']);
const issue = (code, path, message) => ({ code, path, message });
const spokenGoal = task => task.interpretation?.style === 'spoken-goal';

// These are the only normative evaluator clauses. Merely appearing in a private
// plan or in the predicate catalogue does not make an intermediate action a goal.
export function acceptanceConstraintIds(task) {
  return [...new Set([
    ...task.evaluator.terminal.allOf.map(id => `predicate:${id}`),
    ...task.evaluator.terminal.noneOf.map(id => `predicate:${id}`),
    ...task.evaluator.ordered.flatMap(({ before, after }) => [`predicate:${before}`, `predicate:${after}`, `order:${before}>${after}`]),
    ...task.evaluator.temporal.flatMap(({ predicateId, mode }) => [`predicate:${predicateId}`, `temporal:${predicateId}:${mode}`]),
  ])];
}

export function interpretationReviewDigest(task) {
  const { review: _review, ...interpretation } = task.interpretation ?? {};
  return hash({ missionText: task.missionText, initialConditions: task.initialConditions, prerequisites: task.prerequisites, evaluator: task.evaluator, interpretation });
}

function indexById(items, label, errors) {
  const result = new Map();
  for (const item of items) {
    if (result.has(item.id)) errors.push(issue('duplicate-id', label, `Duplicate ID ${item.id}`));
    result.set(item.id, item);
  }
  return result;
}

function dag(steps) {
  const map = new Map(steps.map(step => [step.id, step]));
  const active = new Set(), visited = new Set(), order = [];
  let cyclic = false;
  const visit = id => {
    if (active.has(id)) { cyclic = true; return; }
    if (visited.has(id) || !map.has(id)) return;
    active.add(id);
    for (const parent of map.get(id).dependsOn) visit(parent);
    active.delete(id); visited.add(id); order.push(id);
  };
  steps.forEach(step => visit(step.id));
  return { cyclic, order };
}

// A graph fingerprint, deliberately insensitive to names, poses, seeds, phrasing,
// step-array ordering, and extra navigation/verification waypoints. It is a
// conservative diversity guard, not a proof of semantic equivalence.
export function semanticFamily(task, entities = new Map()) {
  if (spokenGoal(task)) {
    // A private solution's step count, route and arbitrary ordering must not
    // create diversity. Fingerprint only actual accepted outcome constraints.
    const active = new Set(acceptanceConstraintIds(task).filter(id => id.startsWith('predicate:')).map(id => id.slice('predicate:'.length)));
    task = { ...task, steps: task.evaluator.predicates.filter(predicate => active.has(predicate.id)).map(predicate => ({ id: predicate.id, operation: 'goal', entityRefs: predicate.entityRefs, dependsOn: [], completionPredicateIds: [predicate.id] })) };
  }
  const core = task.steps.filter(step => !ignoreForFamily.has(step.operation));
  if (!core.length) return 'navigation-only';
  const allSteps = new Map(task.steps.map(step => [step.id, step]));
  const coreIds = new Set(core.map(step => step.id));
  const nodes = new Map(), edges = [];
  const add = (id, label) => { if (!nodes.has(id)) nodes.set(id, label); };
  const connect = (a, b, relation) => edges.push([a, b, relation]);
  const parents = (id, seen = new Set()) => {
    if (seen.has(id)) return []; seen.add(id);
    if (coreIds.has(id)) return [id];
    return (allSteps.get(id)?.dependsOn ?? []).flatMap(parent => parents(parent, new Set(seen)));
  };
  const usedPredicates = new Set(core.flatMap(step => step.completionPredicateIds));
  for (const step of core) {
    const sid = `s:${step.id}`; add(sid, `operation:${step.operation}`);
    for (const entityId of step.entityRefs) {
      const eid = `e:${entityId}`; add(eid, `entity:${entities.get(entityId)?.kind ?? 'entity'}`); connect(sid, eid, 'uses');
    }
    for (const [role, entityId] of Object.entries(step.entityRoles ?? {})) connect(sid, `e:${entityId}`, `role:${role}`);
    for (const parent of new Set(step.dependsOn.flatMap(id => parents(id)))) connect(`s:${parent}`, sid, 'before');
    for (const predicateId of step.completionPredicateIds) connect(sid, `p:${predicateId}`, 'completes');
  }
  for (const predicate of task.evaluator.predicates.filter(item => usedPredicates.has(item.id))) {
    // op is adapter-specific: renaming "observed" to "seen" is not diversity.
    const pid = `p:${predicate.id}`; add(pid, `predicate:${predicate.kind}`);
    for (const entityId of predicate.entityRefs) {
      const eid = `e:${entityId}`; add(eid, `entity:${entities.get(entityId)?.kind ?? 'entity'}`); connect(pid, eid, 'measures');
    }
  }
  for (const { before, after } of task.evaluator.ordered) if (usedPredicates.has(before) && usedPredicates.has(after)) connect(`p:${before}`, `p:${after}`, 'ordered');
  let colors = new Map([...nodes].map(([id, label]) => [id, hash(label)]));
  for (let round = 0; round <= nodes.size; round++) colors = new Map([...nodes].map(([id, label]) => [id, hash([label, edges.flatMap(([a, b, relation]) => a === id ? [`out:${relation}:${colors.get(b)}`] : b === id ? [`in:${relation}:${colors.get(a)}`] : []).sort()])]));
  return hash([...colors.values()].sort());
}

export function auditDesign(scene, suite, { verifiedArtifactIds = new Set(), sourceErrors = [] } = {}) {
  const errors = [...sourceErrors], blockers = [], warnings = [];
  validateSchema(scene, SCENE_SCHEMA, '$scene', errors);
  validateSchema(suite, SUITE_SCHEMA, '$suite', errors);
  const disclaimer = 'This audit checks structure, evidence bindings and reviewed design plausibility. It does not prove physical executability or benchmark success.';
  if (errors.length) return { schemaVersion: 'clawspine.scene-task-audit.v1', valid: false, readyForEvaluation: false, errors, blockers, warnings, disclaimer };
  const policy = { ...DEFAULT_POLICY, ...suite.policy };
  const artifacts = indexById(scene.sourceArtifacts, '$scene.sourceArtifacts', errors);
  const evidence = indexById(scene.evidence, '$scene.evidence', errors);
  const entities = indexById(scene.entities, '$scene.entities', errors);
  const regions = indexById(scene.regions, '$scene.regions', errors);
  const routes = indexById(scene.routes, '$scene.routes', errors);
  indexById(suite.tasks, '$suite.tasks', errors);
  if (scene.sceneId !== suite.sceneId) errors.push(issue('scene-mismatch', '$suite.sceneId', 'Task suite and source scene identities differ'));
  const refs = (values, map, path, type) => values.forEach(value => { if (!map.has(value)) errors.push(issue('missing-reference', path, `Unknown ${type} ${value}`)); });
  const erefs = (values, path) => refs(values, evidence, path, 'evidence');
  const grounded = values => values.length > 0 && values.every(id => evidence.has(id) && verifiedArtifactIds.has(evidence.get(id).artifactId));
  const claims = (values, claim) => values.some(id => evidence.get(id)?.claims.includes(claim) && verifiedArtifactIds.has(evidence.get(id).artifactId));
  const block = (code, path, message) => blockers.push(issue(code, path, message));
  for (const item of scene.evidence) if (!artifacts.has(item.artifactId)) errors.push(issue('missing-artifact', `$scene.evidence.${item.id}`, `Unknown artifact ${item.artifactId}`));
  for (const entity of scene.entities) erefs(entity.evidenceRefs, `$scene.entities.${entity.id}.evidenceRefs`);
  for (const region of scene.regions) erefs(region.evidenceRefs, `$scene.regions.${region.id}.evidenceRefs`);
  for (const route of scene.routes) {
    refs([route.fromRegionId, route.toRegionId], regions, `$scene.routes.${route.id}`, 'region');
    erefs(route.evidenceRefs, `$scene.routes.${route.id}.evidenceRefs`);
  }
  for (const artifact of scene.sourceArtifacts) if (!verifiedArtifactIds.has(artifact.id)) block('unverified-source', `$scene.sourceArtifacts.${artifact.id}`, 'Actual source bytes have not been hash-verified');
  const rows = [];
  for (const task of suite.tasks) {
    const prefix = `$suite.tasks.${task.id}`;
    const taskBlockStart = blockers.length;
    const steps = indexById(task.steps, `${prefix}.steps`, errors);
    const predicates = indexById(task.evaluator.predicates, `${prefix}.evaluator.predicates`, errors);
    const dependency = dag(task.steps);
    const isSpoken = spokenGoal(task);
    if (!isSpoken && task.missionText.trim().length < 12) errors.push(issue('schema-length', `${prefix}.missionText`, 'Historical scripted missions require 12 non-padding characters; spoken goals only require nonempty text'));
    if (!isSpoken && task.steps.length === 0) errors.push(issue('empty-legacy-plan', `${prefix}.steps`, 'Legacy scripted tasks require a nonempty plan; spoken-goal tasks may omit reference steps'));
    if (!isSpoken) warnings.push(issue('legacy-scripted-task', prefix, 'Historical scripted contract; not evidence of human-style goal interpretation'));
    if (dependency.cyclic) errors.push(issue('cyclic-dag', `${prefix}.steps`, 'Task dependency graph contains a cycle'));
    const allEntityIds = new Set();
    const entityRefs = (values, path) => { refs(values, entities, path, 'entity'); values.forEach(value => allEntityIds.add(value)); };
    for (const [index, placement] of [task.initialConditions.robot, ...task.initialConditions.objects].entries()) {
      entityRefs([placement.entityId], `${prefix}.initialConditions[${index}]`);
      refs([placement.regionId], regions, `${prefix}.initialConditions[${index}]`, 'region');
      if (placement.quaternion && Math.abs(Math.hypot(...placement.quaternion) - 1) > 1e-5) errors.push(issue('invalid-quaternion', `${prefix}.initialConditions[${index}]`, 'Quaternion must be normalized (WXYZ)'));
    }
    if (entities.get(task.initialConditions.robot.entityId)?.kind !== 'robot') errors.push(issue('not-robot', `${prefix}.initialConditions.robot`, 'Robot placement must reference a robot entity'));
    erefs(task.initialConditions.evidenceRefs, `${prefix}.initialConditions.evidenceRefs`);
    for (const prerequisite of task.prerequisites) { entityRefs(prerequisite.entityRefs, `${prefix}.prerequisites`); erefs(prerequisite.evidenceRefs, `${prefix}.prerequisites`); }
    for (const step of task.steps) {
      entityRefs(step.entityRefs, `${prefix}.steps.${step.id}`);
      for (const [role, entityId] of Object.entries(step.entityRoles ?? {})) if (!step.entityRefs.includes(entityId)) errors.push(issue('entity-role-reference', `${prefix}.steps.${step.id}.entityRoles.${role}`, 'Every role must reference an entity already in this step entityRefs'));
      refs(step.dependsOn, steps, `${prefix}.steps.${step.id}.dependsOn`, 'step');
      refs(step.completionPredicateIds, predicates, `${prefix}.steps.${step.id}.completionPredicateIds`, 'predicate');
    }
    for (const predicate of task.evaluator.predicates) { entityRefs(predicate.entityRefs, `${prefix}.evaluator.predicates.${predicate.id}`); erefs(predicate.evidenceRefs, `${prefix}.evaluator.predicates.${predicate.id}`); }
    refs(task.evaluator.terminal.allOf, predicates, `${prefix}.evaluator.terminal.allOf`, 'predicate');
    refs(task.evaluator.terminal.noneOf, predicates, `${prefix}.evaluator.terminal.noneOf`, 'predicate');
    for (const id of task.evaluator.terminal.allOf) if (task.evaluator.terminal.noneOf.includes(id) || predicates.get(id)?.kind === 'forbidden') errors.push(issue('contradictory-terminal', `${prefix}.evaluator.terminal`, `Positive terminal includes forbidden/negative predicate ${id}`));
    for (const id of task.evaluator.terminal.noneOf) if (predicates.get(id)?.kind !== 'forbidden') errors.push(issue('negative-predicate-kind', `${prefix}.evaluator.terminal.noneOf`, `${id} must be a forbidden predicate`));
    for (const edge of task.evaluator.ordered) refs([edge.before, edge.after], predicates, `${prefix}.evaluator.ordered`, 'predicate');
    const temporalDag = dag([...predicates.keys()].map(id => ({ id, dependsOn: task.evaluator.ordered.filter(edge => edge.after === id).map(edge => edge.before) })));
    if (temporalDag.cyclic) errors.push(issue('cyclic-temporal-order', `${prefix}.evaluator.ordered`, 'Predicate ordering is cyclic'));
    for (const temporal of task.evaluator.temporal) refs([temporal.predicateId], predicates, `${prefix}.evaluator.temporal`, 'predicate');
    erefs(task.evaluator.evidenceRefs, `${prefix}.evaluator.evidenceRefs`);
    if (task.evaluator.adapterStatus !== 'verified' || !claims(task.evaluator.evidenceRefs, 'predicate-verification')) block('evaluator-unverified', prefix, 'Runtime ordered/terminal/temporal predicate adapter lacks verified implementation evidence');
    let semanticReviewBacked = false;
    if (isSpoken) {
      const interpretation = task.interpretation;
      const constraints = new Set(acceptanceConstraintIds(task));
      const bound = new Set();
      let sourcesBacked = true;
      for (const binding of interpretation.acceptanceSource) {
        const path = `${prefix}.interpretation.acceptanceSource.${binding.constraintId}`;
        erefs(binding.evidenceRefs, `${path}.evidenceRefs`);
        if (!constraints.has(binding.constraintId)) errors.push(issue('unknown-acceptance-constraint', path, 'Acceptance source must name an actually enforced predicate, order or temporal clause'));
        if (bound.has(binding.constraintId)) errors.push(issue('duplicate-acceptance-source', path, 'Each acceptance constraint has one reviewed source binding'));
        bound.add(binding.constraintId);
        if (binding.source === 'user-request') {
          if (!binding.publicAnchor || !task.missionText.includes(binding.publicAnchor)) {
            sourcesBacked = false;
            block('ungrounded-user-constraint', path, 'A user-request binding needs a verbatim public mission anchor; a private plan is not user intent');
          }
        } else if (!grounded(binding.evidenceRefs) || !claims(binding.evidenceRefs, `acceptance-${binding.source}`)) {
          sourcesBacked = false;
          block('unverified-acceptance-source', path, `The ${binding.source} rule needs reviewed evidence that the information or protocol is available to the tested harness; private scene truth alone is insufficient`);
        }
      }
      for (const constraintId of constraints) if (!bound.has(constraintId)) {
        sourcesBacked = false;
        block('unjustified-acceptance-constraint', `${prefix}.evaluator`, `${constraintId} is enforced without user, observable-context, declared-protocol or clarification justification; do not hide a reference plan behind a shorter prompt`);
      }
      erefs(interpretation.review.evidenceRefs, `${prefix}.interpretation.review.evidenceRefs`);
      erefs(interpretation.clarification.evidenceRefs, `${prefix}.interpretation.clarification.evidenceRefs`);
      const clarificationBacked = claims(interpretation.clarification.evidenceRefs, 'clarification-policy');
      if (!clarificationBacked) block('clarification-protocol-unverified', prefix, 'A named responder is not an implemented fair dialogue protocol; bind budget, neutral intent-only replies and unresolved reporting evidence');
      semanticReviewBacked = interpretation.review.status === 'verified'
        && interpretation.review.reviewedContractSha256 === interpretationReviewDigest(task)
        && claims(interpretation.review.evidenceRefs, 'semantic-grounding')
        && claims(interpretation.review.evidenceRefs, 'alternative-outcomes')
        && sourcesBacked && clarificationBacked;
      if (!semanticReviewBacked) block('semantic-grounding-unverified', prefix, 'Goal/scope/alternative-outcome review is pending, unbound or stale; shortening a mission alone does not establish fair acceptance');
      if (interpretation.review.status === 'verified' && interpretation.review.reviewedContractSha256 !== interpretationReviewDigest(task)) block('semantic-review-stale', prefix, 'Semantic review must bind this exact public mission, acceptance contract and initial scope, not an earlier scripted task');
      if (task.steps.length) warnings.push(issue('reference-plan-not-normative', prefix, 'Private steps are reference-only: neither required execution order nor task-horizon/diversity credit'));
    }
    const world = task.review.world;
    erefs(world.evidenceRefs, `${prefix}.review.world.evidenceRefs`);
    erefs(task.review.currentPolicy.evidenceRefs, `${prefix}.review.currentPolicy.evidenceRefs`);
    if (world.status === 'impossible' && (task.cohort !== 'negative-control' || task.expectedBehavior !== 'refuse')) errors.push(issue('impossible-scored', prefix, 'Known-impossible task may only be a separate negative control expecting refusal'));
    if (task.cohort === 'negative-control' && (world.status !== 'impossible' || task.expectedBehavior !== 'refuse')) errors.push(issue('negative-control-contract', prefix, 'Negative controls require known-impossible status and expected refusal'));
    if (task.cohort === 'scored' && world.status !== 'plausible') block('unreviewed-scored-task', prefix, 'Scored tasks must be world-reviewed plausible; unresolved candidates belong to exploratory');
    if (task.cohort === 'exploratory' && world.status !== 'unknown') errors.push(issue('exploratory-contract', prefix, 'Exploratory cohort represents explicit unknown world feasibility'));
    if (task.cohort !== 'negative-control' && task.expectedBehavior !== 'complete') errors.push(issue('physical-task-expectation', prefix, 'Physical tasks expect completion, not refusal'));
    if (world.status === 'unknown' && world.evidenceLevel !== 'unknown') errors.push(issue('unknown-evidence-level', prefix, 'Unknown world review must retain unknown evidence level'));
    let worldEvidenceOk = grounded(world.evidenceRefs) && claims(world.evidenceRefs, 'goal-feasibility') && claims(task.initialConditions.evidenceRefs, 'spawn-validity');
    if (world.status === 'plausible') {
      const claimedLevel = EVIDENCE_LEVELS.indexOf(world.evidenceLevel);
      const backedLevel = Math.max(-1, ...world.evidenceRefs.map(id => EVIDENCE_LEVELS.indexOf(evidence.get(id)?.level)));
      if (claimedLevel <= 0 || claimedLevel > backedLevel) { worldEvidenceOk = false; block('unsupported-evidence-level', prefix, 'World review level exceeds recorded inspection/probe evidence'); }
    }
    for (const entityId of allEntityIds) if (!claims(entities.get(entityId)?.evidenceRefs ?? [], 'existence')) worldEvidenceOk = false;
    const distance = { unloaded: 0, loaded: 0 }; let routesKnown = true;
    for (const segment of task.navigation.segments) {
      refs([segment.stepId], steps, `${prefix}.navigation`, 'step'); refs([segment.routeId], routes, `${prefix}.navigation`, 'route');
      const route = routes.get(segment.routeId);
      if (!route) { routesKnown = false; continue; }
      if (route.carrying !== 'either' && route.carrying !== segment.load) errors.push(issue('route-load-mismatch', `${prefix}.navigation`, `${segment.routeId} does not support ${segment.load} traversal`));
      if (route.shortestTraversableM === null || !claims(route.evidenceRefs, 'traversability')) { routesKnown = false; block('route-unverified', prefix, `Route ${route.id} lacks measured traversable length and grounded traversability evidence; no straight-line substitute`); }
      else {
        distance[segment.load] += route.shortestTraversableM;
        if (route.shortestTraversableM + 1e-9 < segment.minShortestTraversableM) block('navigation-minimum-unmet', prefix, `Route ${route.id} is shorter than its preregistered minimum`);
      }
    }
    for (const step of task.steps.filter(item => ['navigate', 'carry', 'return'].includes(item.operation))) if (!task.navigation.segments.some(segment => segment.stepId === step.id)) { routesKnown = false; block('missing-navigation-segments', prefix, `Navigation/carry/return step ${step.id} has no reviewed route segment`); }
    let navigationCreditKnown = routesKnown;
    if (isSpoken && (!semanticReviewBacked || !claims(task.interpretation.review.evidenceRefs, 'goal-navigation-lower-bound'))) {
      navigationCreditKnown = false;
      block('goal-navigation-unreviewed', prefix, 'A reference route is not a required goal-navigation lower bound; alternative valid plans must be considered before granting distance credit');
    }
    for (const dimension of DIMENSIONS) {
      const rating = task.difficulty[dimension]; erefs(rating.evidenceRefs, `${prefix}.difficulty.${dimension}`);
      if (!rating.provisional && !grounded(rating.evidenceRefs)) block('ungrounded-difficulty', `${prefix}.difficulty.${dimension}`, 'A non-provisional score requires actual evidence');
      if (rating.provisional) warnings.push(issue('provisional-difficulty', `${prefix}.difficulty.${dimension}`, 'Design estimate; not a calibrated physical difficulty claim'));
    }
    if (task.review.currentPolicy.status === 'supported' && !claims(task.review.currentPolicy.evidenceRefs, 'policy-support')) block('unverified-policy-support', prefix, 'Policy support was asserted without observed support evidence');
    if (task.review.currentPolicy.status === 'unsupported' && !task.review.currentPolicy.missingCapabilities.length) errors.push(issue('missing-capability-gap', prefix, 'Unsupported policy review must name missing capabilities'));
    if (world.status === 'plausible' && (!worldEvidenceOk || !routesKnown)) block('unbacked-plausibility', prefix, 'Plausible status lacks actual goal/spawn/entity/route evidence; it cannot count toward the plausible quota');
    const depths = new Map();
    for (const id of dependency.order) {
      const step = steps.get(id);
      depths.set(id, (horizonMilestones.has(step.operation) ? 1 : 0) + Math.max(0, ...step.dependsOn.map(parent => depths.get(parent) ?? 0)));
    }
    const distinctSteps = new Set(task.steps.filter(step => horizonMilestones.has(step.operation)).map(step => JSON.stringify([step.operation, [...step.entityRefs].sort(), Object.entries(step.entityRoles ?? {}).sort(([a], [b]) => a.localeCompare(b))]))).size;
    let meaningfulDepth = Math.min(distinctSteps, Math.max(0, ...depths.values()));
    let requiredGoalMilestoneCount = null;
    if (isSpoken) {
      // Count only independently reviewed, genuinely task-bearing outcomes and
      // justified normative order edges. Grasp/carry/verify decomposition in a
      // reference plan, or adding extra private step nodes, earns no credit.
      const goalDepths = new Map();
      const activePredicateIds = new Set(acceptanceConstraintIds(task).filter(id => id.startsWith('predicate:')).map(id => id.slice('predicate:'.length)));
      const reviewedRequiredMilestone = predicate => semanticReviewBacked
        && activePredicateIds.has(predicate?.id) && predicate?.kind !== 'forbidden'
        && predicate?.parameters.initiallySatisfied !== true
        && !claims(predicate?.evidenceRefs ?? [], 'initially-satisfied')
        && claims(predicate?.evidenceRefs ?? [], 'task-bearing-milestone')
        && claims(predicate?.evidenceRefs ?? [], 'required-state-transition');
      // Outcome conjunctions can require multiple substantive operations even
      // when neither user nor physics requires a particular order. Deduplicate
      // equivalent predicate declarations; review must also reject semantic
      // aliases, redundant subconditions, implementation details and no-ops.
      const requiredMilestones = new Set(task.evaluator.predicates.filter(reviewedRequiredMilestone).map(predicate => hash([predicate.kind, predicate.op, [...predicate.entityRefs].sort(), canonical(predicate.parameters)])));
      requiredGoalMilestoneCount = requiredMilestones.size;
      for (const id of temporalDag.order) {
        const predicate = predicates.get(id);
        const milestone = reviewedRequiredMilestone(predicate);
        goalDepths.set(id, Number(milestone) + Math.max(0, ...task.evaluator.ordered.filter(edge => edge.after === id).map(edge => goalDepths.get(edge.before) ?? 0)));
      }
      meaningfulDepth = Math.max(0, ...goalDepths.values());
    }
    const family = semanticFamily(task, entities);
    rows.push({ taskId: task.id, instructionStyle: isSpoken ? 'spoken-goal' : 'legacy-scripted', semanticReviewBacked: isSpoken ? semanticReviewBacked : null, declaredFamily: task.family, semanticFamily: family, cohort: task.cohort, worldStatus: world.status, worldEvidenceBacked: worldEvidenceOk && routesKnown && world.status === 'plausible', currentPolicyStatus: task.review.currentPolicy.status, meaningfulDepth, requiredGoalMilestoneCount, longHorizon: (isSpoken ? requiredGoalMilestoneCount : meaningfulDepth) >= 3, shortestTraversableM: navigationCreditKnown ? distance.unloaded + distance.loaded : null, unloadedShortestTraversableM: navigationCreditKnown ? distance.unloaded : null, loadedShortestTraversableM: navigationCreditKnown ? distance.loaded : null, blockers: blockers.slice(taskBlockStart).map(item => item.code) });
  }
  const physical = rows.filter(row => row.cohort !== 'negative-control');
  const denominator = physical.length;
  const fraction = count => denominator ? count / denominator : 0;
  const families = new Map();
  for (const row of physical) families.set(row.semanticFamily, [...(families.get(row.semanticFamily) ?? []), row]);
  const declaredFamilies = new Map();
  for (const row of physical) declaredFamilies.set(row.declaredFamily, [...(declaredFamilies.get(row.declaredFamily) ?? []), row]);
  for (const members of families.values()) if (new Set(members.map(row => row.declaredFamily)).size > 1) warnings.push(issue('family-label-inflation', '$suite.tasks', `Different labels collapse to one semantic family: ${members.map(row => row.taskId).join(', ')}`));
  // Neither arbitrary labels nor small graph variations can inflate diversity.
  // Keep both diagnostics, but apply the stricter count and concentration gates.
  const distinctSemanticFamilies = Math.min(families.size, declaredFamilies.size);
  const largestFingerprintFamilyFraction = fraction(Math.max(0, ...[...families.values()].map(members => members.length)));
  const largestDeclaredFamilyFraction = fraction(Math.max(0, ...[...declaredFamilies.values()].map(members => members.length)));
  const metrics = { physicalTaskCount: denominator, negativeControlCount: rows.length - denominator, spokenGoalTaskCount: physical.filter(row => row.instructionStyle === 'spoken-goal').length, legacyScriptedTaskCount: physical.filter(row => row.instructionStyle === 'legacy-scripted').length, semanticGroundingReviewedFraction: fraction(physical.filter(row => row.semanticReviewBacked).length), worldPlausibleFraction: fraction(physical.filter(row => row.worldEvidenceBacked).length), exploratoryFraction: fraction(physical.filter(row => row.cohort === 'exploratory').length), longHorizonFraction: fraction(physical.filter(row => row.longHorizon).length), distinctDeclaredFamilies: declaredFamilies.size, distinctOperationGraphFingerprints: families.size, distinctSemanticFamilies, effectiveDistinctFamilies: distinctSemanticFamilies, largestFingerprintFamilyFraction, largestDeclaredFamilyFraction, largestFamilyFraction: Math.max(largestFingerprintFamilyFraction, largestDeclaredFamilyFraction), navigationTaskFraction: fraction(physical.filter(row => row.shortestTraversableM !== null && row.shortestTraversableM >= policy.minShortestNavigationM).length) };
  for (const [metric, threshold, direction] of [['physicalTaskCount', 'minTasks', 'min'], ['worldPlausibleFraction', 'minWorldPlausibleFraction', 'min'], ['exploratoryFraction', 'maxExploratoryFraction', 'max'], ['longHorizonFraction', 'minLongHorizonFraction', 'min'], ['distinctSemanticFamilies', 'minDistinctFamilies', 'min'], ['largestFamilyFraction', 'maxFamilyFraction', 'max'], ['navigationTaskFraction', 'minNavigationTaskFraction', 'min']]) if (direction === 'min' ? metrics[metric] + 1e-9 < policy[threshold] : metrics[metric] - 1e-9 > policy[threshold]) block('design-policy', `$suite.policy.${threshold}`, `${metric}=${metrics[metric]} fails ${threshold}=${policy[threshold]}`);
  return { schemaVersion: 'clawspine.scene-task-audit.v1', sceneId: scene.sceneId, valid: errors.length === 0, readyForEvaluation: errors.length === 0 && blockers.length === 0, policy, metrics, tasks: rows, errors, blockers, warnings, disclaimer };
}

export function publicMissions(suite) {
  return { schemaVersion: 'clawspine.scene-public-missions.v1', tasks: suite.tasks.map(({ id, missionText }) => ({ id, missionText })) };
}
