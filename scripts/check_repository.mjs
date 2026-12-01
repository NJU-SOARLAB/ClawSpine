#!/usr/bin/env node
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Curated navigation/reference pages are portable. Dated reports may retain
// absolute experiment-host evidence references; those are not release assets.
const maintained = [
  'README.md', 'CONTRIBUTING.md', 'AGENTS.md', 'CLAUDE.md', 'docs/README.md',
  'docs/guides/getting-started.md', 'docs/reference/packages.md',
  'docs/guides/cameras.md', 'docs/guides/playground.md', 'docs/benchmarks/parallel-rsi.md',
  'docs/benchmarks/parallel-rsi-20260915-report.md', 'docs/benchmarks/README.md',
  'docs/migration/ARCHITECTURE.md', 'docs/archive/README.md', 'docs/assets/README.md',
  'skills/parallel-evolution/SKILL.md',
  'skills/parallel-evolution/references/nas-workflow.md',
  'skills/parallel-evolution/references/session-lessons.md',
];
let links = 0;
for (const file of maintained) {
  const source = readFileSync(resolve(root, file), 'utf8');
  for (const match of source.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1].replace(/^<|>$/g, '').split(/\s+["']/)[0];
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue;
    assert.ok(!target.startsWith('/'), `${file}: use portable relative documentation links`);
    const path = decodeURIComponent(target.split('#')[0]);
    assert.ok(existsSync(resolve(root, dirname(file), path)), `${file}: missing link target ${path}`);
    links++;
  }
}

for (const file of [
  'openclaw-plugin/package.json', 'clawspine/main.py', 'dashboard/index.html',
  'scripts/e2e_launch.sh', 'scripts/launch_openclaw.sh', 'scripts/launch_zeroclaw.sh',
  'scripts/sync_hr_agents.py', 'setup.py', 'package.xml',
  'playground/tools/iplanner_ros2', 'playground/g1_humanoid/reflexes/iplanner.py',
]) {
  assert.ok(!existsSync(resolve(root, file)), `retired runtime must not ship on main: ${file}`);
}
const lock = readFileSync(resolve(root, 'pnpm-lock.yaml'), 'utf8');
const workspace = readFileSync(resolve(root, 'pnpm-workspace.yaml'), 'utf8');
assert.doesNotMatch(lock, /(?:^|\s)(?:openclaw-plugin|openclaw@|zeroclaw@)/m);
assert.doesNotMatch(workspace, /^\s*-\s*openclaw-plugin\s*$/m);
assert.ok(existsSync(resolve(root, 'dashboard/assets/g1.urdf')), 'retain current G1 visualization assets');
assert.ok(existsSync(resolve(root, 'scripts/validation/ros_probe.py')), 'retain current ROS validation helpers');
assert.ok(existsSync(resolve(root, 'playground/package.json')), 'platform sources must ship in the main repository');
assert.ok(!existsSync(resolve(root, '.gitmodules')), 'the main repository must not depend on Git submodules');
console.log(`Repository layout and ${links} local links across ${maintained.length} maintained documentation pages are valid.`);
