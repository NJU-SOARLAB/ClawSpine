#!/usr/bin/env node
// OUTER read-only observation verification. Does not call robot tools or edit SUT code.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const runDir = resolve(process.argv[2]), actorWorkspace = resolve(process.argv[3]);
const output = join(runDir, 'kinematics-verification'); await mkdir(output, { mode: 0o700 });
const readyBytes = await readFile(join(runDir, 'physical/ready.json'));
const ready = JSON.parse(readyBytes);
const snapshot = { ...ready.initial, robotModel: ready.description.robotModel, wholeBody: ready.description.wholeBody };
const input = join(output, 'measured-initial-state.json');
await writeFile(input, JSON.stringify(snapshot) + '\n', { mode: 0o600 });
const python = '/home/user/.local/state/clawspine/omnigibson-development/conda-envs/behavior/bin/python';
const { stdout } = await promisify(execFile)(python, ['-B', join(actorWorkspace, 'check_jacobian.py'), input], {
  cwd: actorWorkspace, timeout: 60000, maxBuffer: 2000000,
});
const check = JSON.parse(stdout);
const report = { schema: 'clawspine.jacobian-observation-repair-check.v1',
  sourceReadySha256: createHash('sha256').update(readyBytes).digest('hex'),
  method: 'Live measured COM/origin translation, known-axis analytic unit test, and model-authored independent FK finite differences. No robot actuation.',
  reference: 'https://nvidia-omniverse.github.io/PhysX/physx/5.5.0/docs/Articulations.html#jacobian',
  codeAuthorship: 'FK/audit code was authored by the tested GPT-6 in the previous recorded attempt, reviewed before read-only execution.',
  actualComOffsetsWorldM: snapshot.kinematics.jacobians.centerOfMassOffsetsWorldM, check,
  valid: check.every(row => Object.values(row.hands).every(hand => hand.metadata_link_origin_consistent)) };
await writeFile(join(output, 'result.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ valid: report.valid, hands: check.map(row => row.hands), output }));
if (!report.valid) process.exitCode = 1;
