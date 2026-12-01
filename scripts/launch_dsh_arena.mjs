#!/usr/bin/env node
/** Opt-in, owned-process deployment. CPU physics, GPU rendering and GR00T. */
import { spawn } from 'node:child_process';
import { cpSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readCredential } from './ai/credentials.mjs';
import { runDeepSeekOpenAiCanary } from './ai/deepseek_openai_canary.mjs';
import { receiptSessionId } from './ai/read_live_mission_receipt.mjs';
import { connectDshWeb, dshWebUrlFromOutput, redactDshWebTokens } from './dsh/web-auth.mjs';
import { freezeTaskSuite, readTaskSuite } from './arena/task-suite.mjs';
import { cleanChildEnvironment, createBackendToken, images, makeArenaPatch, requireFreePort,
  requirePrivateDirectory, verifyModel, writePrivateJson, recordCodeInputs } from './arena/launch-support.mjs';

const mainRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const playground = resolve(mainRepo, 'playground');
const usage = `Usage: ACCEPT_EULA=Y CLAWSPINE_DOCKER_SUDO=1 node scripts/launch_dsh_arena.mjs [options]
  --run-dir PATH            New owner-only run directory (default: new persistent state directory).
  --scene-readiness PATH    Required accepted Arena readiness JSON; actual scene is revalidated.
  --task-suite PATH         Fixed scenario plan (default: scripts/arena/task-suite.json).
  --prepare-only            Build and compose DSH; do not allocate GPU or start execution.
  --skip-build              Explicitly reuse existing compiled packages.
  --port PORT               Native DSH Web port (default: 37915).
  --policy-port PORT        Private loopback GR00T port (default: 28557).
  --backend-port PORT       Authenticated loopback Arena HTTP port (default: 28559).
  --gpu-wait-seconds N      Wait boundedly at both GPU capacity gates (default: 900; 0 fails immediately).
  --no-open                 Do not open the browser (the default; printed URL is available in private run.json).

DeepSeek credentials are read from DEEPSEEK_API_KEY or the existing owner-only environment file.
No credential goes in YAML, a CLI argument, a container, or public result output.
The measured no-sleep box/bin profile is explicit in this launcher's fixed suite.
This launcher does not mark acceptance: use the ten-case physical/Core/LLM/video evidence.
Ctrl-C cancels the active episode, waits boundedly for physical drain, then cleans only owned processes.
`;

function options(argv) {
  const result = {port:37915,policyPort:28557,backendPort:28559,gpuWaitSeconds:900,prepareOnly:false,skipBuild:false};
  const names = {'--run-dir':'runDir','--scene-readiness':'sceneReadiness','--task-suite':'taskSuite',
    '--port':'port','--policy-port':'policyPort','--backend-port':'backendPort','--gpu-wait-seconds':'gpuWaitSeconds'};
  for (let i=0;i<argv.length;i++) {
    if (argv[i] === '--help') { console.log(usage); process.exit(0); }
    if (argv[i] === '--no-open') continue;
    if (argv[i] === '--prepare-only') { result.prepareOnly=true; continue; }
    if (argv[i] === '--skip-build') { result.skipBuild=true; continue; }
    const key=names[argv[i]], value=argv[++i];
    if (!key || !value || value.startsWith('--')) throw new Error('Invalid option; see --help. Credentials are never CLI arguments.');
    result[key]=key.endsWith('Port')||key==='port'||key==='gpuWaitSeconds' ? Number(value) : resolve(value);
  }
  if(!Number.isInteger(result.gpuWaitSeconds)||result.gpuWaitSeconds<0||result.gpuWaitSeconds>900)throw new Error('GPU wait must be 0..900 seconds');
  return result;
}

const cfg=options(process.argv.slice(2));
let runDir, token, state, dsh, stopping=false, failed=false, stopRequested=false;
const owned=[];
const children=new Set();
const baseEnv=cleanChildEnvironment();
const dockerExecutable=process.env.CLAWSPINE_DOCKER_SUDO==='1' ? 'sudo' : 'docker';
const dockerPrefix=dockerExecutable==='sudo' ? ['-n','docker'] : [];
const log=message=>console.log(`[ClawSpine Arena] ${message}`);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const childRunning=child=>child!==undefined&&child.exitCode===null&&child.signalCode===null;
function saveState(patch) { state={...state,...patch}; writePrivateJson(join(runDir,'run.json'),state); }
function command(executable,args,{timeoutMs=60000,env=baseEnv,logName,detached=false}={}) {
  return new Promise((res,rej)=>{
    const child=spawn(executable,args,{cwd:mainRepo,env,detached,stdio:['ignore','pipe','pipe']});
    children.add(child);
    const output=logName ? createWriteStream(join(runDir,logName),{flags:'a',mode:0o600}) : null;
    let text='', timer;
    const accept=chunk=>{output?.write(chunk); if(text.length<2_000_000)text+=chunk.toString();};
    child.stdout.on('data',accept);child.stderr.on('data',accept);
    const cleanup=()=>{clearTimeout(timer);children.delete(child);output?.end();};
    child.once('error',()=>{cleanup();rej(new Error(`Could not start ${executable}`));});
    child.once('exit',(code,signal)=>{cleanup();if(code===0)res(text);else rej(new Error(`${executable} failed (${signal??code}); see ${logName??'stage log'}`));});
    timer=setTimeout(()=>{child.kill('SIGTERM');setTimeout(()=>child.kill('SIGKILL'),5000).unref();},timeoutMs);
  });
}
const docker=(args,opts={})=>command(dockerExecutable,[...dockerPrefix,...args],opts);
async function backend(path,body,timeoutMs=3000) {
  const response=await fetch(`http://127.0.0.1:${cfg.backendPort}/v1/${path}`,{
    method:body===undefined?'GET':'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(timeoutMs),redirect:'error'});
  if(!response.ok)throw new Error(`Arena ${path} not ready: HTTP ${response.status}`);
  return response.json();
}
async function checkVram(minimum=24000) {
  const deadline=Date.now()+cfg.gpuWaitSeconds*1000;
  let announced=false;
  while(true){
    if(stopRequested)throw new Error('Launch cancelled while waiting for GPU capacity');
    const free=Number((await command('nvidia-smi',['-i','0','--query-gpu=memory.free','--format=csv,noheader,nounits'],{timeoutMs:10000})).trim());
    if(!Number.isFinite(free))throw new Error('Cannot read GPU 0 free memory');
    if(free>=minimum){log(`GPU 0 free: ${free} MiB`);return;}
    if(Date.now()>=deadline)throw new Error(`GPU 0 has ${free} MiB free; requires ${minimum}. Capacity wait expired; foreign services untouched.`);
    if(!announced){log(`Waiting up to ${cfg.gpuWaitSeconds}s for GPU 0: ${free} MiB free, needs ${minimum}; foreign services untouched`);announced=true;}
    await sleep(Math.min(5000,Math.max(1,deadline-Date.now())));
  }
}
async function startContainer(role,image,args) {
  if(stopRequested)throw new Error('Launch cancelled');
  const name=`${state.runId}-${role}`;
  owned.push(name);
  await docker(['run','--detach','--pull','never','--name',name,'--network','host','--device','nvidia.com/gpu=0',
    '--shm-size','8g','--label',`org.clawspine.arena.run=${state.runId}`,'--label','org.clawspine.arena.scope=dsh-live',
    '--env','ACCEPT_EULA=Y','--env','PRIVACY_CONSENT=N','--env','OMNI_KIT_ALLOW_ROOT=1',
    '--env','PYTHONUNBUFFERED=1','--env','WANDB_MODE=disabled',...args.slice(0,args.indexOf('--image-command')),
    image,...args.slice(args.indexOf('--image-command')+1)],{timeoutMs:60000,logName:'docker-start.log'});
  saveState({containers:[...owned]}); return name;
}
async function running(name) { return (await docker(['inspect','--format','{{.State.Running}}',name],{timeoutMs:15000})).trim()==='true'; }
async function until(check,timeoutMs,label) {
  const end=Date.now()+timeoutMs;
  while(Date.now()<end){if(stopRequested)throw new Error('Launch cancelled');if(await check())return;await sleep(1000);}
  throw new Error(`${label} timed out`);
}

async function cleanup() {
  if(stopping)return;stopping=true;
  let physicalDrain=false,clean=true,dshStopped=dsh===undefined,dshForced=false;
  if(token&&state?.backendReady){
    try{
      const snapshot=await backend('observe');
      if(snapshot.episode){
        // Use native parent-turn cancellation. Never steal the Core owner's
        // control sequence or manufacture a backend release acknowledgement.
        if(state.webUrl&&childRunning(dsh)){
          const connection=await connectDshWeb(state.webUrl);
          const response=await connection.fetch('/api/session/cancel',{method:'POST',
            headers:{'content-type':'application/json'},body:JSON.stringify({type:'client-request',
              rpcId:`arena-shutdown-${Date.now()}`,method:'session/cancel',payload:{args:{request:{
                sessionId:receiptSessionId(state.robotId,'mission-operator')}}}})});
          if(!response.ok)throw new Error('Native cancellation unavailable');
        }
        const end=Date.now()+30000;
        while(Date.now()<end){try{const drain=await backend('drain',{identity:snapshot.episode.identity});if(drain.controllerQuiescent){physicalDrain=true;break;}}catch{}await sleep(250);}
      }else physicalDrain=true;
    }catch{}
  }
  if(childRunning(dsh)){
    // dsh is this launcher's direct, detached child; never signal a discovered foreign process.
    try{process.kill(-dsh.pid,'SIGTERM');}catch{}
    for(let i=0;i<300&&childRunning(dsh);i++)await sleep(100);
    if(childRunning(dsh)){dshForced=true;try{process.kill(-dsh.pid,'SIGKILL');}catch{}}
    for(let i=0;i<50&&childRunning(dsh);i++)await sleep(100);
    dshStopped=dsh.exitCode!==null||dsh.signalCode!==null;
  }
  if(dsh&&!childRunning(dsh))dshStopped=true;
  for(const name of [...owned].reverse()){
    try{
      const owner=(await docker(['inspect','--format','{{index .Config.Labels "org.clawspine.arena.run"}}',name],{timeoutMs:15000})).trim();
      if(owner!==state.runId){clean=false;continue;}
      await docker(['logs',name],{timeoutMs:30000,logName:`${name}.log`}).catch(()=>{clean=false;});
      await docker(['stop','--timeout','20',name],{timeoutMs:30000,logName:'cleanup.log'});
      await docker(['rm',name],{timeoutMs:15000,logName:'cleanup.log'});
    }catch{clean=false;}
  }
  if(runDir&&state){
    saveState({stage:'stopped',stoppedAt:new Date().toISOString(),cleanup:{ownedContainersCleaned:clean,physicalDrainObserved:physicalDrain,dshStopped,dshForced},launchFailed:failed});
    writePrivateJson(join(runDir,'launcher-result.json'),{schema:'clawspine.arena-live-launch.v1',runId:state.runId,
      status:failed?'failed':'stopped',harnessAccepted:false,acceptanceSource:'separate-scored-task-evidence',
      cleanup:state.cleanup});
  }
  if(!clean||!dshStopped||dshForced)process.exitCode=1;
}
for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal,()=>{stopRequested=true;});

async function main(){
  process.umask(0o077);
  if(process.env.ACCEPT_EULA!=='Y')throw new Error('Explicit ACCEPT_EULA=Y is required.');
  if(!cfg.sceneReadiness)throw new Error('--scene-readiness is required; pass a verified standalone readiness artifact.');
  const readiness=JSON.parse(readFileSync(cfg.sceneReadiness));
  if(readiness.status!=='passed'||readiness.schema!=='clawspine.arena-scene-readiness.v1')throw new Error('Invalid prior scene-readiness artifact');
  if(cfg.runDir)runDir=requirePrivateDirectory(cfg.runDir);
  else{const parent=requirePrivateDirectory(join(homedir(),'.local/state/clawspine/arena-runs'));runDir=mkdtempSync(join(parent,'run.'));}
  // Never take over an active or previous run. DSH-only bootstrap files may exist.
  writePrivateJson(join(runDir,'.arena-launch-owner.json'),{pid:process.pid,createdAt:new Date().toISOString() },true);
  state={schema:'clawspine.arena-live-run.v1',runId:`cs-arena-${randomBytes(6).toString('hex')}`,runDir,
    startedAt:new Date().toISOString(),stage:'preflight',dshVersion:'0.2.2-rc.5',robotId:'g1-arena',
    model:'deepseek-flash',vla:'GR00T N1.6 G1 Loco',images,supportSleepDisabled:true,physicsDevice:'cpu',
    renderingDevice:'gpu',harnessAccepted:false};saveState({});log(`Artifacts: ${runDir}`);
  for(const directory of ['state','auth','snapshot','physical'])mkdirSync(join(runDir,directory),{mode:0o700,recursive:true});
  const tokenFile=join(runDir,'auth','backend.token');token=createBackendToken(tokenFile);
  const suite=readTaskSuite(cfg.taskSuite);
  saveState({suite:freezeTaskSuite(join(runDir,'task-suite.json'),cfg.taskSuite)});
  cpSync(cfg.sceneReadiness,join(runDir,'scene-readiness.json'),{errorOnExist:true,force:false});
  const cleanEnv={...baseEnv,DSH_HOME:join(runDir,'dsh-home'),CLAWSPINE_DSH_PROFILE:'arena',
    PATH:`${join(mainRepo,'scripts/dsh-bin')}:${baseEnv.PATH}`};
  if(!cfg.skipBuild){
    log('Building both workspaces');
    await command('corepack',['pnpm@11.7.0','build'],{env:cleanEnv,logName:'main-build.log',timeoutMs:180000});
    await command('corepack',['pnpm@11.7.0','--dir',playground,'install','--frozen-lockfile'],{env:cleanEnv,logName:'playground-install.log',timeoutMs:180000});
    await command('corepack',['pnpm@11.7.0','--dir',playground,'build'],{env:cleanEnv,logName:'playground-build.log',timeoutMs:180000});
  }
  log('Composing native DSH profile');
  await command('bash',[join(mainRepo,'scripts/bootstrap_dsh_profile.sh')],{env:cleanEnv,logName:'bootstrap.log',timeoutMs:180000});
  const profileDir=join(cleanEnv.DSH_HOME,'profiles/arena');
  await command('corepack',['pnpm@11.7.0','exec','dsh','plugin','--profile','arena','add',
    join(mainRepo,'packages/hr-manipulation'),join(playground,'packages/platform-g1'),
    join(playground,'packages/platform-g1-dsh'),join(playground,'packages/platform-g1-arena-dsh'),
    join(playground,'packages/platform-g1-arena-dsh-bundle')],{env:cleanEnv,logName:'arena-profile-install.log',timeoutMs:180000});
  const runtimePatch=join(runDir,'arena-runtime.patch.yml');
  writeFileSync(runtimePatch,makeArenaPatch({mainRepo,runDir,tokenFile,backendPort:cfg.backendPort}),{flag:'wx',mode:0o600});
  await command('corepack',['pnpm@11.7.0','exec','dsh','--profile','arena','--patch',runtimePatch,'--dump-config'],{env:cleanEnv,logName:'profile-composition.log',timeoutMs:60000});
  saveState({stage:'profile-ready',dshHome:cleanEnv.DSH_HOME,profileDir,backendPort:cfg.backendPort,policyPort:cfg.policyPort});
  if(cfg.prepareOnly){log('Profile prepared. No simulator or model was started.');return;}
  for(const port of [cfg.port,cfg.policyPort,cfg.backendPort])await requireFreePort(port);
  const apiKey=process.env.DEEPSEEK_API_KEY||readCredential();
  log('Checking real DeepSeek text, tool, safety and image route');
  writePrivateJson(join(runDir,'llm-canary.json'),await runDeepSeekOpenAiCanary({token:apiKey}));
  await checkVram();
  await docker(['info'],{timeoutMs:15000,logName:'docker-info.log'});
  for(const image of Object.values(images)){
    const id=(await docker(['image','inspect','--format','{{.Id}}',image],{timeoutMs:15000})).trim();
    if(id!==image)throw new Error('Pinned Docker image absent');
  }
  const modelDir=realpathSync(process.env.CLAWSPINE_GROOT_MODEL_DIR||join(homedir(),'.cache/clawspine/vla/models/groot-n1.6-g1-loco'));
  await verifyModel(modelDir);
  const vlaRoot=join(playground,'tools/vla_isaac');
  cpSync(join(vlaRoot,'docker'),join(runDir,'snapshot/docker'),{recursive:true,errorOnExist:true,force:false});
  cpSync(join(vlaRoot,'vla_isaac'),join(runDir,'snapshot/vla_isaac'),{recursive:true,errorOnExist:true,force:false});
  if(!existsSync(join(runDir,'snapshot/docker/serve_arena.py')))throw new Error('Production Arena entrypoint missing');
  recordCodeInputs(mainRepo,playground,runDir);
  const mount=(src,dst,readonly=true)=>['--mount',`type=bind,src=${src},dst=${dst}${readonly?',readonly':''}`];
  const policy=await startContainer('policy',images.policy,[...mount(modelDir,'/models/isaaclab_arena/locomanipulation_tutorial/checkpoint-20000'),
    '--env','HF_HUB_OFFLINE=1','--env','TRANSFORMERS_OFFLINE=1','--image-command',
    '-m','isaaclab_arena.remote_policy.remote_policy_server_runner','--host','127.0.0.1','--port',String(cfg.policyPort),
    '--policy_type','isaaclab_arena_gr00t.policy.gr00t_remote_policy.Gr00tRemoteServerSidePolicy',
    '--policy_config_yaml_path','isaaclab_arena_gr00t/policy/config/g1_locomanip_gr00t_closedloop_config.yaml','--policy_device','cuda']);
  saveState({stage:'policy-loading'});log('Loading private GPU GR00T policy');
  // The namespace must own the listener before a native protocol probe is sent.
  const policyProbe=`import os,sys,zmq\nfrom isaaclab_arena.remote_policy.message_serializer import MessageSerializer\np=int(sys.argv[1]);target='0100007F:%04X'%p\nwith open('/proc/net/tcp') as f: inodes={a[9] for l in f if len(a:=l.split())>9 and a[1]==target and a[3]=='0A'}\nowned=False\nfor pid in os.listdir('/proc'):\n if not pid.isdigit(): continue\n try:\n  for fd in os.listdir('/proc/'+pid+'/fd'):\n   try:\n    link=os.readlink('/proc/'+pid+'/fd/'+fd)\n    if link.startswith('socket:[') and link[8:-1] in inodes: owned=True\n   except OSError: pass\n except OSError: pass\nassert owned,'foreign or absent listener'\nc=zmq.Context();s=c.socket(zmq.REQ);s.setsockopt(zmq.LINGER,0);s.setsockopt(zmq.RCVTIMEO,1000);s.setsockopt(zmq.SNDTIMEO,1000);s.connect('tcp://127.0.0.1:'+str(p))\ns.send(MessageSerializer.to_bytes({'endpoint':'get_init_info','data':{'requested_action_mode':'chunk'}}));r=MessageSerializer.from_bytes(s.recv());assert r.get('status')=='success' and r.get('config',{}).get('action_dim')==50;s.close();c.term();print('owned native 50D policy ready')`;
  await until(async()=>{
    if(!await running(policy))throw new Error('Owned policy exited');
    try{await docker(['exec',policy,'/isaac-sim/python.sh','-c',policyProbe,String(cfg.policyPort)],{timeoutMs:15000,logName:'policy-probe.log'});return true;}catch{return false;}
  },300000,'Owned policy readiness');
  await checkVram(12000);
  const simulator=await startContainer('sim',images.arena,[
    ...mount(join(runDir,'snapshot/docker'),'/probe'),...mount(join(runDir,'snapshot/vla_isaac'),'/checks-vla/vla_isaac'),
    ...[ ['ov','/root/.cache/ov'], ['kit','/isaac-sim/kit/cache'] ].flatMap(([kind,target])=>{
      // Only public NVIDIA runtime/download caches created by this workflow;
      // never a browser profile, home directory, credential or Docker socket.
      const cache=join(homedir(),'.local/state/clawspine/arena-runtime-cache',kind);
      return existsSync(cache)?mount(realpathSync(cache),target,false):[];
    }),
    ...mount(join(runDir,'auth'),'/run-auth'),...mount(join(runDir,'task-suite.json'),'/config/task-suite.json'),
    ...mount(join(runDir,'scene-readiness.json'),'/config/arena-scene-readiness.json'),
    ...mount(join(runDir,'physical'),'/output',false),'--env','PYTHONPATH=/checks-vla:/workspace',
    '--image-command','/probe/serve_arena.py','--port',String(cfg.backendPort),'--token-file','/run-auth/backend.token',
    '--output-dir','/output','--task-suite','/config/task-suite.json','--remote-host','127.0.0.1','--remote-port',String(cfg.policyPort),
    '--disable-support-sleep','--capture-frame-stride','5','--scene-readiness','/config/arena-scene-readiness.json']);
  saveState({stage:'simulator-loading'});log('Creating real 43DoF scene and both cameras; cold startup can take several minutes');
  let description;
  await until(async()=>{if(!await running(simulator))throw new Error('Owned simulator exited');try{description=await backend('describe');return description.jointNames?.length===43;}catch{return false;}},900000,'Arena readiness');
  writePrivateJson(join(runDir,'backend-description.json'),description);
  saveState({stage:'dsh-starting',backendReady:true});
  const dshLog=createWriteStream(join(runDir,'dsh.log'),{flags:'a',mode:0o600});
  dsh=spawn('corepack',['pnpm@11.7.0','exec','dsh','--profile','arena','--patch',runtimePatch,'--port',String(cfg.port),'--no-open'],{
    cwd:mainRepo,env:{...cleanEnv,DEEPSEEK_API_KEY:apiKey},detached:true,stdio:['ignore','pipe','pipe']});
  dsh.stdout.pipe(dshLog);dsh.stderr.pipe(dshLog);dsh.once('error',()=>{failed=true;stopRequested=true;});
  dsh.once('exit',()=>dshLog.end());
  await until(async()=>{
    if(!childRunning(dsh))throw new Error('DSH exited before web readiness');
    try{const url=dshWebUrlFromOutput(readFileSync(join(runDir,'dsh.log'),'utf8'));if(!url)return false;await connectDshWeb(url);saveState({webUrl:url});return true;}catch{return false;}
  },120000,'DSH Web readiness');
  saveState({stage:'interactive',readyAt:new Date().toISOString()});
  log(`Native DSH ready: http://127.0.0.1:${cfg.port} (authenticated entry in private run.json)`);
  log(`Fixed suite: ${suite.suite.tasks.length} cases. No task is submitted automatically. Ctrl-C stops this owned stack.`);
  while(!stopRequested){
    if(!childRunning(dsh))throw new Error('DSH exited unexpectedly');
    if(!await running(simulator)||!await running(policy))throw new Error('Owned GPU backend exited');
    await sleep(2000);
  }
}

try{await main();}catch(error){failed=true;process.exitCode=1;console.error(`[ClawSpine Arena] ${redactDshWebTokens(error instanceof Error?error.message:'Launch failed')}`);}
finally{await cleanup();}
