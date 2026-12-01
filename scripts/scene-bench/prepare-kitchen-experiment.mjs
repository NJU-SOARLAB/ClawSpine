#!/usr/bin/env node
// OUTER authoring only. This prepares an experimental suite, not formal admission.
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeKitchenRuntimeCandidates } from './kitchen-runtime-candidates.mjs';
import { publicRuntimeMissions, validateRuntimeManifest } from './runtime-evaluator.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function prepareReviewedKitchenManifest(candidate, reviews) {
  const manifest = structuredClone(candidate);
  const starts = {
    A: [2.5, -2, 0, Math.PI / 2],
    B: [0.9, -2, 0, Math.PI / 2],
    C: [4.5, -2, 0, Math.PI / 2],
  };
  const mapping = ['B', 'A', 'B', 'C', 'A', 'B', 'C', 'C', 'A', 'B'];
  const uncertain = new Set([5, 6, 7, 10]);
  manifest.stage = 'development-experiment-prepared';
  manifest.status = 'not-formally-admitted';
  manifest.experiment = {
    kind: 'frozen-version-zero-shot-functional-measurement',
    formalWorldAdmissionPassed: false,
    reviewEvidence: reviews,
    reviewResolution: [
      'Kitchen-08: actual top lids 001/003 only; lower drip-tray cover excluded.',
      'Kitchen-09: first actual drawer opening must follow the lever diagnostic.',
      'Kitchen-10: before execution, replaced human-paced access with robot-led inspection/restoration. No human wait/release remains.',
      'Opening/closure thresholds remain provisional operational proxies, not calibrated universal task semantics.',
    ],
    observations: 'live simulator-semantic catalog, live fixture joints, actual G1 pose/joints, head RGB/depth and observer RGB; no private task predicates or reference plan',
    noWithinTrialInterventions: true,
    freshNativeProfileAndSimulatorPerCase: true,
    noAdmittedTrialRetries: true,
    checkpoint: 'unchanged GR00T N1.6 G1 box-specialized checkpoint; novel fixture skill coverage unproven',
    task10RevisionBeforeExecution: true,
  };
  manifest.readiness.worldPlausibleCount = 6;
  manifest.readiness.worldPlausibilityEvidenceLevel = 'independent-static-review-not-G1-grasp-or-IK-proof';
  manifest.readiness.materiallyUncertainWorldCount = 4;
  manifest.readiness.semanticReviewVerified = false;
  manifest.readiness.semanticReviewStatus = 'reviewed-oral-goal-boundaries-with-provisional-operational-thresholds';
  manifest.readiness.robotSpawnPhysicsVerified = false;
  for (const [index, task] of manifest.tasks.entries()) {
    const start = mapping[index];
    task.initialConditions.robotSpawn = starts[start];
    task.initialConditions.startId = start;
    task.initialConditions.startupVerification = '100 real hold environment/control steps before native submission; failure is not-run, never silently change spawn';
    task.initialConditions.standingEvidence = start === 'A' ? 'same declared central spawn as previous actual development probes; each trial rechecks' : 'static clear-floor proposal; actual initial standing check pending';
    task.feasibility.world = uncertain.has(index + 1) ? 'materially-uncertain-robot-reach-or-access' : 'static-plausible-robot-grasp-and-IK-unproven';
    task.feasibility.semanticReview = 'reviewed-boundaries-provisional-measured-thresholds';
    task.feasibility.currentHarness = 'unproven-zero-shot-articulated-contact';
    task.difficulty.navigation.score = 2;
    task.difficulty.navigation.rationale = 'Declared metre-separated aisle start and fixture work points; not a measured shortest route or loaded-navigation proof.';
    if (index === 9) {
      task.difficulty.understandingPlanning.score = 2;
      task.difficulty.understandingPlanning.rationale = 'Nested access, actual inspection and subsequent restoration; no removed human-synchronization difficulty credit.';
    }
  }
  manifest.limitations.push('Six static plausible / four materially uncertain is below the formal eight-of-ten plausibility target; these are experimental measurements, not an admitted general benchmark.');
  manifest.limitations.push('All ten primarily test articulated-fixture contact, with three metre-separated starts; no payload transport and no validated route map.');
  validateRuntimeManifest(manifest);
  return manifest;
}

export async function prepareKitchenExperiment({ inspectionDir, reviewPath, spawnReviewPath, outputDir }) {
  const inventoryPath = join(resolve(inspectionDir), 'scene-inventory.json');
  const bytes = await readFile(inventoryPath), inventory = JSON.parse(bytes);
  const source = inventory.usedLayers.find(layer => layer.realPath === '/scene/scene.usd');
  if (!/^[a-f0-9]{64}$/.test(source?.sha256 ?? '')) throw new Error('Actual scene source identity missing');
  const reviews = [];
  for (const [role, path] of [['independent-pre-evaluation-review', reviewPath], ['spawn-and-task10-revision-review', spawnReviewPath]]) {
    const absolute = resolve(path), content = await readFile(absolute);
    if (!content.toString('utf8').includes(source.sha256)) throw new Error('Review does not bind the actual scene');
    reviews.push({ role, path: absolute, sha256: sha(content) });
  }
  reviews.push({ role: 'actual-scene-inventory', path: inventoryPath, sha256: sha(bytes) });
  const manifest = prepareReviewedKitchenManifest(makeKitchenRuntimeCandidates(inventory, {
    inventorySha256: sha(bytes), sceneSourceSha256: source.sha256, robotId: 'g1-sim',
  }), reviews);
  const output = resolve(outputDir);
  await mkdir(output, { recursive: false, mode: 0o700 });
  for (const [name, value] of [['private-experiment.json', manifest], ['public-missions.json', publicRuntimeMissions(manifest)]]) {
    await writeFile(join(output, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  return { outputDir: output, tasks: manifest.tasks.length, status: manifest.status, formalWorldAdmissionPassed: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = {}, args = process.argv.slice(2);
  const fields = { '--inspection-dir': 'inspectionDir', '--review': 'reviewPath', '--spawn-review': 'spawnReviewPath', '--output-dir': 'outputDir' };
  for (let i = 0; i < args.length; i += 2) {
    if (!fields[args[i]] || !args[i + 1] || options[fields[args[i]]]) throw new Error('Supply --inspection-dir --review --spawn-review --output-dir once each');
    options[fields[args[i]]] = args[i + 1];
  }
  if (Object.values(fields).some(key => !options[key])) throw new Error('All four explicit input/output paths are required');
  console.log(JSON.stringify(await prepareKitchenExperiment(options), null, 2));
}
