/** Native DSH admission in a real UID/chroot jail, private simulator+memory services. */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { HabitatClient } from './plugin.mjs';
import { writeNavigationProfile, NAVIGATION_MODELS, TOKEN_PLAN } from '../model-profile.mjs';
import { createNativeRobotSession } from '../../../../scripts/rsi/native-session.mjs';
import { connectArenaDsh } from '../../../../scripts/arena/dsh-client.mjs';
import { dshWebUrlFromOutput, redactDshWebTokens } from '../../../../scripts/dsh/web-auth.mjs';
const here=dirname(fileURLToPath(import.meta.url)),nav=resolve(here,'..'),repo=resolve(nav,'../../..');
const sha=x=>createHash('sha256').update(x).digest('hex');
const out=process.env.WORK_DIR||process.env.OUTPUT_DIR;
if(!process.env.NAVIGATION_SCHEDULER_JOB_ID||!out)throw new Error('Scheduled worker required');
process.umask(0o077);mkdirSync(out,{recursive:true});
function run(command,args,options={}){return new Promise((resolve,reject)=>{const child=spawn(command,args,{env:process.env,stdio:['ignore','pipe','pipe'],...options});let output='';child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);const timer=setTimeout(()=>child.kill('SIGKILL'),90000);child.on('error',reject);child.on('exit',code=>{clearTimeout(timer);code===0?resolve(output):reject(new Error('BOOTSTRAP_FAILED '+code+' '+redactDshWebTokens(output.slice(-1500))));});});}
const receipts=[];
async function proxy(model, credential){const wire=[];const server=http.createServer(async(req,res)=>{let body='';for await(const bytes of req)body+=bytes;if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404);res.end();return;}if(req.headers.authorization!=='Bearer '+credential){res.writeHead(403);res.end();return;}let data;try{data=JSON.parse(body);}catch{res.writeHead(400);res.end();return;}if(data.model!==model||data.temperature!==0||data.enable_thinking!==false){res.writeHead(400);res.end();return;}const receipt={at:new Date().toISOString(),requested_model:data.model,temperature:data.temperature??null,enable_thinking:data.enable_thinking??null,tool_choice_wire:data.tool_choice??null,tool_choice_effective:data.tool_choice??'auto',max_tokens:data.max_tokens??data.max_completion_tokens??null,stream:data.stream,message_count:data.messages?.length||0,image_count:(data.messages||[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(c=>c.type==='image_url').length,tools:(data.tools||[]).map(t=>t.function?.name),image_sha256s:(data.messages||[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(c=>c.type==='image_url').map(c=>sha(Buffer.from((c.image_url?.url||'').split(',')[1]||'', 'base64'))),request_bytes:Buffer.byteLength(body),request_sha256:sha(body)};wire.push(receipt);try{const upstream=await fetch(TOKEN_PLAN.baseURL+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+process.env[TOKEN_PLAN.apiKeyEnv]},body,signal:AbortSignal.timeout(90000)});receipt.http_status=upstream.status;res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')||'text/event-stream'});let remaining='';for await(const chunk of upstream.body){res.write(chunk);remaining+=Buffer.from(chunk).toString('utf8');let index;while((index=remaining.indexOf('\n'))>=0){const line=remaining.slice(0,index);remaining=remaining.slice(index+1);if(!line.startsWith('data:'))continue;try{const item=JSON.parse(line.slice(5).trim());if(item.model)receipt.response_model=item.model;if(item.id)receipt.response_id=item.id;if(item.usage)receipt.usage=item.usage;}catch{}}}res.end();receipt.completed_at=new Date().toISOString();}catch(e){receipt.error=e.name;res.destroy();}});await new Promise(r=>server.listen(0,'127.0.0.1',r));return{wire,baseURL:'http://127.0.0.1:'+server.address().port+'/v1',close:()=>new Promise(r=>server.close(r))};}
for(const model of NAVIGATION_MODELS){
 const dir=join(out,model.replaceAll('.','_'));const credential='nav-proxy-'+randomBytes(16).toString('hex');
 const capture=await proxy(model,credential);let body,memory,child,client,session,output='',snapshot;
 const result={model,started_at:new Date().toISOString(),scored:false,passed:false,purpose:'jailed-native-live-RGBD-estimated-pose-memory-image-stop-admission'};
 let admin;
 try{
  await run(process.env.HABITAT_PYTHON,[join(process.env.INTEGRATED_SOURCE,'setup_instance.py'),model,dir]);
  const setup=JSON.parse(readFileSync(join(dir,'setup.json'),'utf8')),jail=setup.jail;
  const make=writeNavigationProfile({directory:join(dir,'profile-tmp'),model,baseURL:capture.baseURL,auditPath:'/workspace/native-request-config.jsonl',extraPlugins:[
   {id:'habitat-memory',name:join(here,'memory-remote-plugin.mjs'),config:{socketPath:'/bridge/memory.sock',model,unitId:setup.unit_id}},
   {id:'habitat-navigation',name:join(here,'plugin.mjs'),config:{socketPath:'/bridge/body.sock',unitId:setup.unit_id,actions:['STOP','MOVE_FORWARD','TURN_LEFT','TURN_RIGHT'],enableEstimatedPose:true,enableMemoryIngest:true,wallSeconds:300,timeoutMs:30000}}]});
  const patch=readFileSync(make.patchPath,'utf8').replaceAll(repo,'/public/source').replaceAll(TOKEN_PLAN.apiKeyEnv,'NAVIGATION_GATEWAY_TOKEN');
  writeFileSync(join(jail,'profile/navigation.patch.yml'),patch,{mode:0o644});chmodSync(join(jail,'profile/navigation.patch.yml'),0o644);
  const policy=join(dir,'policy.json');writeFileSync(policy,JSON.stringify({jail,uid:setup.uid,gid:setup.uid,cwd:'/workspace',receipt:'/workspace/guard.json',environment:{NAVIGATION_GATEWAY_TOKEN:credential}}));
  const guardArgs=['--policy',policy,'--','/bin/node','/public/source/node_modules/@deepseek-ai/dsh/lib/bin.js'];
  body=spawn(process.env.HABITAT_PYTHON,[join(here,'backend.py'),'--private-config',join(dir,'body-config.json')],{env:{...process.env,PYTHONPATH:process.env.HABITAT_EXTRA_PYTHONPATH},stdio:['ignore','ignore','pipe']});let bodyErrors='';body.stderr.on('data',b=>bodyErrors+=b);
  memory=spawn(process.env.MEMORY_PYTHON,[join(process.env.MEMORY_SOURCE,'control/memory/socket_gateway.py'),'--config',join(dir,'memory-config.json')],{env:{...process.env,PYTHONPATH:process.env.MEMORY_EXTRA_PYTHONPATH,YOLO_CONFIG_DIR:join(dir,'yolo'),MPLCONFIGDIR:join(dir,'matplotlib')},stdio:['ignore','ignore','pipe']});let memoryErrors='';memory.stderr.on('data',b=>memoryErrors+=b);
  const readyEnd=Date.now()+90000;
  while(!existsSync(join(jail,'bridge/body.sock'))||!existsSync(join(jail,'bridge/memory.sock'))){
   if(body.exitCode!==null)throw new Error('BODY_EXIT '+bodyErrors.slice(-1000));if(memory.exitCode!==null)throw new Error('MEMORY_EXIT '+memoryErrors.slice(-1000));if(Date.now()>readyEnd)throw new Error('SERVICE_READY_TIMEOUT');await delay(250);
  }
  admin=new HabitatClient({socketPath:join(dir,'admin.sock'),timeoutMs:30000});
  const socketCheck = `const net=require('node:net');async function check(path,method){return new Promise((ok,fail)=>{let data='';const s=net.createConnection(path);s.setTimeout(5000,()=>s.destroy(new Error('timeout')));s.on('error',fail);s.on('connect',()=>s.write(JSON.stringify({id:'socket-check',method})+'\\n'));s.on('data',b=>{data+=b;if(data.includes('\\n')){const r=JSON.parse(data);s.destroy();if(r.error&&r.error!=='NOT_ADMITTED')fail(new Error(r.error));else ok();}});});}Promise.all([check('/bridge/body.sock','status'),check('/bridge/memory.sock','describe')]).then(()=>process.exit(0),e=>{console.error(e.message);process.exit(1)});`;
  await run(process.env.HABITAT_PYTHON,[setup.guard,'--policy',policy,'--','/bin/node','-e',socketCheck]);
  await run(process.env.HABITAT_PYTHON,[setup.guard,...guardArgs,'--profile','navigation','--from-default-profile','web','--dump-config']);
  const portServer=http.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
  child=spawn(process.env.HABITAT_PYTHON,[setup.guard,...guardArgs,'--profile','navigation','--patch','/profile/navigation.patch.yml','--port',String(port),'--no-open'],{detached:true,env:process.env,stdio:['ignore','pipe','pipe']});child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>output+=b);
  let url;const nativeReadyEnd=Date.now()+90000;
  while(!(url=dshWebUrlFromOutput(output))){if(child.exitCode!==null)throw new Error('JAILED_DSH_EXIT '+redactDshWebTokens(output.slice(-1800)));if(Date.now()>nativeReadyEnd)throw new Error('JAILED_DSH_READY_TIMEOUT');await delay(500);}
  session=await createNativeRobotSession({launchUrl:url,workspace:'/workspace',selection:make.selection});client=await connectArenaDsh(url);result.session_id=session.sessionId;result.selection=session.selection;
  const prompt='This is an unscored interface admission. Use observe to inspect the real onboard RGB-D image. Call navigation_act TURN_LEFT once with invocation_id integrated-turn-1. Then use search_views with query "the room I have observed" and limit 2 to inspect image evidence from your actual observation memory. Finally call navigation_act STOP once with invocation_id integrated-stop-1. Describe one feature visible in the retrieved memory image. Do not claim navigation success. Do not browse, read files, run shell or delegate.';
  await admin.request('admit');const started=Date.now();const admission=await client.prompt(session.sessionId,prompt);result.prompt_sha256=sha(prompt);
  while(Date.now()-started<300000){
   snapshot=await client.snapshot(session.sessionId,{maxMessages:100});const events=snapshot.records.map(r=>r.event).filter(Boolean);const user=events.find(e=>e.type==='user/message'&&e.data?.source?.rpcId===admission.requestId);
   if(user&&events.some(e=>e.type==='turn/end'&&e.seq>user.seq)){
    const calls=events.filter(e=>e.type==='tool/call'||e.type==='tool/ptc-dispatch').map(e=>e.data?.name);result.tool_calls=calls;
    result.passed=calls.includes('observe')&&calls.includes('search_views')&&calls.filter(x=>x==='navigation_act').length>=2&&capture.wire.every(w=>w.requested_model===model&&w.response_model===model&&w.temperature===0&&w.enable_thinking===false&&w.http_status===200);break;
   }await delay(1000);
  }
 }catch(error){result.error=String(error.message).replace(/sk-[\w.-]+/g,'[redacted]');}
 finally{
  if(client&&session&&!result.passed)await client.cancel(session.sessionId).catch(()=>{});client?.close();
  if(child&&child.exitCode===null){try{process.kill(-child.pid,'SIGTERM');}catch{}await Promise.race([new Promise(r=>child.once('exit',r)),delay(5000)]);if(child.exitCode===null)try{process.kill(-child.pid,'SIGKILL');}catch{}}
  if(admin)try{result.body_receipt=await admin.request('finish',{reason:'native_integrated_end'});}catch{}
  for(const owned of [body,memory])if(owned&&owned.exitCode===null){owned.kill('SIGTERM');await Promise.race([new Promise(r=>owned.once('exit',r)),delay(2000)]);if(owned.exitCode===null)owned.kill('SIGKILL');}
  const queryLedger=join(dir,'memory-private/gateway-queries.jsonl');
  const queryRows=existsSync(queryLedger)?readFileSync(queryLedger,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse):[];
  result.memory_image_hash_matches=[];
  for(const row of queryRows)if(row.tool==='search_views')for(const wire of capture.wire){
    if(Date.parse(wire.at)/1000>=row.at_unix)result.memory_image_hash_matches.push(...(row.image_sha256s??[]).filter(hash=>(wire.image_sha256s??[]).includes(hash)));
  }
  result.successful_native_memory_image_results=(snapshot?.records??[]).map(r=>r.event).filter(e=>e?.type==='tool/result').flatMap(e=>e.data?.message?.content??[]).filter(item=>item.type==='tool-result'&&!item.isError&&(item.content??[]).some(b=>b.type==='image')&&(item.content??[]).some(b=>b.type==='text'&&b.text.includes('snapshot_version'))).length;
  const bodyTrace=join(dir,'body-trace.private.jsonl');
  result.executed_actions=existsSync(bodyTrace)?readFileSync(bodyTrace,'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(e=>e.event==='primitive').map(e=>e.action):[];
  result.passed=result.passed&&result.memory_image_hash_matches.length>0&&result.successful_native_memory_image_results>0&&JSON.stringify(result.executed_actions)===JSON.stringify(['TURN_LEFT','STOP']);
  result.passed=Boolean(result.passed&&result.body_receipt?.released&&result.body_receipt?.primitive_steps===2&&result.body_receipt?.status==='stopped');
  await capture.close();result.wire=capture.wire;result.finished_at=new Date().toISOString();
  mkdirSync(dir,{recursive:true});writeFileSync(join(dir,'native-startup-redacted.log'),redactDshWebTokens(output.slice(-16000)));if(snapshot)writeFileSync(join(dir,'native-follow.private.json'),JSON.stringify(snapshot)+'\n');writeFileSync(join(dir,'receipt.json'),JSON.stringify(result,null,2)+'\n');receipts.push(result);
  console.log(JSON.stringify({model,passed:result.passed,requests:result.wire.length,error:result.error??null}));
 }
}
writeFileSync(join(out,'summary.json'),JSON.stringify(receipts.map(r=>({model:r.model,passed:r.passed,scored:false,requests:r.wire.length,error:r.error??null})),null,2)+'\n');
if(receipts.some(r=>!r.passed))process.exitCode=1;
