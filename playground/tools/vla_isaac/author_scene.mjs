#!/usr/bin/env node
/** External GPT/Codex authoring only; never contacts the evaluated DSH/robot backend. */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const image = 'sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33';
const here = dirname(fileURLToPath(import.meta.url));
const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node tools/vla_isaac/author_scene.mjs --request FILE

Creates a new owner-private ~/.local/state/clawspine/scene-authoring/ directory.
Pinned CPU PhysX + GPU-render Galileo, isolated development-only pose changes,
true before/after views, actual USD inventory, bounded geometry/standing proxies.
No model, DSH, active runtime, benchmark scorer, API credentials or Docker socket
are mounted. No listening ports are opened. The fixed authoring program uses host
networking for public asset downloads (the existing Docker bridge has no egress);
this is process/scene isolation, not a network sandbox. No network settings change.
Existing evidence cannot be an output target. Foreign GPU workloads are untouched.
Task/policy feasibility is explicitly unverified. Maximum wall time: 15 minutes.

Start from tools/vla_isaac/authoring_examples/galileo-inspect.json; then inspect its
real scene-inventory.json, support-candidates.json, spatial-proxies.json and PNGs.
Strict schema/limits: tools/vla_isaac/docker/scene_authoring_contract.py.
Fields: robotStart {xy,yawDegrees}; placements [{assetId,position,yawDegrees}];
addObjects [{assetId:author_...,registryName,position,yawDegrees}];
views [{id,eye,target}]; spatialQueries [{id,from,to}]; seed; probeSteps (1..100).
World positions in metres. Yaw is absolute degrees; robot root Z/roll/pitch are
preserved. Only allowlisted existing/registry rigid objects, no raw prim edits.
`;

export function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== '--request' || !argv[1] || argv[1].startsWith('--')) {
    throw new Error('Only --request FILE is supported. Output paths/runtime/commands cannot be supplied.');
  }
  return {request: resolve(argv[1])};
}

function command(executable, args, timeoutMs=60000) {
  return new Promise((resolvePromise, reject) => {
    // Docker does not inherit user model keys. No credentials enter child tools.
    const child = spawn(executable, args, {stdio:['ignore','pipe','pipe'],
      env:{PATH:process.env.PATH, HOME:homedir(), LANG:'C.UTF-8'}});
    let output='', timer;
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
      if (output.length < 20_000_000) output += chunk.toString();
    });
    child.once('error', error => {clearTimeout(timer);reject(error);});
    child.once('exit', (code,signal) => {
      clearTimeout(timer);
      if(code===0)resolvePromise(output);
      else reject(Object.assign(new Error(`${executable} failed (${signal ?? code})`), {output}));
    });
    timer=setTimeout(()=>{child.kill('SIGTERM');setTimeout(()=>child.kill('SIGKILL'),3000).unref();},timeoutMs);
  });
}

export async function main(argv=process.argv.slice(2)) {
  if(argv.includes('--help')){console.log(usage);return;}
  process.umask(0o077);
  const cfg=parseArguments(argv);
  if(process.env.ACCEPT_EULA!=='Y')throw new Error('Explicit ACCEPT_EULA=Y is required.');
  if(!lstatSync(cfg.request).isFile() || lstatSync(cfg.request).size>65536)throw new Error('Request must be a regular JSON file <=64KiB.');
  const raw=readFileSync(cfg.request);
  const request=JSON.parse(raw.toString('utf8'));
  if(request.schema!=='clawspine.scene-authoring-request.v1')throw new Error('Wrong authoring request schema.');
  const sudo=process.env.CLAWSPINE_DOCKER_SUDO==='1';
  const docker=(args, timeout)=>command(sudo?'sudo':'docker',[...(sudo?['-n','docker']:[]),...args],timeout);
  const actual=(await docker(['image','inspect','--format','{{.Id}}',image])).trim();
  if(actual!==image)throw new Error('Pinned local Arena image missing/mismatched; no automatic pull.');
  const active=(await docker(['ps','--filter','label=org.clawspine.arena.scope=dsh-live','--format','{{.Names}}'])).trim();
  if(active)throw new Error('A live scored/runtime Arena container exists; authoring will not interfere. Stop that owned workflow normally first.');
  const free=Number((await command('nvidia-smi',['-i','0','--query-gpu=memory.free','--format=csv,noheader,nounits'])).trim());
  if(!Number.isFinite(free)||free<10000)throw new Error(`Requires 10,000MiB free for GPU rendering; found ${free}. Foreign services untouched.`);
  const parent=join(homedir(),'.local/state/clawspine/scene-authoring');
  mkdirSync(parent,{recursive:true,mode:0o700});
  if(lstatSync(parent).isSymbolicLink() || realpathSync(parent)!==parent)throw new Error('Authoring state root cannot be a symlink.');
  const directory=mkdtempSync(join(parent,`${new Date().toISOString().slice(0,10)}-`));
  const snapshot=join(directory,'snapshot'), output=join(directory,'output');
  mkdirSync(snapshot,{mode:0o700});mkdirSync(output,{mode:0o700});
  // The outer run directory remains owner-only. Inside the scoped mounts,
  // root with ALL capabilities dropped needs ordinary read/write permission.
  chmodSync(snapshot,0o755);chmodSync(output,0o777);
  writeFileSync(join(directory,'request.json'),raw,{flag:'wx',mode:0o444});
  chmodSync(join(directory,'request.json'),0o444);
  const hashes={};
  for(const name of ['scene_authoring.py','scene_authoring_contract.py','probe_arena_scene.py']) {
    const source=join(here,'docker',name), target=join(snapshot,name);
    copyFileSync(source,target);chmodSync(target,0o444);
    hashes[name]=createHash('sha256').update(readFileSync(target)).digest('hex');
  }
  const runId=`cs-author-${randomUUID()}`, container=runId;
  const state={schema:'clawspine.scene-authoring-launch.v1',runId,image,directory,
    scope:'isolated-development-only',requestSha256:createHash('sha256').update(raw).digest('hex'),
    codeSha256:hashes,startedAt:new Date().toISOString(),status:'running',cleanupVerified:false,
    modelOrDshStarted:false,formalBenchmark:false};
  console.log(`[Scene authoring] Isolated artifacts: ${directory}`);
  let created=false;
  const mount=(source,target,readonly=true)=>{
    if(/[,\r\n]/.test(source))throw new Error('Unsupported mount path');
    return ['--mount',`type=bind,src=${source},dst=${target}${readonly?',readonly':''}`];
  };
  let cancelled=false;
  const signalHandler=()=>{cancelled=true;};
  process.on('SIGINT',signalHandler);process.on('SIGTERM',signalHandler);
  try {
    const caches=[['ov','/root/.cache/ov'],['kit','/isaac-sim/kit/cache']].flatMap(([name,target])=>{
      const path=join(homedir(),'.local/state/clawspine/arena-runtime-cache',name);
      return existsSync(path)?mount(realpathSync(path),target,false):[];
    });
    await docker(['run','--detach','--name',container,'--pull','never','--network','host',
      // Pinned Isaac extensions include owner-restricted entries: the stock
      // Docker DAC_OVERRIDE capability is required to import SimulationApp.
      // All other capabilities remain dropped; host mounts stay scoped.
      '--device','nvidia.com/gpu=0','--shm-size','4g','--cap-drop','ALL','--cap-add','DAC_OVERRIDE',
      '--security-opt','no-new-privileges',
      '--label',`org.clawspine.scene-authoring.run=${runId}`,
      '--label','org.clawspine.scene-authoring.scope=isolated-development',
      '--env','ACCEPT_EULA=Y','--env','PRIVACY_CONSENT=N','--env','OMNI_KIT_ALLOW_ROOT=1',
      '--env','PYTHONUNBUFFERED=1','--env','WANDB_MODE=disabled',
      '--env','CLAWSPINE_SCENE_AUTHORING_ISOLATED=1',
      ...mount(snapshot,'/authoring'),...mount(join(directory,'request.json'),'/request.json'),
      ...mount(output,'/output',false),...caches,image,
      '/authoring/scene_authoring.py','--request','/request.json','--output-dir','/output']);
    created=true;
    const deadline=Date.now()+900000;
    while(true){
      if(cancelled)throw new Error('Authoring cancelled.');
      const running=(await docker(['inspect','--format','{{.State.Running}}',container])).trim()==='true';
      if(!running)break;
      if(Date.now()>deadline)throw new Error('Isolated authoring exceeded its 15-minute wall budget.');
      await new Promise(resolvePromise=>setTimeout(resolvePromise,1000));
    }
    const result=JSON.parse(readFileSync(join(output,'scene-authoring-result.json')));
    if(result.schema!=='clawspine.scene-authoring-result.v1'||result.status!=='completed'
      ||result.harnessAccepted!==false||result.vlaPolicyCalled!==false
      ||result.requestSha256!==state.requestSha256)throw new Error('Scene authoring did not produce a valid complete artifact; see simulator.log.');
    state.status='completed';
    state.result='output/scene-authoring-result.json';
    state.fixtureStanding=result.feasibility.fixtureStanding;
  }catch(error){state.status='failed';state.error=error.message;throw error;}
  finally {
    if(created){
      const owner=(await docker(['inspect','--format','{{index .Config.Labels "org.clawspine.scene-authoring.run"}}',container])).trim();
      if(owner===runId){
        try{writeFileSync(join(directory,'simulator.log'),await docker(['logs',container]),{flag:'wx',mode:0o600});}catch{}
        await docker(['stop','--timeout','20',container],30000);
        await docker(['rm',container]);state.cleanupVerified=true;
      }
    }
    state.finishedAt=new Date().toISOString();
    chmodSync(output,0o700);
    writeFileSync(join(directory,'launch-result.json'),JSON.stringify(state,null,2)+'\n',{flag:'wx',mode:0o600});
    process.off('SIGINT',signalHandler);process.off('SIGTERM',signalHandler);
    console.log(`[Scene authoring] ${state.status}; cleanup=${state.cleanupVerified}; no task/policy acceptance claimed.`);
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  main().catch(error=>{console.error(`[Scene authoring] ${error.message}`);process.exitCode=1;});
}
