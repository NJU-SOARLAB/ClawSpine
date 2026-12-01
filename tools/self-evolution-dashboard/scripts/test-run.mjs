import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {requireRunRoot} from '../src/run-root.mjs';

// Deliberately separate archive-dependent assertions from portable fixture tests.
// These tests read RUN_ROOT only; their generated build/fixture files are local.
const root=requireRunRoot();
const packageRoot=fileURLToPath(new URL('../',import.meta.url));
const tests=fs.readdirSync(path.join(packageRoot,'test/run')).filter(name=>name.endsWith('.test.mjs')).sort().map(name=>path.join(packageRoot,'test/run',name));
const result=spawnSync(process.execPath,['--test',...tests],{cwd:packageRoot,env:{...process.env,RUN_ROOT:root},stdio:'inherit'});
if(result.error)throw result.error;
process.exitCode=result.status??1;
