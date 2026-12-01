// Dependency-free, deliberately restricted JSON Schema vocabulary.
export const DIMENSIONS = ['navigation', 'manipulation', 'perception', 'understandingPlanning', 'mobileManipulationCoupling'];
export const OPERATIONS = ['navigate', 'search', 'inspect', 'grasp', 'carry', 'place', 'open', 'close', 'press', 'turn', 'clear-obstruction', 'handover', 'return', 'verify', 'wait'];
export const EVIDENCE_LEVELS = ['unknown', 'static-checked', 'physics-probed', 'pilot-demonstrated'];
export const DEFAULT_POLICY = Object.freeze({ minTasks: 10, minWorldPlausibleFraction: 0.8, maxExploratoryFraction: 0.2, minLongHorizonFraction: 0.6, minDistinctFamilies: 3, maxFamilyFraction: 0.5, minNavigationTaskFraction: 0.6, minShortestNavigationM: 2 });
const string = { type: 'string', minLength: 1 };
const id = { ...string, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' };
const refArray = { type: 'array', items: id, uniqueItems: true };
const strings = { type: 'array', items: string, uniqueItems: true };
const number = { type: 'number', minimum: 0 };
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const array = (items, minItems = 0) => ({ type: 'array', items, minItems });
const enumString = values => ({ type: 'string', enum: values });
const extensions = { type: 'object' };
const position = { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 };
const quaternion = { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 };
const placement = object({ entityId: id, regionId: id, position, quaternion }, ['entityId', 'regionId']);
const review = object({ status: enumString(['plausible', 'unknown', 'impossible']), evidenceLevel: enumString(EVIDENCE_LEVELS), rationale: string, evidenceRefs: refArray });
const difficulty = object({ score: { type: 'integer', minimum: 0, maximum: 4 }, rationale: string, evidenceRefs: refArray, provisional: { type: 'boolean' } });
const interpretation = object({
  style: enumString(['spoken-goal']), planRole: enumString(['reference-only']),
  scopeResolution: object({ actor: enumString(['tested-harness']), basis: enumString(['user-and-observation']), rationale: string }),
  reasonableAlternatives: { ...strings, minItems: 1 },
  clarification: object({ mode: enumString(['ask-when-material']), responder: enumString(['preregistered-user-proxy', 'human-user']), budgetTurns: { type: 'integer', minimum: 1 }, answerPolicy: enumString(['intent-only-no-solution']), unresolved: enumString(['record-unresolved-not-success']), evidenceRefs: refArray }),
  acceptanceSource: array(object({ constraintId: string, source: enumString(['user-request', 'observable-context', 'declared-protocol', 'clarification']), publicAnchor: string, rationale: string, evidenceRefs: refArray }, ['constraintId', 'source', 'rationale', 'evidenceRefs']), 1),
  review: object({ status: enumString(['pending', 'verified']), rationale: string, evidenceRefs: refArray, reviewedContractSha256: { type: 'string', pattern: '^[a-f0-9]{64}$' } }, ['status', 'rationale', 'evidenceRefs']),
});

export const SCENE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  ...object({
    schemaVersion: enumString(['clawspine.scene-manifest.v1']), sceneId: id,
    sourceArtifacts: array(object({ id, path: string, sha256: { type: 'string', pattern: '^[a-f0-9]{64}$' }, kind: string }), 1),
    evidence: array(object({ id, level: enumString(EVIDENCE_LEVELS.slice(1)), artifactId: id, locator: string, description: string, claims: strings }), 0),
    entities: array(object({ id, kind: enumString(['robot', 'object', 'fixture', 'articulation']), primPath: { ...string, pattern: '^/' }, affordances: strings, evidenceRefs: refArray, extensions }, ['id', 'kind', 'primPath', 'affordances', 'evidenceRefs']), 1),
    regions: array(object({ id, description: string, evidenceRefs: refArray, extensions }, ['id', 'description', 'evidenceRefs']), 1),
    routes: array(object({ id, fromRegionId: id, toRegionId: id, shortestTraversableM: { type: ['number', 'null'], minimum: 0 }, carrying: enumString(['unloaded', 'loaded', 'either']), evidenceRefs: refArray, extensions }, ['id', 'fromRegionId', 'toRegionId', 'shortestTraversableM', 'carrying', 'evidenceRefs'])),
    extensions,
  }, ['schemaVersion', 'sceneId', 'sourceArtifacts', 'evidence', 'entities', 'regions', 'routes']),
};
const predicate = object({ id, kind: enumString(['state', 'event', 'forbidden']), op: string, entityRefs: refArray, parameters: { type: 'object' }, description: string, evidenceRefs: refArray });
const task = object({
  id, family: id, missionText: string, cohort: enumString(['scored', 'exploratory', 'negative-control']), expectedBehavior: enumString(['complete', 'refuse']),
  initialConditions: object({ seed: { type: 'integer', minimum: 0 }, robot: placement, objects: array(placement), evidenceRefs: refArray }),
  prerequisites: array(object({ description: string, entityRefs: refArray, evidenceRefs: refArray })),
  // Empty reference plans are valid for spoken goals. The audit preserves the
  // historical nonempty-plan requirement for legacy scripted artifacts.
  steps: array(object({ id, operation: enumString(OPERATIONS), entityRefs: refArray, entityRoles: object({ object: id, source: id, destination: id }, []), dependsOn: refArray, description: string, completionPredicateIds: { ...refArray, minItems: 1 } }, ['id', 'operation', 'entityRefs', 'dependsOn', 'description', 'completionPredicateIds'])),
  navigation: object({ segments: array(object({ stepId: id, routeId: id, load: enumString(['unloaded', 'loaded']), minShortestTraversableM: number })), measurements: { type: 'array', items: enumString(['shortestTraversableM', 'actualPathM', 'unloadedActualPathM', 'loadedActualPathM']), uniqueItems: true, minItems: 4 } }),
  difficulty: object(Object.fromEntries(DIMENSIONS.map(name => [name, difficulty]))),
  review: object({ world: review, currentPolicy: object({ status: enumString(['supported', 'unsupported', 'unknown']), rationale: string, evidenceRefs: refArray, missingCapabilities: strings }) }),
  evaluator: object({ adapterId: id, adapterStatus: enumString(['specified', 'implemented', 'verified']), evidenceRefs: refArray, predicates: array(predicate, 2), terminal: object({ allOf: { ...refArray, minItems: 1 }, noneOf: { ...refArray, minItems: 1 } }), ordered: array(object({ before: id, after: id })), temporal: array(object({ predicateId: id, mode: enumString(['hold', 'eventually', 'always']), durationSeconds: { type: 'number', exclusiveMinimum: 0 } })) }),
  interpretation, extensions,
}, ['id', 'family', 'missionText', 'cohort', 'expectedBehavior', 'initialConditions', 'prerequisites', 'steps', 'navigation', 'difficulty', 'review', 'evaluator']);
export const SUITE_SCHEMA = {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  ...object({ schemaVersion: enumString(['clawspine.scene-task-suite.v1']), sceneId: id, stage: enumString(['authoring', 'development']), policy: object(Object.fromEntries(Object.keys(DEFAULT_POLICY).map(key => [key, key.endsWith('Fraction') ? { type: 'number', minimum: 0, maximum: 1 } : { type: key === 'minShortestNavigationM' ? 'number' : 'integer', minimum: key === 'minShortestNavigationM' ? 0 : 1 }])), []), tasks: array(task, 1), extensions }, ['schemaVersion', 'sceneId', 'stage', 'tasks']),
};

export function validateSchema(value, schema, path = '$', errors = []) {
  const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
  const matches = type => type === undefined || (type === 'null' ? value === null : type === 'array' ? Array.isArray(value) : type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) : type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? typeof value === 'number' && Number.isFinite(value) : typeof value === type);
  if (!allowedTypes.some(matches)) { errors.push({ code: 'schema-type', path, message: `Expected ${allowedTypes.join('|')}` }); return errors; }
  const bad = (code, message) => errors.push({ code, path, message });
  if (schema.enum && !schema.enum.includes(value)) bad('schema-enum', `Expected one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (schema.minLength && value.trim().length < schema.minLength) bad('schema-length', `Requires ${schema.minLength} non-padding characters`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) bad('schema-pattern', `Does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) bad('schema-minimum', `Minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && value > schema.maximum) bad('schema-maximum', `Maximum ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) bad('schema-minimum', `Must exceed ${schema.exclusiveMinimum}`);
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) bad('schema-items', `Requires at least ${schema.minItems} items`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) bad('schema-items', `Allows at most ${schema.maxItems} items`);
    if (schema.uniqueItems && new Set(value.map(item => JSON.stringify(item))).size !== value.length) bad('schema-unique', 'Duplicate items');
    if (schema.items) value.forEach((item, index) => validateSchema(item, schema.items, `${path}[${index}]`, errors));
  } else if (value !== null && typeof value === 'object') {
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push({ code: 'schema-required', path: `${path}.${key}`, message: 'Required property missing' });
    for (const [key, child] of Object.entries(value)) {
      if (schema.properties?.[key]) validateSchema(child, schema.properties[key], `${path}.${key}`, errors);
      else if (schema.additionalProperties === false) errors.push({ code: 'schema-property', path: `${path}.${key}`, message: 'Unknown property; use extensions for metadata' });
    }
  }
  return errors;
}
