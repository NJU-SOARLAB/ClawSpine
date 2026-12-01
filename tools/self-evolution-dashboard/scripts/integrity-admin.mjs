import {syncCodexRoute} from '../src/codex-integrity-route.mjs';
/** Server-local management: deliberately not exposed on the unauthenticated dashboard. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {IntegrityGuard} from '../src/integrity.mjs';
import {IntegrityScheduler} from '../src/integrity-scheduler.mjs';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const db=new DatabaseSync(path.join(root,'state/index.sqlite'));db.exec('PRAGMA busy_timeout=10000');
const guard=new IntegrityGuard(db,JSON.parse(fs.readFileSync(path.join(root,'integrity.config.json'),'utf8')));
syncCodexRoute(guard,path.dirname(root));
const [command,id,...args]=process.argv.slice(2);
try{
  let result;
  if(command==='verify')result=await new IntegrityScheduler(guard).verify(id,{reason:'manual',algorithm:args[0]||'quick'});
  else if(command==='release')result=guard.release(id,args[0],args.slice(1).join(' '))??{released:true};
  else if(command==='gate'){
    result=guard.gate(id,args.filter(x=>x!=='--commit'),args.includes('--commit'));
    if(!['COMMIT','ELIGIBLE'].includes(result.state))process.exitCode=2;
  }else if(command==='status')result=guard.snapshot();
  else throw new Error('Usage: integrity-admin.mjs status | verify EPOCH [quick|full] | release EPOCH REVIEWER REASON | gate CANDIDATE RUN... [--commit]');
  console.log(JSON.stringify(result,null,2));
}catch(e){console.error(e.message);process.exitCode=1;}finally{db.close();}
