import {controllerWaitState} from './controller-wait.mjs';
/** Narrow explicit-user action bridge; GET and page refresh never launch work. */
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import fs from 'node:fs';
export function controllerConnected(root){
 try{const s=JSON.parse(fs.readFileSync(path.join(root,'controller-service.json'),'utf8'));if(!s.active)return false;
  const raw=fs.readFileSync(`/proc/${Number(s.pid)}/stat`,'utf8'),fields=raw.slice(raw.lastIndexOf(')')+2).trim().split(/\s+/);
  return fields[0]!=='Z'&&Number(fields[19])===s.start_ticks;
 }catch{return false;}
}
export function controllerHeartbeat(root){
 try{const value=JSON.parse(fs.readFileSync(path.join(root,'controller-service.json'),'utf8'));const at=Date.parse(value.heartbeat_at);
  return {at:value.heartbeat_at||null,age_seconds:Number.isFinite(at)?Math.max(0,(Date.now()-at)/1000):null};
 }catch{return {at:null,age_seconds:null};}
}
const exec=async(...args)=>{const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');return promisify(execFile)(...args);};
export function createControllerActions({root,packageRoot,execute=exec,python=process.env.SELF_EVOLUTION_PYTHON||'/home/user/miniforge3/bin/python3'}){
 const csrf=randomBytes(24).toString('hex');
 let binding;try{binding=JSON.parse(fs.readFileSync(path.join(root,'evolution.json'),'utf8')).controller_command;}catch{}
 const cwd=binding?.cwd||path.resolve(packageRoot,'../..');python=binding?.python||python;
 async function command(args,module='tools.self_evolution'){
  try{let current;try{current=JSON.parse(fs.readFileSync(path.join(root,'evolution.json'),'utf8')).controller_command;}catch{}
   const {stdout}=await execute(current?.python||python,['-m',module,'--root',root,...args],{cwd:current?.cwd||cwd,timeout:30000,maxBuffer:1024*1024});return JSON.parse(stdout.trim());}
  catch(error){let receipt;try{receipt=JSON.parse(error.stdout);}catch{}throw Object.assign(new Error(receipt?.error||'Controller 请求未提交：'+String(error.stderr||error.message).slice(0,500)),{status:receipt?.status||503});}
 }
 async function body(req){let bytes=0,text='';for await(const part of req){bytes+=part.length;if(bytes>65536)throw Object.assign(new Error('消息过长'),{status:413});text+=part;}try{return JSON.parse(text);}catch{throw Object.assign(new Error('请求必须是JSON'),{status:400});}}
 async function handle(req,res,url){
  if(!['/api/oversight/messages','/api/oversight/control','/api/resource-policy'].includes(url.pathname)||req.method!=='POST')return false;
  const send=(status,data)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});res.end(JSON.stringify(data));};
  try{
   if(req.headers['x-oversight-token']!==csrf)throw Object.assign(new Error('页面令牌过期，请刷新后重试'),{status:403});
   const value=await body(req);
   if(url.pathname==='/api/resource-policy'){
    if(!Number.isSafeInteger(value.max_gpus)||value.max_gpus<0||typeof value.expected_revision!=='string'||! /^[a-f0-9]{64}$/.test(value.expected_revision))throw Object.assign(new Error('请填写非负整数上限，并使用当前配置版本'),{status:400});
    send(200,await command(['set','--max-gpus',String(value.max_gpus),'--expected-revision',value.expected_revision,'--source','dashboard_user'],'tools.self_evolution.resource_policy'));
   }else if(url.pathname.endsWith('/messages')){
    if(typeof value.id!=='string'||typeof value.text!=='string'||!value.text.trim())throw Object.assign(new Error('缺少消息ID或正文'),{status:400});
    const mode=value.mode||'steer';
    if(!['steer','side','queue'].includes(mode))throw Object.assign(new Error('未知消息模式'),{status:400});
    if(value.side_thread_id!==undefined&&(mode!=='side'||!/^[-a-zA-Z0-9_]{1,100}$/.test(value.side_thread_id)))throw Object.assign(new Error('侧聊标识无效'),{status:400});
    const message=await command(['conversation','send','--id',value.id,'--mode',mode,'--text',value.text,...(value.side_thread_id?['--side-thread-id',value.side_thread_id]:[])]);
    send(202,{...message,mode:message.mode||mode,role:'user',at:new Date(message.created_at*1000).toISOString(),delivery:message.status==='queued'?'queued':message.status});
   }else{
    if(value.action!=='stop_reply')throw Object.assign(new Error('未知控制操作'),{status:400});
    if(value.task_id!==undefined&&!/^t-[a-zA-Z0-9_-]+$/.test(value.task_id))throw Object.assign(new Error('任务标识无效'),{status:400});
    send(202,await command(['conversation','cancel',...(value.task_id?['--task',value.task_id]:[])]));
   }
  }catch(error){send(error.status||500,{error:error.message});}
  return true;
 }
 return {csrf,handle,command};
}

export function controllerActivity(snapshot){
 const sessions=snapshot.dashboard?.sessions||[];
 const items=(snapshot.tasks||[]).filter(t=>t.kind!=='conversation').map(t=>({
  id:t.id,kind:t.kind,scope:t.scope,candidate_id:t.candidate_id,status:t.state,
  at:t.updated_at,blocked_reason:t.blocked_reason||null,failure:t.failure?.message||null,
  sessions:sessions.filter(s=>s.task_id===t.id).map(s=>({id:s.id,kind:s.kind,model:s.model,
   provider:s.provider,effort:s.reasoning_effort||s.effort,status:s.status,
   started_at:s.started_at,ended_at:s.ended_at,detail_url:'/api/codex/'+encodeURIComponent(s.id)})),
 })).sort((a,b)=>String(b.at||'').localeCompare(String(a.at||''))||a.id.localeCompare(b.id));
 return {source:'controller task and native session receipts',read_only:true,total:items.length,
  running:items.filter(t=>t.status==='running').length,items:items.slice(0,60),
  truncated:items.length>60,projection_status:snapshot.dashboard?.status||'unavailable'};
}

export function controllerLiveMessages(snapshot,detail){
 const owner=snapshot.native_controller,task=(snapshot.tasks||[]).find(t=>t.id===owner?.active_turn_task_id);
 const start=typeof task?.updated_at==='number'?task.updated_at*1000:Date.parse(task?.updated_at);
 if(task?.state!=='running'||detail?.id!==owner?.current_session_id||!Number.isFinite(start))return [];
 return (detail.items||[]).filter(item=>item.role==='assistant'&&item.type==='message'&&item.channel!=='analysis'&&Date.parse(item.at)>=start).slice(-6)
  .map((item,index)=>({id:`${task.id}:progress:${item.at}:${index}`,role:'assistant',text:item.text,attachments:item.attachments||[],at:item.at,status:'streaming',source:'controller_activity',session_id:detail.id}));
}

export function controllerConversation(snapshot,csrf,connected=snapshot.conversation?.service_connected){
 const conversation=snapshot.conversation||{messages:[]};const rows=conversation.messages||[];
 const owner=conversation.controller||snapshot.native_controller||null;
 const execution=owner?.execution||owner?.execution_model||conversation.execution_model||{};
 const stamp=value=>{const date=typeof value==='number'?new Date(value*1000):new Date(value);return Number.isFinite(date.valueOf())?date.toISOString():null;};
 const checkpoint=snapshot.integrity?.passive_monitor?.live?.sources?.find(row=>row.session_id===owner?.current_session_id);
 const usage=checkpoint?.total_token_usage||undefined;
 const active=rows.find(r=>r.status==='sending'&&r.mode!=='side'),last=rows.at(-1);const messages=[];
 for(const row of rows){
  messages.push({id:row.id,task_id:row.task_id,role:row.origin==='controller_recovery'?'system':'user',text:row.origin==='controller_recovery'?'自动恢复交接已登记；具体范围和处理结果见恢复记录。':row.text,at:stamp(row.created_at),delivery:row.status==='error'&&row.failure?.message==='operator_cancel_reply'?'interrupted':row.status,session_id:row.session_id,mode:row.mode||'queue',origin:row.origin,side_thread_id:row.side_thread_id,side_parent_session_id:row.side_parent_session_id});
  if(row.response)messages.push({id:row.id+':reply',role:'assistant',text:row.response,at:stamp(row.updated_at),status:row.status==='sending'?'streaming':'completed',session_id:row.session_id,mode:row.mode||'queue',side_thread_id:row.side_thread_id,side_parent_session_id:row.side_parent_session_id});
  if(row.status==='error')messages.push({id:row.id+':error',role:'system',text:row.failure?.message==='operator_cancel_reply'?(row.mode==='side'?'这条侧聊回复已停止。':'上一条回复已由引导消息中断，负责人继续处理新消息。'):row.failure?.message||'执行中断，未返回完整回复',at:stamp(row.updated_at),status:'failed',mode:row.mode||'queue',side_thread_id:row.side_thread_id});
 }
 const waitStatus=controllerWaitState(owner||{},snapshot.tasks||[]);
 const ownerTask=(snapshot.tasks||[]).find(task=>task.id===owner?.active_turn_task_id);
 const ownerRunning=ownerTask?.state==='running'||(!ownerTask&&owner?.status==='running');
 const status=connected===false?'offline':waitStatus.kind==='needs_attention'?'needs_attention':owner?.status==='blocked'?'blocked':active||ownerRunning?'running':rows.some(r=>r.status==='queued'&&r.mode!=='side')||ownerTask?.state==='ready'||owner?.status==='queued'?'queued':waitStatus.kind==='needs_planning'?'needs_planning':owner?.status==='waiting'?'waiting':'idle';
 return {mode:'controller_live',read_only:false,service_connected:connected,status,wait_status:waitStatus,model:execution.model||last?.execution_model?.model||null,effort:execution.reasoning_effort||last?.execution_model?.reasoning_effort||null,
  provider:execution.provider||execution.model_provider||last?.execution_model?.provider||null,profile:execution.profile||null,
  csrf_token:csrf,controller_id:conversation.controller_id||owner?.controller_id||null,controller:owner,thread_id:owner?.current_session_id||conversation.session_id,messages,session_history:owner?.session_history||[],previous_session_ids:owner?.previous_session_ids||[],activity:controllerActivity(snapshot),has_older:false,automatic_monitoring:false,paused:false,rounds:0,usage,usage_scope:'current_session_cumulative',usage_observed_at:checkpoint?.latest_checkpoint_at||null,context_compaction_threshold:execution.context_compaction_threshold||owner?.context_compaction_threshold||null,
  heartbeat_at:snapshot.controller_health?.at||snapshot.generated_at,memory:owner?.last_handoff?.reason||'尚无负责人交接记录；当前执行进展保存在原生会话中。',memory_updated_at:stamp(owner?.last_handoff?.recorded_at),
  actions:(snapshot.tasks||[]).filter(t=>['running','ready'].includes(t.state)).map(t=>({id:t.id,title:t.kind+' · '+t.id,status:t.state==='ready'?'queued':t.state,task_kind:t.kind,created_at:t.updated_at,summary:t.blocked_reason||'由 controller 执行',completion_check:'返回真实执行结果',review_id:t.id})),
  queue_note:'引导打断当前回复并接续同一负责人；排队等待当前回复结束；侧聊继承负责人上下文并支持连续追问，不打断主任务。',message_modes:['steer','side','queue'],default_message_mode:'steer'};
}
