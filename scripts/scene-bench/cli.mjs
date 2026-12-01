#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { SCENE_SCHEMA, SUITE_SCHEMA } from './schema.mjs';
import { freezeDesign, loadAndAudit, verifyFreeze } from './io.mjs';

const usage = `Scene task design tools (outer designer only)
  audit --scene scene.json --suite tasks.json [--require-ready] [--output NEW_REPORT.json]
  freeze --scene scene.json --suite tasks.json --output NEW_DIRECTORY
  verify --output FROZEN_DIRECTORY
  schema --kind scene|suite [--output NEW_SCHEMA.json]
Audit does not run robot tasks or prove physical executability.
`;
async function main(argv) {
  if (!argv.length || argv.includes('--help')) { process.stdout.write(usage); return; }
  const command = argv.shift(), options = {};
  if (!['audit', 'freeze', 'verify', 'schema'].includes(command)) throw new Error(`Unknown command ${command}`);
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index];
    if (!['--scene', '--suite', '--output', '--kind', '--require-ready'].includes(key) || Object.hasOwn(options, key)) throw new Error(`Unknown/duplicate option ${key}`);
    if (key === '--require-ready') options[key] = true;
    else { const value = argv[++index]; if (!value || value.startsWith('--')) throw new Error(`Missing value for ${key}`); options[key] = value; }
  }
  const requireOption = key => { if (!options[key]) throw new Error(`Missing ${key}`); return options[key]; };
  let result;
  if (command === 'audit') {
    result = (await loadAndAudit(requireOption('--scene'), requireOption('--suite'))).audit;
    if (!result.valid || (options['--require-ready'] && !result.readyForEvaluation)) process.exitCode = 2;
  } else if (command === 'freeze') result = await freezeDesign({ scenePath: requireOption('--scene'), suitePath: requireOption('--suite'), outputPath: requireOption('--output') });
  else if (command === 'verify') result = await verifyFreeze(requireOption('--output'));
  else {
    const kind = requireOption('--kind');
    if (!['scene', 'suite'].includes(kind)) throw new Error('--kind must be scene or suite');
    result = kind === 'scene' ? SCENE_SCHEMA : SUITE_SCHEMA;
  }
  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (options['--output'] && ['audit', 'schema'].includes(command)) await writeFile(options['--output'], serialized, { flag: 'wx', mode: 0o600 });
  process.stdout.write(serialized);
}
main(process.argv.slice(2)).catch(error => { process.stderr.write(`${error.message}\n`); if (error.audit) process.stderr.write(`${JSON.stringify(error.audit, null, 2)}\n`); process.exitCode = 2; });
