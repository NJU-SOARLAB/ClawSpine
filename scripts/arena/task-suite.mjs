import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const defaultSuitePath = fileURLToPath(new URL('./task-suite.json', import.meta.url));
export function readTaskSuite(path = defaultSuitePath) {
  const bytes = readFileSync(path);
  const suite = JSON.parse(bytes);
  if (suite.schema !== 'clawspine.arena-task-suite.v1' || suite.plannedTrials !== 10
    || suite.tasks?.length !== 10 || suite.requiredSuccesses !== 7
    || new Set(suite.tasks.map(x => x.taskId)).size !== 10
    || new Set(suite.tasks.map(x => x.seed)).size !== 10
    || new Set(suite.tasks.map(x => x.scenario)).size !== 10) throw new Error('Invalid fixed ten-case suite');
  for (const task of suite.tasks) {
    if (!/^arena-task-\d{2}$/u.test(task.taskId) || !Number.isSafeInteger(task.seed)
      || task.seed < 0 || !task.instruction?.trim() || !task.offsets) throw new Error('Invalid case');
    for (const [key, value] of Object.entries(task.offsets)) {
      if (['objectPositionM', 'destinationPositionM'].includes(key)) {
        if (!Array.isArray(value) || value.length !== 3
          || !value.every(x => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= 0.03)
          || value[2] !== 0) throw new Error('Unsafe or unsupported case position offset');
      } else if (['objectYawDegrees', 'robotYawDegrees'].includes(key)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > 5) throw new Error('Invalid yaw offset');
      } else throw new Error('Unsupported scenario override');
    }
  }
  return { suite, sha256: createHash('sha256').update(bytes).digest('hex'), bytes };
}

/** Freeze before the first scored admission. Never overwrite an earlier suite. */
export function freezeTaskSuite(outputPath, sourcePath = defaultSuitePath) {
  const frozen = readTaskSuite(sourcePath);
  writeFileSync(outputPath, frozen.bytes, { flag: 'wx', mode: 0o600 });
  return { suiteId: frozen.suite.suiteId, sha256: frozen.sha256 };
}

/** Every planned case stays in the denominator, including unexecuted cases. */
export function summarizeTaskSuite(suite, records) {
  const known = new Set(suite.tasks.map(x => x.taskId));
  if (records.some(x => !known.has(x.taskId)) || new Set(records.map(x => x.taskId)).size !== records.length) {
    throw new Error('Duplicate or foreign scored task record');
  }
  const tasks = suite.tasks.map(task => {
    const record = records.find(x => x.taskId === task.taskId);
    const flags = ['actualNativeDshUserMessage', 'actualMissionAndManipulationLlmRequests',
      'actualCoreAdmission', 'actualVlaQueries', 'graspVerified', 'transportVerified',
      'placementVerified', 'releaseVerified', 'stopped', 'resourcesReleased', 'sameEpisodeAndInvocationIdentities'];
    const physicalPassed = record?.status === 'completed' && flags.every(x => record.evidence?.[x] === true);
    const videoComplete = ['dsh', 'first-person', 'third-person'].every(x => record?.videoViews?.includes(x));
    return { taskId: task.taskId, scenario: task.scenario, physicalPassed, videoComplete,
      status: record?.status ?? 'not-run', failure: record?.failure ?? null };
  });
  const successes = tasks.filter(x => x.physicalPassed).length;
  return { schema: 'clawspine.arena-task-suite-result.v1', suiteId: suite.suiteId,
    plannedTrials: suite.plannedTrials, successes, successRate: successes / suite.plannedTrials,
    requiredSuccesses: suite.requiredSuccesses,
    accepted: records.length === 10 && successes >= suite.requiredSuccesses && tasks.every(x => x.videoComplete), tasks };
}
