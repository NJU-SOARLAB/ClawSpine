#!/usr/bin/env node
/** Isolated read-only downloaded Lightwheel kitchen inspection, never a task runner. */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { image } from './author_scene.mjs';

const here = dirname(fileURLToPath(import.meta.url));
function command(exe, args, timeoutMs=60000) {
  return new Promise((yes, no) => {
    const child=spawn(exe,args,{env:{PATH:process.env.PATH,HOME:homedir(),LANG:'C.UTF-8'},stdio:['ignore','pipe','pipe']});
    let output='';
    for(const stream of [child.stdout,child.stderr])stream.on('data',chunk=>{if(output.length<40_000_000)output+=chunk;});
    const timer=setTimeout(()=>child.kill('SIGKILL'),timeoutMs);
    child.once('error',error=>{clearTimeout(timer);no(error);});
    child.once('exit',code=>{clearTimeout(timer);code===0?yes(output):no(Object.assign(new Error(`${exe}: exit ${code}`),{output}));});
  });
}

async function main() {
  const argv=process.argv.slice(2);
  if(argv.includes('--help')) {
    console.log('ACCEPT_EULA=Y node tools/vla_isaac/inspect_kitchen_asset.mjs [--views /absolute/views.json]\nRead-only pinned Lightwheel layout1/style1 asset; actual RTX renders, no robot/policy/physics task.');return;
  }
  if(argv.length!==0 && !(argv.length===2 && argv[0]==='--views'))throw new Error('Only --views FILE is allowed');
  const views=argv.length ? resolve(argv[1]) : null;
  if(views) {
    const value=JSON.parse(readFileSync(views));
    if(!Array.isArray(value)||value.length<1||value.length>8||value.some(v=>!/^[a-z0-9-]+$/.test(v.id)||['eye','target'].some(k=>!Array.isArray(v[k])||v[k].length!==3||v[k].some(x=>!Number.isFinite(x)||Math.abs(x)>100))))throw new Error('Invalid bounded camera views');
  }
  if(process.env.ACCEPT_EULA!=='Y')throw new Error('Existing Isaac EULA authority must be explicit');
  const docker=args=>command('sudo',['-n','docker',...args]);
  if((await docker(['image','inspect','--format','{{.Id}}',image])).trim()!==image)throw new Error('Pinned image missing');
  if((await docker(['ps','--filter','label=org.clawspine.arena.scope=dsh-live','--format','{{.Names}}'])).trim())throw new Error('Active scored/runtime Arena present; no interference');
  const free=Number((await command('nvidia-smi',['-i','0','--query-gpu=memory.free','--format=csv,noheader,nounits'])).trim());
  if(free<10000||!Number.isFinite(free))throw new Error(`Requires 10000MiB free, found ${free}; foreign work untouched`);
  process.umask(0o077);
  const parent=join(homedir(),'.local/state/clawspine/kitchen-inspection');mkdirSync(parent,{recursive:true,mode:0o700});
  if(realpathSync(parent)!==parent)throw new Error('State root must not be symlinked');
  const root=mkdtempSync(join(parent,`${new Date().toISOString().slice(0,10)}-`)),output=join(root,'output'),snapshot=join(root,'snapshot');
  mkdirSync(output);mkdirSync(snapshot);chmodSync(output,0o777);chmodSync(snapshot,0o755);
  const script=join(snapshot,'inspect_kitchen_asset.py');copyFileSync(join(here,'docker/inspect_kitchen_asset.py'),script);chmodSync(script,0o444);
  if(views){copyFileSync(views,join(snapshot,'views.json'));chmodSync(join(snapshot,'views.json'),0o444);}
  const source=realpathSync(join(homedir(),'.cache/clawspine/scene-assets/lightwheel/robocasa-kitchen-layout1-style1/robocasakitchen-1-1'));
  const runId=`cs-kitchen-inspect-${randomUUID()}`;
  const result={schema:'clawspine.kitchen-inspection-launch.v1',runId,image,root,source,startedAt:new Date().toISOString(),
    codeSha256:createHash('sha256').update(readFileSync(script)).digest('hex'),scope:'isolated-authoring-read-only',
    formalBenchmark:false,modelOrDshStarted:false,status:'running',cleanupVerified:false};
  console.log(JSON.stringify({root,runId}));
  const mount=(src,dst,rw=false)=>{if(/[,\r\n]/.test(src))throw new Error('Unsupported mount path');return ['--mount',`type=bind,src=${src},dst=${dst}${rw?'':',readonly'}`];};
  let created=false,cancelled=false;
  const stop=()=>{cancelled=true;};process.on('SIGINT',stop);process.on('SIGTERM',stop);
  try {
    const caches=[['ov','/root/.cache/ov'],['kit','/isaac-sim/kit/cache']].flatMap(([name,dst])=>{
      const src=join(homedir(),'.local/state/clawspine/arena-runtime-cache',name);return existsSync(src)?mount(realpathSync(src),dst,true):[];
    });
    await docker(['run','--detach','--name',runId,'--pull','never','--network','host','--device','nvidia.com/gpu=0',
      '--shm-size','4g','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--security-opt','no-new-privileges',
      '--label',`org.clawspine.kitchen-inspection.run=${runId}`,'--env','ACCEPT_EULA=Y','--env','PRIVACY_CONSENT=N',
      '--env','OMNI_KIT_ALLOW_ROOT=1','--env','PYTHONUNBUFFERED=1','--env','CLAWSPINE_SCENE_AUTHORING_ISOLATED=1',
      ...mount(snapshot,'/inspection'),...mount(source,'/scene'),...mount(output,'/output',true),...caches,
      image,'/inspection/inspect_kitchen_asset.py','--output-dir','/output',...(views?['--views','/inspection/views.json']:[])]);
    created=true;
    const deadline=Date.now()+600000;
    while((await docker(['inspect','--format','{{.State.Running}}',runId])).trim()==='true'){
      if(cancelled||Date.now()>deadline)throw new Error(cancelled?'Cancelled':'Exceeded 10-minute authoring budget');
      await new Promise(resolvePromise=>setTimeout(resolvePromise,1000));
    }
    const report=JSON.parse(readFileSync(join(output,'inspection-result.json')));
    if(report.status!=='completed'||report.formalBenchmark!==false)throw new Error(report.error??'Inspection incomplete');
    result.status='completed';result.summary=report.inventory.summary;
  }catch(error){result.status='failed';result.error=error.message;throw error;}
  finally {
    if(created && (await docker(['inspect','--format','{{index .Config.Labels "org.clawspine.kitchen-inspection.run"}}',runId])).trim()===runId){
      await docker(['stop','--timeout','20',runId]);
      writeFileSync(join(root,'simulator.log'),await docker(['logs',runId]),{flag:'wx',mode:0o600});
      await docker(['rm',runId]);result.cleanupVerified=true;
    }
    result.finishedAt=new Date().toISOString();chmodSync(output,0o700);
    writeFileSync(join(root,'launch-result.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
    process.off('SIGINT',stop);process.off('SIGTERM',stop);console.log(JSON.stringify(result));
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
