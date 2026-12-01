// SYNTHETIC TEST DATA ONLY. Not evidence that any Galileo task is executable.
import { createHash } from 'node:crypto';
import { DIMENSIONS } from '../../scripts/scene-bench/schema.mjs';

export const evidenceBytes = `${JSON.stringify({ proof: { synthetic: true, exists: true } })}\n`;
export function makeDesign() {
  const scene = {
    schemaVersion: 'clawspine.scene-manifest.v1', sceneId: 'synthetic-unit-test-scene',
    sourceArtifacts: [{ id: 'probe', path: 'evidence.json', sha256: createHash('sha256').update(evidenceBytes).digest('hex'), kind: 'synthetic-unit-test-only' }],
    evidence: [{ id: 'proof', level: 'static-checked', artifactId: 'probe', locator: '/proof', description: 'Synthetic unit test fixture, never scene evidence.', claims: ['existence', 'goal-feasibility', 'spawn-validity', 'traversability', 'predicate-verification', 'policy-support'] }],
    entities: [
      { id: 'g1', kind: 'robot', primPath: '/World/Robot', affordances: ['mobile'], evidenceRefs: ['proof'] },
      { id: 'box', kind: 'object', primPath: '/World/Box', affordances: ['graspable'], evidenceRefs: ['proof'] },
      { id: 'cabinet', kind: 'articulation', primPath: '/World/Cabinet', affordances: ['openable', 'support'], evidenceRefs: ['proof'] },
    ],
    regions: [{ id: 'a', description: 'Synthetic region A', evidenceRefs: ['proof'] }, { id: 'b', description: 'Synthetic region B', evidenceRefs: ['proof'] }],
    routes: [{ id: 'a-b', fromRegionId: 'a', toRegionId: 'b', shortestTraversableM: 4, carrying: 'either', evidenceRefs: ['proof'] }, { id: 'b-a', fromRegionId: 'b', toRegionId: 'a', shortestTraversableM: 4, carrying: 'either', evidenceRefs: ['proof'] }],
  };
  const patterns = [['open', 'place', 'close'], ['clear-obstruction', 'place', 'return'], ['press', 'turn', 'handover']];
  const tasks = Array.from({ length: 10 }, (_, index) => {
    const operations = ['navigate', ...patterns[index % patterns.length]];
    const steps = operations.map((operation, stepIndex) => ({ id: `s${stepIndex}`, operation, entityRefs: operation === 'navigate' || operation === 'return' ? ['g1'] : ['box', 'cabinet'], dependsOn: stepIndex ? [`s${stepIndex - 1}`] : [], description: `Synthetic requested ${operation} goal.`, completionPredicateIds: [`p${stepIndex}`] }));
    const predicates = steps.map(step => ({ id: step.completionPredicateIds[0], kind: 'state', op: `${step.operation}-complete`, entityRefs: step.entityRefs, parameters: {}, description: `Measured synthetic ${step.operation} witness.`, evidenceRefs: ['proof'] }));
    predicates.push({ id: 'fall', kind: 'forbidden', op: 'fallen', entityRefs: ['g1'], parameters: {}, description: 'Robot falls.', evidenceRefs: ['proof'] });
    return {
      id: `task-${index + 1}`, family: `family-${index % 3}`, missionText: `Synthetic test mission ${index + 1}: ${patterns[index % 3].join(', then ')}; avoid falling.`, cohort: 'scored', expectedBehavior: 'complete',
      initialConditions: { seed: index, robot: { entityId: 'g1', regionId: 'a' }, objects: [{ entityId: 'box', regionId: 'b' }], evidenceRefs: ['proof'] },
      prerequisites: [{ description: 'Synthetic environment preconditions.', entityRefs: ['box', 'cabinet'], evidenceRefs: ['proof'] }],
      steps,
      navigation: { segments: steps.filter(step => ['navigate', 'return'].includes(step.operation)).map(step => ({ stepId: step.id, routeId: step.operation === 'return' ? 'b-a' : 'a-b', load: 'unloaded', minShortestTraversableM: 2 })), measurements: ['shortestTraversableM', 'actualPathM', 'unloadedActualPathM', 'loadedActualPathM'] },
      difficulty: Object.fromEntries(DIMENSIONS.map(dimension => [dimension, { score: 2, rationale: `Synthetic grounded rationale for ${dimension}.`, evidenceRefs: ['proof'], provisional: false }])),
      review: { world: { status: 'plausible', evidenceLevel: 'static-checked', rationale: 'Synthetic reviewer rationale.', evidenceRefs: ['proof'] }, currentPolicy: { status: 'unsupported', rationale: 'Current test policy intentionally lacks these skills.', evidenceRefs: [], missingCapabilities: ['untrained-test-skills'] } },
      evaluator: { adapterId: 'synthetic-unit-test-oracle', adapterStatus: 'verified', evidenceRefs: ['proof'], predicates, terminal: { allOf: [steps.at(-1).completionPredicateIds[0]], noneOf: ['fall'] }, ordered: steps.slice(1).map((step, i) => ({ before: steps[i].completionPredicateIds[0], after: step.completionPredicateIds[0] })), temporal: [{ predicateId: steps.at(-1).completionPredicateIds[0], mode: 'hold', durationSeconds: 0.5 }] },
    };
  });
  return { scene, suite: { schemaVersion: 'clawspine.scene-task-suite.v1', sceneId: scene.sceneId, stage: 'authoring', tasks } };
}
