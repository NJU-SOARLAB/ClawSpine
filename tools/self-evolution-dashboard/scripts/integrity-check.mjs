import fs from 'node:fs';
import path from 'node:path';
import {parseArgs} from 'node:util';
import {runLiveIntegrity} from '../src/live-integrity.mjs';
const {values}=parseArgs({options:{'run-root':{type:'string'},algorithm:{type:'string',default:'quick'},profile:{type:'string'},reason:{type:'string',default:'manual'},'task-id':{type:'string'}}});
if(!values['run-root']||!path.isAbsolute(values['run-root']))throw new Error('Absolute --run-root is required');
const result=await runLiveIntegrity(values['run-root'],{algorithm:values.algorithm,profile:values.profile,reason:values.reason,taskId:process.env.SELF_EVOLUTION_TASK_ID||values['task-id']||null});
const file=process.env.SELF_EVOLUTION_RESULT_FILE;
if(file){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(result)+'\n',{mode:0o600});}
console.log(JSON.stringify(result));
if(result.outcome!=='completed')process.exitCode=1;
