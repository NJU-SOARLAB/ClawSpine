#!/usr/bin/env node
/** Read-only OUTER post-trial audit. This is not a robot skill or success detector. */
import { createReadStream } from 'node:fs';
import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';

async function* rows(path) {
  const stream = createReadStream(path);
  try { for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) if (line.trim()) yield JSON.parse(line); }
  finally { stream.destroy(); }
}
async function sha(path) { const hash = createHash('sha256'); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest('hex'); }
function forces(row) {
  const contact = row.contacts?.object_touch;
  if (!contact?.available) return null;
  const force = side => Math.max(0, ...contact.forceMatrixWorldN[0].filter((_, index) => contact.filterPrimPaths[index].includes(`/${side}_`)).map(value => Math.hypot(...value)));
  return { leftN: force('left'), rightN: force('right') };
}
function sample(row, initialBottom) {
  const box = row.objects.brown_box;
  return { sequence: row.sequence, simTimeS: row.simTimeS, capturedAtMs: row.capturedAtMs,
    controlSource: row.controlSource, executionId: row.execution?.executionId, status: row.execution?.status,
    reason: row.execution?.reason, boxPosition: box.pose.position, boxVelocity: box.linearVelocity,
    boxBottomClearanceM: box.bounds.min[2] - initialBottom, forces: forces(row) };
}

const [runArgument, outputArgument] = process.argv.slice(2);
if (!runArgument || !outputArgument) throw new Error('Usage: node scripts/rsi/audit-hold-transition.mjs RUN_DIRECTORY EXISTING_DELIVERY_PART');
const run = resolve(runArgument), output = resolve(outputArgument);
const before = JSON.parse(await readFile(join(run, 'experiment/before-task-audit.json')));
const result = JSON.parse(await readFile(join(run, 'experiment/result.json')));
const input = join(run, 'physical/audit.jsonl');
const initialBottom = before.objects.brown_box.bounds.min[2];
let peak;
for await (const row of rows(input)) {
  if (row.sequence <= before.sequence) continue;
  const candidate = sample(row, initialBottom);
  if (!peak || candidate.boxBottomClearanceM > peak.boxBottomClearanceM) peak = candidate;
}
if (!peak) throw new Error('No post-task physics measurements');
const transition = [], seen = new Set();
for await (const row of rows(input)) {
  if (seen.has(row.sequence) || row.simTimeS < peak.simTimeS - .30 || row.simTimeS > peak.simTimeS + .35) continue;
  seen.add(row.sequence);
  transition.push(sample(row, initialBottom));
}
let nearest;
for await (const frame of rows(join(run, 'physical/media/frames.jsonl'))) {
  if (frame.executionId !== peak.executionId) continue;
  if (!nearest || Math.abs(frame.simTimeS - peak.simTimeS) < Math.abs(nearest.simTimeS - peak.simTimeS)) nearest = frame;
}
const media = [];
if (nearest) for (const kind of ['rgb', 'third_person']) {
  const source = join(run, 'physical/media', nearest.files[kind].file);
  const target = join(output, `near-lift-${kind}.png`);
  await copyFile(source, target);
  media.push({ kind, source, path: target, sha256: await sha(target), originalFrame: nearest });
}
const audit = { schema: 'clawspine.post-trial-hold-audit.v1', scope: 'read-only audit; no counterfactual robot replay',
  source: input, sourceSha256: await sha(input), originalShelfSupportBottomZ: initialBottom, peak, transition, media,
  approximateVideoTimeS: (peak.capturedAtMs - result.recording.firstEncoderProgressAtMs) / 1000,
  interpretation: 'Bilateral contact and positive box-bottom clearance precede normal segment completion. Switching to measured-hold is followed by force collapse and a fall. Code-level loss of position-control preload is strongly supported, not a controlled counterfactual experiment. This is not successful transfer.' };
await writeFile(join(output, 'hold-transition.json'), JSON.stringify(audit, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ output: join(output, 'hold-transition.json'), peak, approximateVideoTimeS: audit.approximateVideoTimeS, media: media.map(value => ({ kind: value.kind, path: value.path, simTimeS: value.originalFrame.simTimeS })) }, null, 2));
