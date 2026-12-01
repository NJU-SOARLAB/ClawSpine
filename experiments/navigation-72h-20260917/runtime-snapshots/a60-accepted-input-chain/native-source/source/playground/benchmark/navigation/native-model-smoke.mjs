#!/usr/bin/env node
/** Real native DSH sessions + transparent wire observation; no custom agent loop. */
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { writeNavigationProfile, NAVIGATION_MODELS, TOKEN_PLAN } from './model-profile.mjs';
import { createNativeRobotSession } from '../../../scripts/rsi/native-session.mjs';
import { connectArenaDsh } from '../../../scripts/arena/dsh-client.mjs';
import { dshWebUrlFromOutput, redactDshWebTokens } from '../../../scripts/dsh/web-auth.mjs';

const here=dirname(fileURLToPath(import.meta.url)),repo=resolve(here,'../../..');
const out=resolve(process.argv[2]||join(repo,'../../workers/native-model-smoke'));
const selected=process.argv[3]&&process.argv[3]!=='all'?[process.argv[3]]:NAVIGATION_MODELS;
const inheritance = process.argv[4] === 'inheritance';
const sha=x=>createHash('sha256').update(x).digest('hex');
if(selected.some(m=>!NAVIGATION_MODELS.includes(m)))throw new Error('Unknown smoke model');
if(!process.env[TOKEN_PLAN.apiKeyEnv])throw new Error('BAILIAN_TOKEN_KEY missing');
process.umask(0o077);mkdirSync(out,{recursive:true,mode:0o700});
const receipts=[];
function run(command,args,env,cwd=repo,timeout=90000){return new Promise((ok,fail)=>{const child=spawn(command,args,{env,cwd,stdio:['ignore','pipe','pipe']});let output='';child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{output+=b;});const timer=setTimeout(()=>child.kill('SIGTERM'),timeout);child.on('error',fail);child.on('exit',code=>{clearTimeout(timer);code===0?ok(output):fail(new Error('Native bootstrap failed code='+code+'; '+output.slice(-1200).replace(/sk-[\w.-]+/g,'[redacted]')));});});}
async function proxy(){const wire=[];const server=http.createServer(async(req,res)=>{let body='';for await(const bytes of req)body+=bytes;if(req.method!=='POST'||req.url!=='/v1/chat/completions'){res.writeHead(404);res.end();return;}let data;try{data=JSON.parse(body);}catch{res.writeHead(400);res.end();return;}const receipt={at:new Date().toISOString(),requested_model:data.model,temperature:data.temperature??null,enable_thinking:data.enable_thinking??null,tool_choice_wire:data.tool_choice??null,tool_choice_effective:data.tool_choice??'auto',max_tokens:data.max_tokens??data.max_completion_tokens??null,stream:data.stream,message_count:data.messages?.length||0,image_count:(data.messages||[]).flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(c=>c.type==='image_url').length,tools:(data.tools||[]).map(t=>t.function?.name),request_bytes:Buffer.byteLength(body),request_sha256:sha(body)};wire.push(receipt);try{const upstream=await fetch(TOKEN_PLAN.baseURL+'/chat/completions',{method:'POST',headers:{'Content-Type':'application/json',Authorization:req.headers.authorization||''},body,signal:AbortSignal.timeout(90000)});receipt.http_status=upstream.status;res.writeHead(upstream.status,{'Content-Type':upstream.headers.get('content-type')||'text/event-stream'});let remaining='';for await(const chunk of upstream.body){res.write(chunk);remaining+=Buffer.from(chunk).toString('utf8');let index;while((index=remaining.indexOf('\n'))>=0){const line=remaining.slice(0,index);remaining=remaining.slice(index+1);if(!line.startsWith('data:'))continue;try{const item=JSON.parse(line.slice(5).trim());if(item.model)receipt.response_model=item.model;if(item.id)receipt.response_id=item.id;if(item.usage)receipt.usage=item.usage;}catch{}}}res.end();receipt.completed_at=new Date().toISOString();}catch(e){receipt.error=e.name;res.destroy();}});await new Promise(r=>server.listen(0,'127.0.0.1',r));return{wire,baseURL:'http://127.0.0.1:'+server.address().port+'/v1',close:()=>new Promise(r=>server.close(r))};}
for(const model of selected){
  const dir=join(out,model.replaceAll('.','_')),workspace=join(dir,'workspace'),dshHome=join(dir,'dsh-home');
  if(existsSync(dir))throw new Error('Smoke output already exists; preserve prior receipts and use a new directory');
  mkdirSync(workspace,{recursive:true,mode:0o700});
  const capture=await proxy();
  const profile=writeNavigationProfile({directory:join(dir,'profile'),model,baseURL:capture.baseURL,auditPath:join(dir,'native-request-config.jsonl'),extraPlugins:[{id:'navigation-smoke-tools',name:join(here,'smoke-tools.mjs')}]});
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/(KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL)/i.test(k)));
  Object.assign(env,{DSH_HOME:dshHome,DSH_TELEMETRY_MODE:'OFF',DSH_PERMISSION_MODE:'workspace-write'});
  const result={model,started_at:new Date().toISOString(),purpose:inheritance?'native-child-model-inheritance-admission':'native-text-image-tool-infrastructure-admission',task_score:false,passed:false,
    source_inputs: [profile.patchPath, join(here,'generation-settings.mjs'),join(here,'smoke-tools.mjs'),fileURLToPath(import.meta.url)].map(path=>({path,sha256:sha(readFileSync(path))})),native_version:'0.1.5-rc.2'};
  let child,client,session,output='',snapshot;
  try{
    await run(process.execPath,[join(repo,'node_modules/@deepseek-ai/dsh/lib/bin.js'),'--profile','navigation','--from-default-profile','web','--dump-config'],env);
    const portServer=http.createServer();await new Promise(r=>portServer.listen(0,'127.0.0.1',r));const port=portServer.address().port;await new Promise(r=>portServer.close(r));
    child=spawn(process.execPath,[join(repo,'node_modules/@deepseek-ai/dsh/lib/bin.js'),'--profile','navigation','--patch',profile.patchPath,'--port',String(port),'--no-open'],{cwd:workspace,env:{...env,[TOKEN_PLAN.apiKeyEnv]:process.env[TOKEN_PLAN.apiKeyEnv]},detached:true,stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',b=>{output+=b;});child.stderr.on('data',b=>{output+=b;});
    const deadline=Date.now()+180000;let url;
    while(Date.now()<deadline){if(child.exitCode!==null)throw new Error('Native DSH exited before ready');url=dshWebUrlFromOutput(output);if(url)break;await delay(500);}
    if(!url)throw new Error('Native ready deadline');
    session=await createNativeRobotSession({launchUrl:url,workspace,selection:profile.selection});
    result.session={session_id:session.sessionId,requested:session.requestedSelection,selected:session.selection};
    client=await connectArenaDsh(url);
    const prompt=inheritance ? '这是基础设施模型继承检查。必须调用一次 subagent 工具创建新子 agent，run_in_background=false，要求它仅回复 CHILD_INHERITANCE_OK。不要指定其他模型或 provider，不要使用 subagent_fork。收到结果后仅原样转述子 agent 的回复。不调用其他工具。' : '这是公开合成测试，不是导航任务。请直接调用 read_smoke_card 取得图片，调用 sum_fixture_numbers 计算 8 加 6，然后只用一句话回答卡片的主要颜色和工具返回的和。请依据图片，不要读取文件、浏览网页或执行 shell。';
    result.prompt_sha256=sha(prompt);const admission=await client.prompt(session.sessionId,prompt);result.native_ingress=admission.submissionMethod;
    while(Date.now()<deadline){snapshot=await client.snapshot(session.sessionId,{maxMessages:80});const events=snapshot.records.map(x=>x.event).filter(Boolean);const user=events.find(e=>e.type==='user/message'&&e.data?.source?.rpcId===admission.requestId);if(user&&events.some(e=>e.type==='turn/end'&&e.seq>user.seq)){const calls=events.filter(e=>e.type==='tool/call'||e.type==='tool/ptc-dispatch').map(e=>e.data?.name);const assistants=events.filter(e=>e.type==='assistant/message').map(e=>e.data);result.tool_calls=calls;result.assistant_facts=assistants;result.final_text=assistants.flatMap(a=>a.message?.content??[]).filter(b=>b.type==='text').map(b=>b.text).join('\n');if(inheritance){result.children=await client.subagents(session.sessionId);const audit=readFileSync(join(dir,'native-request-config.jsonl'),'utf8').trim().split('\n').map(JSON.parse);result.observed_session_ids=[...new Set(audit.map(a=>a.session_id).filter(Boolean))];}const behaviorPassed=inheritance?(calls.includes('subagent')&&result.observed_session_ids.length>=2&&result.final_text.includes('CHILD_INHERITANCE_OK')):(calls.includes('read_smoke_card')&&calls.includes('sum_fixture_numbers')&&capture.wire.some(w=>w.image_count>0)&&/red|红/i.test(result.final_text)&&/14/.test(result.final_text));result.passed=behaviorPassed&&capture.wire.every(w=>w.requested_model===model&&w.response_model===model&&w.temperature===0&&w.enable_thinking===false&&w.http_status===200);break;}await delay(1000);}
    if(!result.passed)result.error='Native output/tool/wire acceptance incomplete';
  }catch(e){result.error=String(e.message).replace(/http:\/\/127\.0\.0\.1:\d+\/[^\s]+/g,'[private-launch-url]').replace(/sk-[\w.-]+/g,'[redacted]');}
  finally{
    if(client&&session&&!result.passed)await client.cancel(session.sessionId).catch(()=>{});client?.close();
    if(child&&child.exitCode===null){try{process.kill(-child.pid,'SIGTERM');}catch{}await Promise.race([new Promise(r=>child.once('exit',r)),delay(5000)]);if(child.exitCode===null)try{process.kill(-child.pid,'SIGKILL');}catch{}}
    await capture.close();result.wire=capture.wire;result.finished_at=new Date().toISOString();
    // Launch logs contain a native bearer URL: store a scrubbed bounded tail only.
    writeFileSync(join(dir,'native-startup-redacted.log'),redactDshWebTokens(output.slice(-20000)).replace(/sk-[\w.-]+/g,'[redacted]'),{mode:0o600});
    if(snapshot)writeFileSync(join(dir,'native-follow.json'),JSON.stringify(snapshot)+'\n',{mode:0o600});
    writeFileSync(join(dir,'receipt.json'),JSON.stringify(result,null,2)+'\n',{mode:0o600});receipts.push(result);
    console.log(JSON.stringify({model,passed:result.passed,requests:capture.wire.length,receipt:join(dir,'receipt.json'),error:result.error??null}));
  }
}
writeFileSync(join(out,'summary.json'),JSON.stringify(receipts.map(r=>({model:r.model,passed:r.passed,error:r.error??null})),null,2)+'\n',{mode:0o600});
if(receipts.some(r=>!r.passed))process.exitCode=1;
