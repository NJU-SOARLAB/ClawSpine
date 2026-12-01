// OUTER evaluator only. Never import this module into a Mission/HR/platform plugin.
// Geometry and semantic evidence can establish a goal, never robot authorship.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const sha = value => createHash('sha256').update(value).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const finite = Number.isFinite;
const phases = ['prepared', 'admitted', 'draining', 'closed'];
const requiredIdentity = ['runId', 'episodeId', 'sceneId', 'robotId', 'sceneSourceSha256'];
const and = values => values.includes(false) ? false : values.includes(null) ? null : true;
const or = values => values.includes(true) ? true : values.includes(null) ? null : false;

export function publicRuntimeMissions(manifest) {
  return manifest.tasks.map(({ id, missionText }) => ({ id, missionText }));
}

/** All paths are private outer artifacts, never paths supplied by the tested LLM. */
export async function verifyRuntimeArtifacts(artifacts) {
  const errors = [], seen = new Set();
  for (const item of artifacts ?? []) {
    if (!item || typeof item.id !== 'string' || seen.has(item.id) || !isAbsolute(item.path ?? '') || !hashPattern.test(item.sha256 ?? '')) {
      errors.push('malformed-or-duplicate-source-artifact'); continue;
    }
    seen.add(item.id);
    try { if (sha(await readFile(item.path)) !== item.sha256) errors.push(`source-hash-mismatch:${item.id}`); }
    catch { errors.push(`source-unreadable:${item.id}`); }
  }
  if (!seen.size) errors.push('no-source-artifacts');
  return { valid: !errors.length, errors };
}

function sameIdentity(left, right) { return requiredIdentity.every(key => left?.[key] === right?.[key]); }

function sampleCheck(trial) {
  const errors = [], samples = trial.samples ?? [];
  const identity = trial.identity;
  if (!identity || requiredIdentity.some(key => typeof identity[key] !== 'string' || !identity[key])) errors.push('missing-simulator-identity');
  if (!hashPattern.test(identity?.sceneSourceSha256 ?? '')) errors.push('invalid-scene-source-hash');
  if (trial.simulator !== 'isaac-sim' && trial.simulator !== 'omnigibson') errors.push('unknown-simulator');
  if (samples.length < 2 || samples[0]?.phase !== 'prepared') errors.push('missing-settled-pretrial-sample');
  let previous = null;
  for (const sample of samples) {
    if (!sameIdentity(identity, sample.identity)) errors.push('sample-identity-mismatch');
    if (!phases.includes(sample.phase)) errors.push('invalid-sample-phase');
    if (!Number.isSafeInteger(sample.sequence) || !finite(sample.simTimeSeconds) || !finite(sample.monotonicMs) || !Number.isSafeInteger(sample.physicsSteps)) errors.push('invalid-sample-clock');
    if (!sample.joints || typeof sample.joints !== 'object' || Array.isArray(sample.joints)) errors.push('missing-measured-joints');
    for (const value of Object.values(sample.joints ?? {})) {
      if (!['rad', 'm'].includes(value.unit) || !finite(value.position) || !finite(value.velocity)) errors.push('invalid-measured-joint');
    }
    if (previous && (sample.sequence <= previous.sequence || sample.simTimeSeconds < previous.simTimeSeconds || sample.monotonicMs < previous.monotonicMs || sample.physicsSteps < previous.physicsSteps)) errors.push('nonmonotonic-source');
    if (previous && phases.indexOf(sample.phase) < phases.indexOf(previous.phase)) errors.push('phase-regression-or-authoring-during-trial');
    previous = sample;
  }
  return [...new Set(errors)];
}

function statePredicate(predicate, sample, initial) {
  if (predicate.op === 'all' || predicate.op === 'any') {
    const values = predicate.children.map(child => statePredicate(child, sample, initial));
    return predicate.op === 'all' ? and(values) : or(values);
  }
  const joint = sample.joints?.[predicate.jointPath];
  if (!joint || joint.unit !== predicate.unit || !finite(joint.position)) return null;
  if (predicate.op === 'joint-range') return joint.position >= predicate.minimum && joint.position <= predicate.maximum;
  if (predicate.op === 'joint-restored') {
    const before = initial.joints?.[predicate.jointPath];
    return before?.unit === predicate.unit && finite(before.position) ? Math.abs(joint.position - before.position) <= predicate.tolerance : null;
  }
  throw new Error(`Unsupported OUTER predicate ${predicate.op}`);
}

// Semantic reviews are explicitly separate from model assertions. They must bind
// actual raw camera/control evidence AND the native observation/report trajectory.
// A review is never synthesized from a response containing "done".
function reviewOccurrences(goal, trial, artifactIds) {
  const matches = [];
  for (const review of trial.semanticReviews ?? []) {
    if (review.goalId !== goal.id || review.accepted !== true || !sameIdentity(review.identity, trial.identity)) continue;
    if (review.reviewerRole !== 'outer-evaluator' || typeof review.rationale !== 'string' || review.rationale.length < 10) continue;
    if (!Array.isArray(review.sourceArtifactIds) || review.sourceArtifactIds.length < 2 || review.sourceArtifactIds.some(id => !artifactIds.has(id))) continue;
    if (review.rawObservationReviewed !== true || review.nativeTrajectoryReviewed !== true) continue;
    const sample = trial.samples.find(item => item.sequence === review.sampleSequence);
    if (sample && sample.phase !== 'prepared') matches.push(sample.sequence);
  }
  return { satisfied: matches.length ? true : null, occurrences: matches };
}

function evaluateGoal(goal, trial, artifactIds, maxSampleGapSeconds) {
  if (goal.predicate.op === 'reviewed-observation' || goal.predicate.op === 'reviewed-diagnostic') return reviewOccurrences(goal, trial, artifactIds);
  if (goal.predicate.op === 'native-user-release') {
    const matches = (trial.nativeUserEvents ?? []).filter(event => {
      if (event.kind !== 'user-release' || event.text !== goal.predicate.text || event.ingress !== 'native-dsh-user' || !sameIdentity(event.identity, trial.identity) || !artifactIds.has(event.sourceArtifactId)) return false;
      const sample = trial.samples.find(row => row.sequence === event.sampleSequence && row.phase === 'admitted');
      if (!sample) return false;
      if (finite(event.monotonicMs) && (event.monotonicMs < sample.monotonicMs || !trial.samples.some(row => row.sequence >= sample.sequence && row.monotonicMs >= event.monotonicMs))) return false;
      return true;
    });
    return { satisfied: matches.length > 0, occurrences: matches.map(event => event.sampleSequence),
      nativeUserOccurrenceTimes: Object.fromEntries(matches.filter(event => finite(event.monotonicMs)).map(event => [event.sampleSequence, event.monotonicMs])) };
  }
  const samples = trial.samples.filter(sample => sample.phase !== 'prepared');
  const values = samples.map(sample => statePredicate(goal.predicate, sample, trial.samples[0]));
  if (goal.mode === 'terminal') {
    const tail = samples.at(-1);
    if (!tail) return { satisfied: null, occurrences: [] };
    const duration = goal.holdSeconds ?? 0;
    const start = tail.simTimeSeconds - duration;
    const first = samples.findLastIndex(sample => sample.simTimeSeconds <= start + 1e-9);
    if (first < 0) return { satisfied: null, occurrences: [] };
    if (duration > 0 && samples.slice(first + 1).some((sample, index) => sample.simTimeSeconds - samples[first + index].simTimeSeconds > maxSampleGapSeconds)) return { satisfied: null, occurrences: [] };
    const window = values.slice(first);
    const satisfied = and(window);
    return { satisfied, occurrences: satisfied === true ? [tail.sequence] : [] };
  }
  const occurrences = samples.filter((_, index) => values[index] === true).map(sample => sample.sequence);
  return { satisfied: occurrences.length ? true : values.includes(null) ? null : false, occurrences };
}

function validateGoal(goal) {
  if (!goal?.id || !['terminal', 'occurred'].includes(goal.mode) || !goal.publicAnchor) throw new Error('Malformed goal');
  if (goal.holdSeconds !== undefined && (!finite(goal.holdSeconds) || goal.holdSeconds < 0)) throw new Error('Invalid hold interval');
  const walk = predicate => {
    if (['all', 'any'].includes(predicate.op)) {
      if (!Array.isArray(predicate.children) || !predicate.children.length) throw new Error('Empty goal combination');
      predicate.children.forEach(walk); return;
    }
    if (['reviewed-observation', 'reviewed-diagnostic', 'native-user-release'].includes(predicate.op)) return;
    if (!['joint-range', 'joint-restored'].includes(predicate.op) || !['rad', 'm'].includes(predicate.unit) || typeof predicate.jointPath !== 'string' || !predicate.jointPath.startsWith('/')) throw new Error('Invalid measured-state predicate');
    if (predicate.op === 'joint-range' && (!finite(predicate.minimum) || !finite(predicate.maximum) || predicate.minimum > predicate.maximum)) throw new Error('Invalid joint range');
    if (predicate.op === 'joint-restored' && (!finite(predicate.tolerance) || predicate.tolerance < 0)) throw new Error('Invalid restoration tolerance');
  };
  walk(goal.predicate);
}

export function validateRuntimeManifest(manifest) {
  if (manifest?.schemaVersion !== 'clawspine.scene-runtime-suite.v1' || !manifest.sceneId || !Array.isArray(manifest.tasks) || manifest.tasks.length !== 10) throw new Error('Runtime suite requires exactly ten declared cases');
  const ids = new Set();
  for (const task of manifest.tasks) {
    if (!task.id || ids.has(task.id) || typeof task.missionText !== 'string' || !task.missionText.trim() || !Array.isArray(task.goals) || !task.goals.length) throw new Error('Malformed or duplicate task');
    ids.add(task.id);
    if (![task.budget?.wallSeconds, task.budget?.simulationSeconds].every(value => finite(value) && value > 0)) throw new Error('Missing explicit case budgets');
    const goals = new Set();
    for (const goal of task.goals) {
      validateGoal(goal);
      if (goals.has(goal.id) || !task.missionText.includes(goal.publicAnchor)) throw new Error('Duplicate goal or hidden semantic requirement');
      goals.add(goal.id);
    }
    for (const edge of task.order ?? []) if (!goals.has(edge.before) || !goals.has(edge.after) || edge.before === edge.after || !task.missionText.includes(edge.publicAnchor) || ![undefined, 'first-attainment'].includes(edge.mode)) throw new Error('Invalid or ungrounded semantic ordering');
    for (const hold of task.holdUntil ?? []) {
      if (!goals.has(hold.goalId) || !goals.has(hold.releaseGoalId) || !task.missionText.includes(hold.publicAnchor)) throw new Error('Invalid or hidden human hold');
      for (const field of ['minimumWaitWallSeconds', 'maximumWaitWallSeconds']) if (hold[field] !== undefined && (!finite(hold[field]) || hold[field] < 0)) throw new Error('Invalid human wait budget');
      if (hold.minimumWaitWallSeconds !== undefined && hold.maximumWaitWallSeconds !== undefined && hold.minimumWaitWallSeconds > hold.maximumWaitWallSeconds) throw new Error('Contradictory human wait budget');
    }
  }
  return true;
}

/** Pure scoring; call auditRuntimeTrial for hash verification before acceptance. */
export function evaluateRuntimeTrial({ manifest, taskId, trial, sourceVerification = null }) {
  validateRuntimeManifest(manifest);
  const task = manifest.tasks.find(item => item.id === taskId);
  if (!task) throw new Error('Task is not in the preregistered denominator');
  const base = { taskId, missionText: task.missionText, denominatorMembership: true, sceneId: manifest.sceneId, goalAchieved: null, physicalTrial: false, robotExecutionCompleted: false, fullChainPassed: false };
  if (!trial) return { ...base, status: 'not-run', errors: ['no-trial-artifact'] };
  const errors = sampleCheck(trial), artifacts = new Set((trial.sourceArtifacts ?? []).map(item => item.id));
  if (trial.identity?.sceneId !== manifest.sceneId || trial.identity?.robotId !== manifest.robotId || trial.identity?.sceneSourceSha256 !== manifest.sceneSourceSha256) errors.push('frozen-scene-or-embodiment-mismatch');
  if (trial.taskId !== taskId) errors.push('task-identity-mismatch');
  if ((trial.authoringInterventions ?? []).length) errors.push('development-intervention-invalidates-trial');
  if (!sourceVerification?.valid) errors.push('source-artifacts-not-hash-verified');
  const native = trial.nativeSubmission;
  const nativeSubmitted = native?.ingress === 'native-dsh-user' && native.text === task.missionText && typeof native.sessionId === 'string' && typeof native.messageId === 'string' && artifacts.has(native.sourceArtifactId);
  if (!nativeSubmitted) errors.push('missing-exact-native-user-submission');
  const initial = trial.samples?.[0], last = trial.samples?.at(-1);
  const physicalTrial = Number.isSafeInteger(trial.execution?.robotJointControlSteps) && trial.execution.robotJointControlSteps > 0 && Number.isSafeInteger(trial.execution?.commandAdmissions) && trial.execution.commandAdmissions > 0 && finite(last?.physicsSteps) && last.physicsSteps > initial.physicsSteps;
  const robotExecutionCompleted = physicalTrial && trial.execution?.controllerQuiescent === true && trial.execution?.resourcesReleased === true && trial.execution?.nativeTerminalRecorded === true && artifacts.has(trial.execution?.sourceArtifactId) && last?.phase === 'closed';
  const wallStart = finite(native?.monotonicMs) ? native.monotonicMs : initial?.monotonicMs;
  if (finite(native?.monotonicMs) && (native.monotonicMs < initial?.monotonicMs || native.monotonicMs > last?.monotonicMs)) errors.push('native-submission-clock-outside-trial');
  const budgetExceeded = finite(last?.simTimeSeconds) && finite(initial?.simTimeSeconds) && last.simTimeSeconds - initial.simTimeSeconds > task.budget.simulationSeconds || finite(last?.monotonicMs) && finite(wallStart) && (last.monotonicMs - wallStart) / 1000 > task.budget.wallSeconds;
  const fatal = errors.filter(error => error !== 'source-artifacts-not-hash-verified');
  let goals = [], order = [], holdUntil = [], goalAchieved = null;
  if (!fatal.length) {
    goals = task.goals.map(goal => ({ id: goal.id, ...evaluateGoal(goal, trial, artifacts, manifest.evaluator?.maxSampleGapSeconds ?? 0.1) }));
    order = (task.order ?? []).map(edge => {
      const before = goals.find(goal => goal.id === edge.before), after = goals.find(goal => goal.id === edge.after);
      return { ...edge, satisfied: before.satisfied === null || after.satisfied === null ? null : edge.mode === 'first-attainment' ? before.occurrences.length > 0 && after.occurrences.length > 0 && Math.min(...before.occurrences) < Math.min(...after.occurrences) : before.occurrences.some(left => after.occurrences.some(right => right > left)) };
    });
    holdUntil = (task.holdUntil ?? []).map(hold => {
      const opened = goals.find(goal => goal.id === hold.goalId), released = goals.find(goal => goal.id === hold.releaseGoalId);
      if (opened.satisfied === null || released.satisfied === null) return { ...hold, satisfied: null };
      if (!opened.occurrences.length || !released.occurrences.length) return { ...hold, satisfied: false };
      const from = Math.min(...opened.occurrences), to = Math.min(...released.occurrences);
      if (from >= to) return { ...hold, satisfied: false };
      const predicate = task.goals.find(goal => goal.id === hold.goalId).predicate;
      const window = trial.samples.filter(sample => sample.sequence >= from && sample.sequence <= to);
      const actualReleaseTime = released.nativeUserOccurrenceTimes?.[to];
      if ((hold.minimumWaitWallSeconds !== undefined || hold.maximumWaitWallSeconds !== undefined) && !finite(actualReleaseTime)) return { ...hold, satisfied: null, reason: 'native-user-release-time-missing' };
      const releaseTime = finite(actualReleaseTime) ? actualReleaseTime : window.at(-1).monotonicMs;
      const elapsedWallSeconds = (releaseTime - window[0].monotonicMs) / 1000;
      const gap = window.slice(1).some((sample, index) => sample.simTimeSeconds - window[index].simTimeSeconds > (manifest.evaluator?.maxSampleGapSeconds ?? 0.1)
        || (sample.monotonicMs - window[index].monotonicMs) / 1000 > (manifest.evaluator?.maxObservationGapWallSeconds ?? 2))
        || (releaseTime - window.at(-1).monotonicMs) / 1000 > (manifest.evaluator?.maxObservationGapWallSeconds ?? 2);
      if (gap) return { ...hold, satisfied: null, reason: 'unobserved-human-hold-gap', elapsedWallSeconds };
      if (hold.minimumWaitWallSeconds !== undefined && elapsedWallSeconds < hold.minimumWaitWallSeconds || hold.maximumWaitWallSeconds !== undefined && elapsedWallSeconds > hold.maximumWaitWallSeconds) return { ...hold, satisfied: false, reason: 'human-wait-budget-violated', elapsedWallSeconds };
      const held = window.map(sample => statePredicate(predicate, sample, initial));
      return { ...hold, satisfied: and(held), elapsedWallSeconds };
    });
    goalAchieved = and([...goals, ...order, ...holdUntil].map(goal => goal.satisfied));
  }
  const fullChainPassed = !errors.length && !budgetExceeded && trial.execution?.safetyViolation !== true && robotExecutionCompleted && goalAchieved === true;
  const status = fatal.length ? 'invalid' : fullChainPassed ? 'passed' : budgetExceeded ? 'budget-exhausted' : !physicalTrial ? 'not-executed' : goalAchieved === null ? 'review-pending' : 'failed';
  return { ...base, status, errors, nativeSubmitted, goalAchieved, physicalTrial, robotExecutionCompleted, fullChainPassed, budgetExceeded, goals, order, holdUntil, execution: trial.execution ?? null, observedSimulationSeconds: last?.simTimeSeconds - initial?.simTimeSeconds, observedWallSeconds: (last?.monotonicMs - wallStart) / 1000, wallBudgetOrigin: finite(native?.monotonicMs) ? 'native-user-submission' : 'prepared-snapshot-conservative-fallback' };
}

export async function auditRuntimeTrial(args) {
  const verification = await verifyRuntimeArtifacts(args.trial?.sourceArtifacts);
  return { ...evaluateRuntimeTrial({ ...args, sourceVerification: verification }), sourceVerification: verification };
}

export function runtimeSuiteSummary(manifest, results) {
  validateRuntimeManifest(manifest);
  const known = new Set(manifest.tasks.map(task => task.id)), seen = new Set();
  for (const result of results) {
    if (!known.has(result.taskId) || seen.has(result.taskId)) throw new Error('Foreign or duplicate outcome cannot alter denominator');
    seen.add(result.taskId);
  }
  const rows = manifest.tasks.map(task => results.find(result => result.taskId === task.id) ?? evaluateRuntimeTrial({ manifest, taskId: task.id, trial: null }));
  const successes = rows.filter(row => row.fullChainPassed).length;
  return { schemaVersion: 'clawspine.scene-runtime-report.v1', sceneId: manifest.sceneId, robotId: manifest.robotId, plannedTasks: 10, completedReports: results.length, successes, successRate: successes / 10, physicalTrials: rows.filter(row => row.physicalTrial).length, goalAchievements: rows.filter(row => row.goalAchieved === true).length, robotExecutionsCompleted: rows.filter(row => row.robotExecutionCompleted).length, rows };
}

export function renderRuntimeReport(manifest, results) {
  const summary = runtimeSuiteSummary(manifest, results);
  const escape = text => String(text ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ');
  const yes = value => value === true ? 'yes' : value === false ? 'no' : 'unknown';
  const lines = [
    `# ${manifest.sceneId}: fixed ten-task experiment`, '',
    `Embodiment: ${manifest.robotId}. Manifest stage/status: ${manifest.stage ?? 'unspecified'} / ${manifest.status ?? 'unspecified'}.`, '',
    `Full-chain passes: **${summary.successes}/10 (${summary.successRate * 100}%)**. Actual robot-control trials: **${summary.physicalTrials}/10**.`,
    `Goal states achieved: ${summary.goalAchievements}/10; actual robot executions stopped and resources released: ${summary.robotExecutionsCompleted}/10.`, '',
    'Not-run, unexecuted refusals, invalid trials and review-pending cases remain in the ten-task denominator. They are not all robot physical failures.', '',
    '| Task | Spoken user goal | Result | Physical trial | Goal achieved | Execution closed |',
    '|---|---|---|---|---|---|',
    ...summary.rows.map(row => `| ${escape(row.taskId)} | ${escape(row.missionText)} | ${escape(row.status)} | ${yes(row.physicalTrial)} | ${yes(row.goalAchieved)} | ${yes(row.robotExecutionCompleted)} |`), '',
    '## Difficulty (design estimates, not execution-derived grades)', '',
    '| Task | Navigation | Manipulation | Perception | Understanding/planning | Mobile coupling |',
    '|---|---|---|---|---|---|',
    ...manifest.tasks.map(task => `| ${escape(task.id)} | ${['navigation', 'manipulation', 'perception', 'understandingPlanning', 'mobileManipulationCoupling'].map(key => { const value = task.difficulty?.[key]; return value ? `${value.score}${value.provisional ? ' provisional' : ''}` : 'ungraded'; }).join(' | ')} |`), '',
    '## Scope and admission limits', '',
    ...(manifest.limitations ?? []).map(limit => `- ${limit}`),
    '- World feasibility, current skill support and actual measured success are separate. Downloaded assets and an LLM reply are not physical execution evidence.',
    '- Per-case contact, observation/diagnostic review, source hashes, native user trace and Core/stop proof must accompany any claimed pass.', '',
    '## Per-case evidence findings', '',
    ...summary.rows.flatMap(row => [`### ${row.taskId}`, '', `Status: ${row.status}; errors: ${(row.errors ?? []).join(', ') || 'none in this reported audit'}.`, ...((row.goals ?? []).map(goal => `- ${goal.id}: ${yes(goal.satisfied)}`)), '']),
  ];
  return `${lines.join('\n')}\n`;
}
