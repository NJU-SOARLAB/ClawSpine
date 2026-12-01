/** Daily acceptance covers the active dashboard. Historical regressions are opt-in. */
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('..',import.meta.url)));
const core=[
  'self-evolution-v2','controller-actions','controller-wait','model-billing',
  'v2-legacy-costs','v2-codex-usage-correction','v2-resource-facts',
  'algorithm-coverage','pipeline-flow','workflow-research','overview-compact','infra-contracts',
  'v2-media-facts','message-content','tree-search',
];
const args=process.argv.slice(2);
const files=args.includes('--full')?fs.readdirSync('test').filter(f=>f.endsWith('.test.mjs')).map(f=>'test/'+f)
  :args.length?args.map(f=>f.startsWith('test/')?f:`test/${f.replace(/\.test\.mjs$/,'')}.test.mjs`)
  :core.map(f=>`test/${f}.test.mjs`);
for(const file of files)if(!fs.existsSync(file))throw Error('Unknown test file: '+file);
const result=spawnSync(process.execPath,['--test',...files],{stdio:'inherit'});
process.exit(result.status??1);
