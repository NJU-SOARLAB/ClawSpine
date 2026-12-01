#!/usr/bin/env node
/** OUTER read-only audit and delivery assembly; never imported by the tested model. */
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, writeFile, copyFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { join, basename, resolve } from 'node:path';
import { homedir } from 'node:os';
import { Context, JsonlSessionPersistence } from '../../packages/dsh-runtime/dist/compat/agent-loop.js';

async function sha(path) { const hash = createHash('sha256'); for await (const bytes of createReadStream(path)) hash.update(bytes); return hash.digest('hex'); }
async function* rows(path) { const input = createReadStream(path); try { for await (const line of createInterface({ input, crlfDelay: Infinity })) if (line.trim()) yield JSON.parse(line); } finally { input.destroy(); } }
const json = value => JSON.stringify(value, null, 2) + '\n';
const identityKey = value => JSON.stringify(['robotId', 'ownerId', 'runId', 'sourceSessionId', 'episodeId', 'physicalInvocationId'].map(key => value?.[key]));

async function journals(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...await journals(path));
    else if (entry.name === 'session.v3.jsonl.zstd') result.push(path);
  }
  return result;
}

async function summarize(runDir, output, label) {
  const state = JSON.parse(await readFile(join(runDir, 'run.json')));
  const experiment = JSON.parse(await readFile(join(runDir, 'experiment/result.json')));
  const before = JSON.parse(await readFile(join(runDir, 'experiment/before-task-audit.json')));
  const final = JSON.parse(await readFile(join(runDir, 'experiment/after-stop-audit.json')));
  const directory = join(output, label); await mkdir(directory, { mode: 0o700 });
  const admissions = [], stops = new Map(), releases = new Set(), modules = [], controls = {};
  for await (const row of rows(join(runDir, 'physical/events.jsonl'))) {
    if (row.event === 'execution-admitted') admissions.push(row.execution);
    if (row.event === 'controller-measured-quiescent') stops.set(identityKey(row.execution.identity), row.execution);
    if (row.event === 'core-release-acknowledged') releases.add(identityKey(row.identity));
    if (row.event === 'low-reflex-registered') modules.push(row.module);
    if (row.event === 'robot-control') controls[row.controlSource ?? row.source ?? 'unspecified'] = (controls[row.controlSource ?? row.source ?? 'unspecified'] ?? 0) + 1;
  }
  const totals = {};
  for (const field of ['wholeBodyControlSteps', 'navigationControlSteps', 'holdControlSteps', 'nativeControlSteps', 'lowReflexTicks', 'policyQueriesCompleted']) totals[field] = [...stops.values()].reduce((sum, row) => sum + (row[field] ?? 0), 0);
  const touches = { left: 0, right: 0, simultaneous: 0, bin: 0, maximumLeftN: 0, maximumRightN: 0, maximumBinN: 0 };
  let lastSeq = before.sequence, maxBoxZ = before.objects.brown_box.pose.position.z, maximumBoxBottomClearance = 0;
  for await (const row of rows(join(runDir, 'physical/audit.jsonl'))) {
    if (row.sequence <= lastSeq || row.sequence > final.sequence) continue;
    lastSeq = row.sequence;
    const box = row.objects?.brown_box;
    if (box) { maxBoxZ = Math.max(maxBoxZ, box.pose.position.z); maximumBoxBottomClearance = Math.max(maximumBoxBottomClearance, box.bounds.min[2] - before.objects.brown_box.bounds.min[2]); }
    const contact = row.contacts?.object_touch;
    if (!contact?.available) continue;
    const norms = contact.forceMatrixWorldN[0].map(vector => Math.hypot(...vector));
    const left = Math.max(0, ...norms.filter((_, i) => contact.filterPrimPaths[i].includes('/left_')));
    const right = Math.max(0, ...norms.filter((_, i) => contact.filterPrimPaths[i].includes('/right_')));
    const bin = Math.max(0, ...norms.filter((_, i) => contact.filterPrimPaths[i].includes('/blue_sorting_bin/')));
    if (left > .05) touches.left++; if (right > .05) touches.right++;
    if (left > .05 && right > .05) touches.simultaneous++; if (bin > .05) touches.bin++;
    touches.maximumLeftN = Math.max(touches.maximumLeftN, left); touches.maximumRightN = Math.max(touches.maximumRightN, right); touches.maximumBinN = Math.max(touches.maximumBinN, bin);
  }
  const native = [], context = new Context(); new JsonlSessionPersistence(context, { root: join(state.dshHome, 'sessions') });
  let preflight;
  try { preflight = JSON.parse(await readFile(join(runDir, 'native-preflight.json'))).sessionId; } catch {}
  try {
    for (const file of await journals(join(state.dshHome, 'sessions'))) {
      const sessionId = basename(resolve(file, '..')); if (sessionId === preflight) continue;
      const handle = await context.sessionPersistence.open(sessionId, 'read');
      try {
        const { events } = await handle.read();
        const modelSources = [...new Set(events.filter(e => e.type === 'assistant/message').map(e => e.data?.message?.source)
          .filter(source => source?.kind === 'model').map(source => `${source.provider}/${source.model}`))];
        const names = {};
        for (const e of events.filter(e => e.type === 'tool/call')) names[e.data.name] = (names[e.data.name] ?? 0) + 1;
        native.push({ sessionId, sourceFile: file, sourceSha256: await sha(file), modelSources,
          responses: events.filter(e => e.type === 'assistant/message').length,
          failedAttempts: events.filter(e => e.type === 'assistant/attempt').length,
          rootTools: names, nestedToolDispatches: events.filter(e => e.type === 'tool/ptc-dispatch').length });
      } finally { await handle.close(); }
    }
  } finally { await context.fiber.dispose(); }
  const videoSource = join(runDir, 'experiment/browser/recording/dsh-live.mp4');
  const video = join(directory, 'dsh-live.mp4'); await copyFile(videoSource, video);
  const actorArtifacts = [];
  await mkdir(join(directory, 'model-code'), { mode: 0o700 });
  for (const name of await readdir(state.workspace)) {
    if (!(/\.(py|mjs)$/.test(name) || /report\.md$/.test(name))) continue;
    const source = join(state.workspace, name), target = join(directory, 'model-code', name);
    await copyFile(source, target); actorArtifacts.push({ name, source, path: target, sha256: await sha(target) });
  }
  for (const name of ['after-task.png', 'before-task.png']) await copyFile(join(runDir, 'experiment/browser', name), join(directory, name));
  const box = final.objects.brown_box, bin = final.objects.blue_sorting_bin;
  const outsideBinXY = box.pose.position.x < bin.bounds.min[0] || box.pose.position.x > bin.bounds.max[0]
    || box.pose.position.y < bin.bounds.min[1] || box.pose.position.y > bin.bounds.max[1];
  const report = { label, runDir, expectedModel: experiment.expectedModel, taskText: experiment.missionText,
    startedAt: experiment.startedAt, endedAt: experiment.endedAt, elapsedSeconds: experiment.elapsedSeconds,
    maximumWallSeconds: experiment.maximumWallSeconds, endReason: experiment.endReason,
    physicsSubstepsAfterTaskStart: final.sequence - before.sequence, simulatedSeconds: final.simTimeS - before.simTimeS,
    admissions: admissions.length, measuredStops: stops.size, acknowledgedReleases: releases.size, totals, controls, registeredModules: modules,
    allAdmittedExecutionsStoppedAndReleased: admissions.every(row => stops.has(identityKey(row.identity)) && releases.has(identityKey(row.identity))),
    touches, touchThresholdN: .05, touchCounterUnit: 'unique physics samples; not grasp-success labels',
    maxBoxCenterZ: maxBoxZ, maximumBoxBottomClearance, finalBox: box.pose, finalBin: bin.pose,
    necessaryContainmentFailed: outsideBinXY, taskCompleted: outsideBinXY ? false : null,
    taskJudgmentBasis: outsideBinXY ? 'Final measured box center lies outside the entire bin XY bounds, so placement in the bin is not satisfied.' : 'Further grasp/support/release review required; location alone cannot prove success.',
    native, actorArtifacts, cleanup: state.cleanup,
    video: { path: video, original: videoSource, sha256: await sha(video), ...experiment.recording.measuredVideo },
    originalResult: join(runDir, 'experiment/result.json') };
  await writeFile(join(directory, 'evidence.json'), json(report), { mode: 0o600 });
  return report;
}

const base = join(homedir(), '.local/state/clawspine/rsi-deliveries'); await mkdir(base, { recursive: true, mode: 0o700 });
const output = await mkdtemp(join(base, 'stage1-20260913.'));
const runs = process.argv.slice(2).map(value => resolve(value)); if (runs.length !== 2) throw new Error('Provide the initial and remaining-budget run directories');
const parts = [];
for (let i = 0; i < runs.length; i++) parts.push(await summarize(runs[i], output, `part-${i + 1}`));
const summary = { schema: 'clawspine.thin-rsi-stage1-delivery.v1', output, parts,
  totalModelWindowSeconds: parts.reduce((sum, part) => sum + part.elapsedSeconds, 0),
  outcome: 'grasp-transfer-task-not-completed', separateInfrastructureRepairGap: true,
  fullRsiClaimed: false, vlaTrainingPerformed: false, codexResetCreditsConsumed: 0 };
await writeFile(join(output, 'summary.json'), json(summary), { mode: 0o600 });
console.log(JSON.stringify({ output, totalModelWindowSeconds: summary.totalModelWindowSeconds,
  parts: parts.map(part => ({ part: part.label, admissions: part.admissions, totals: part.totals, physics: part.physicsSubstepsAfterTaskStart,
    touches: part.touches, native: part.native.map(s => ({ id: s.sessionId, responses: s.responses, failed: s.failedAttempts, nested: s.nestedToolDispatches, models: s.modelSources })),
    video: part.video.path, taskCompleted: part.taskCompleted, cleanup: part.cleanup })) }));
