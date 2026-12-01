#!/usr/bin/env node
/** Isolated development-only G1 standing/navigation/stop probe; NOT a DSH trial. */
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {chmodSync,cpSync,existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';

const here=dirname(fileURLToPath(import.meta.url));
const image='sha256:60c840ec37ba2763bfaa8d6d523179977c0565de6ab24b9ed0c27dea765a8d33';
function command(exe,args,timeout=30000){return new Promise((resolve,reject)=>{const p=spawn(exe,args,{stdio:['ignore','pipe','pipe']});let out='';for(const s of[p.stdout,p.stderr])s.on('data',c=>{out+=c;});const timer=setTimeout(()=>p.kill('SIGKILL'),timeout);p.on('error',reject);p.on('exit',code=>{clearTimeout(timer);code===0?resolve(out):reject(new Error(`${exe} exit ${code}: ${out.slice(-2000)}`));});});}
const docker=args=>command('sudo',['-n','docker',...args]);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const save=(path,value)=>writeFileSync(path,JSON.stringify(value,null,2)+'\n',{mode:0o600});
async function main(){
  if(process.env.ACCEPT_EULA!=='Y')throw new Error('Explicit Isaac EULA authority required');
  const argv=process.argv.slice(2);
  if(argv.length && !(argv.length===2&&argv[0]==='--port'))throw new Error('Only --port NUMBER is accepted');
  const port=argv.length?Number(argv[1]):28563;
  if(!Number.isInteger(port)||port<1024||port>65535)throw new Error('Invalid bounded port');
  await new Promise((resolve,reject)=>{const server=createServer();server.once('error',reject);server.listen(port,'127.0.0.1',()=>server.close(resolve));});
  process.umask(0o077);
  const parent=join(homedir(),'.local/state/clawspine/unified-scene-probes');mkdirSync(parent,{recursive:true});
  const root=mkdtempSync(join(parent,new Date().toISOString().slice(0,10)+'-'));
  const runId='cs-unified-dev-'+randomUUID(),name=runId;
  const auth=join(root,'auth'),out=join(root,'output'),snapshot=join(root,'snapshot');
  for(const p of[auth,out,snapshot])mkdirSync(p);
  cpSync(join(here,'docker'),join(snapshot,'docker'),{recursive:true});
  cpSync(join(here,'vla_isaac'),join(snapshot,'vla_isaac'),{recursive:true});
  const actor=randomBytes(32).toString('hex'),admin=randomBytes(32).toString('hex');
  writeFileSync(join(auth,'actor.token'),actor,{mode:0o600});writeFileSync(join(auth,'admin.token'),admin,{mode:0o600});
  const source=join(homedir(),'.cache/clawspine/scene-assets/lightwheel/robocasa-kitchen-layout1-style1/robocasakitchen-1-1');
  const result={schema:'clawspine.unified-scene-development-probe.v1',runId,root,image,scope:'direct-development-body-probe-not-native-DSH',formalBenchmark:false,actualCoreUsed:false,modelQueried:false,status:'starting',cleanupVerified:false};
  console.log(JSON.stringify({root,runId}));save(join(root,'probe-result.json'),result);
  const api=async(path,body,token=actor)=>{const r=await fetch(`http://127.0.0.1:${port}/v1/${path}`,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(5000)});const v=await r.json();if(!r.ok)throw new Error(`${path}: ${r.status} ${JSON.stringify(v)}`);return v;};
  const mount=(src,dst,rw=false)=>['--mount',`type=bind,src=${src},dst=${dst}${rw?'':',readonly'}`];
  let created=false,heartbeat,activeIdentity,sequence=0;
  try{
    const free=Number((await command('nvidia-smi',['-i','0','--query-gpu=memory.free','--format=csv,noheader,nounits'])).trim());if(free<12000)throw new Error('Insufficient freeGPU; foreign workloads untouched');
    const caches=[['ov','/root/.cache/ov'],['kit','/isaac-sim/kit/cache']].flatMap(([key,dst])=>{const src=join(homedir(),'.local/state/clawspine/arena-runtime-cache',key);return existsSync(src)?mount(src,dst,true):[];});
    await docker(['run','--detach','--name',name,'--pull','never','--network','host','--device','nvidia.com/gpu=0','--shm-size','4g','--cap-drop','ALL','--cap-add','DAC_OVERRIDE','--security-opt','no-new-privileges','--label',`org.clawspine.unified-dev.run=${runId}`,'--env','ACCEPT_EULA=Y','--env','PRIVACY_CONSENT=N','--env','OMNI_KIT_ALLOW_ROOT=1','--env','PYTHONUNBUFFERED=1','--env','PYTHONPATH=/checks:/workspace',...mount(join(snapshot,'docker'),'/probe'),...mount(snapshot,'/checks'),...mount(source,'/scene'),...mount(auth,'/auth'),...mount(out,'/output',true),...caches,image,'/probe/serve_unified_scene.py','--scene-usd','/scene/scene.usd','--scene-id','lightwheel-kitchen-layout1-style1','--spawn','2.5,-2,0,1.5707963267948966','--observer-eye','2.7,-4.5,2.4','--observer-target','2.7,-0.9,0.8','--run-id',runId,'--port',String(port),'--token-file','/auth/actor.token','--admin-token-file','/auth/admin.token','--output-dir','/output','--no-policy']);created=true;
    const deadline=Date.now()+600000;let description;
    while(Date.now()<deadline){
      if(existsSync(join(out,'failure.json')))throw new Error(JSON.parse(readFileSync(join(out,'failure.json'))).error);
      if((await docker(['inspect','--format','{{.State.Running}}',name])).trim()!=='true')throw new Error('Owned simulator exited');
      try{description=await api('describe');break;}catch{}
      await sleep(2000);
    }
    if(!description)throw new Error('Backend startup deadline exhausted');
    result.description=description;result.initial=await api('audit-snapshot',undefined,admin);
    result.frames=[];
    for(const kind of ['rgb','depth','third_person']){
      const response=await fetch(`http://127.0.0.1:${port}/v1/frame?kind=${kind}`,{headers:{Authorization:'Bearer '+actor}});
      if(!response.ok)throw new Error('Missing actual '+kind+' frame');
      const bytes=Buffer.from(await response.arrayBuffer()),encoding=response.headers.get('x-frame-encoding'),width=Number(response.headers.get('x-frame-width')),height=Number(response.headers.get('x-frame-height'));
      if(kind==='depth'&&(encoding!=='32FC1'||bytes.length!==width*height*4))throw new Error('Invalid actual depth contract');
      if(kind!=='depth'&&(encoding!=='png'||!bytes.subarray(1,4).equals(Buffer.from('PNG'))))throw new Error('Invalid actual PNG contract');
      writeFileSync(join(root,`initial-${kind}.${kind==='depth'?'f32':'png'}`),bytes);
      result.frames.push({kind,encoding,width,height,bytes:bytes.length});
    }
    const unauthorized=await fetch(`http://127.0.0.1:${port}/v1/audit-snapshot`,{headers:{Authorization:'Bearer '+actor}});result.actorAuditDenied=unauthorized.status===401;
    activeIdentity={robotId:'g1',ownerId:'development-probe-not-Core',runId,sourceSessionId:'direct-authoring-probe-not-DSH',episodeId:randomUUID(),physicalInvocationId:randomUUID()};
    result.navigationTarget={frame:'world',x:result.initial.pose.position.x,y:result.initial.pose.position.y+.5,yaw:Math.PI/2};
    result.admission=await api('execute',{identity:activeIdentity,coreReservationId:'development-only-no-real-Core',skill:'navigate',request:{target:result.navigationTarget},deadlineMs:Date.now()+90000,maxDurationMs:80000,maxSimSteps:8000,maxPolicyQueries:1});
    heartbeat=setInterval(()=>api('control',{protocol:'clawspine.unified-sim.v1',identity:activeIdentity,sequence:sequence++,command:'heartbeat'}).catch(e=>{result.heartbeatError=e.message;}),300);
    const stopDeadline=Date.now()+100000;
    while(Date.now()<stopDeadline){
      result.last=await api('observe');const e=result.last.execution;
      if(['stopped','failed','cancelled'].includes(e.status))break;
      await sleep(500);
    }
    clearInterval(heartbeat);heartbeat=null;
    if(!['stopped','failed','cancelled'].includes(result.last.execution.status))throw new Error('Direct development execution did not drain');
    result.drain=await api('drain',{identity:activeIdentity});
    result.release=await api('acknowledge-core-release',{identity:activeIdentity});
    result.final=await api('audit-snapshot',undefined,admin);
    result.status=result.last.execution.reason==='navigation-pose-reached'&&result.drain.controllerQuiescent&&result.drain.measurements?.navigation?.converged===true?'body-navigation-canary-passed':'body-navigation-canary-failed';
    activeIdentity={...activeIdentity,episodeId:randomUUID(),physicalInvocationId:randomUUID()};sequence=0;
    result.watchdogAdmission=await api('execute',{identity:activeIdentity,coreReservationId:'development-watchdog-no-real-Core',skill:'navigate',request:{target:{frame:'world',x:2.5,y:-2,yaw:Math.PI/2}},deadlineMs:Date.now()+30000,maxDurationMs:30000,maxSimSteps:4000,maxPolicyQueries:1});
    const watchdogDeadline=Date.now()+30000;
    while(Date.now()<watchdogDeadline){result.watchdogLast=await api('observe');if(['stopped','failed','cancelled'].includes(result.watchdogLast.execution.status))break;await sleep(300);}
    result.watchdogDrain=await api('drain',{identity:activeIdentity});
    result.watchdogRelease=await api('acknowledge-core-release',{identity:activeIdentity});
    if(result.watchdogLast.execution.reason!=='owner-heartbeat-expired'||result.watchdogLast.execution.status!=='failed')throw new Error('One-second owner watchdog did not stop the realrobot');
    result.taskSuccessClaimed=false;
  }catch(error){result.status='failed';result.error=error.message;console.error(error.message);}
  finally{
    if(heartbeat)clearInterval(heartbeat);
    if(created&&(await docker(['inspect','--format','{{index .Config.Labels "org.clawspine.unified-dev.run"}}',name])).trim()===runId){
      if(activeIdentity)try{await api('control',{protocol:'clawspine.unified-sim.v1',identity:activeIdentity,sequence:sequence++,command:'cancel',reason:'development-probe-cleanup'});}catch{}
      await docker(['stop','--timeout','20',name]);
      writeFileSync(join(root,'simulator.log'),await docker(['logs',name]),{mode:0o600});await docker(['rm',name]);result.cleanupVerified=true;
    }
    result.finishedAt=new Date().toISOString();save(join(root,'probe-result.json'),result);console.log(JSON.stringify({root,status:result.status,cleanupVerified:result.cleanupVerified}));
  }
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
