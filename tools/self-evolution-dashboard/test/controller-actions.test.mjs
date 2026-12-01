import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createControllerActions,controllerConversation,controllerLiveMessages} from '../src/controller-actions.mjs';
test('automatic recovery handoff is a system event rather than an invented operator message',()=>{
 const value=controllerConversation({conversation:{messages:[{id:'recovery-message',task_id:'t-recovery-message',origin:'controller_recovery',text:'private scoped handoff',created_at:1,status:'queued'}]}} ,'csrf',true);
 assert.equal(value.messages[0].role,'system');
 assert.equal(value.messages[0].origin,'controller_recovery');
 assert.match(value.messages[0].text,/自动恢复/);
 assert.doesNotMatch(JSON.stringify(value),/private scoped handoff/);
});
test('explicit chat POST uses argv, preserves text and never invokes a model on GET',async()=>{
 const calls=[],bridge=createControllerActions({root:'/run',packageRoot:'/repo/tools/dashboard',python:'/python',execute:async(...args)=>{calls.push(args);return {stdout:JSON.stringify({id:'receipt',created_at:1,status:'queued'})};}});
 const server=http.createServer(async(req,res)=>{const url=new URL(req.url,'http://local');if(await bridge.handle(req,res,url))return;res.end('read');});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const base='http://127.0.0.1:'+server.address().port;
 try{
  await fetch(base+'/api/oversight');assert.equal(calls.length,0);
  assert.equal((await fetch(base+'/api/oversight/messages',{method:'POST',body:'{}'})).status,403);
  const text='literal $(echo wrong) `secret` 中文';const response=await fetch(base+'/api/oversight/messages',{method:'POST',headers:{'X-Oversight-Token':bridge.csrf},body:JSON.stringify({id:'receipt',text})});
  assert.equal(response.status,202);assert.equal(calls.length,1);assert.equal(calls[0][1].at(-1),text);assert.equal(calls[0][2].shell,undefined);
  assert.equal(calls[0][1][calls[0][1].indexOf('--mode')+1],'steer');
  for(const mode of ['side','queue']){
   const r=await fetch(base+'/api/oversight/messages',{method:'POST',headers:{'X-Oversight-Token':bridge.csrf},body:JSON.stringify({id:mode,text,mode})});
   assert.equal(r.status,202);assert.equal((await r.json()).mode,mode);assert.equal(calls.at(-1)[1][calls.at(-1)[1].indexOf('--mode')+1],mode);
  }
  const invalid=await fetch(base+'/api/oversight/messages',{method:'POST',headers:{'X-Oversight-Token':bridge.csrf},body:JSON.stringify({id:'x',text,mode:'unknown'})});
  assert.equal(invalid.status,400);assert.equal(calls.length,3);
 }finally{await new Promise(r=>server.close(r));}
});
test('side talk keeps its mode and cannot mark the owner busy; usage takes one bound cumulative checkpoint',()=>{
 const snapshot={native_controller:{current_session_id:'owner',status:'waiting'},conversation:{messages:[{id:'side',mode:'side',status:'sending',text:'what now?',created_at:1}]},integrity:{passive_monitor:{live:{sources:[{session_id:'other',total_token_usage:{total_tokens:999}},{session_id:'owner',total_token_usage:{total_tokens:42,input_tokens:30,output_tokens:12},latest_checkpoint_at:'2026-09-26T00:00:00Z'}]}}},dashboard:{usage_timeline:[{session_id:'owner',input_tokens:500,output_tokens:100}]}};
 const value=controllerConversation(snapshot,'csrf',true);
 assert.equal(value.status,'needs_planning');assert.equal(value.messages[0].mode,'side');assert.equal(value.default_message_mode,'steer');assert.equal(value.usage.total_tokens,42);assert.equal(value.usage_scope,'current_session_cumulative');
});

test('GPU policy edits require CSRF, valid integers and a current revision; GET stays read-only',async()=>{
 const calls=[],bridge=createControllerActions({root:'/run',packageRoot:'/repo/tools/dashboard',python:'/python',execute:async(...args)=>{calls.push(args);return {stdout:JSON.stringify({max_gpus:0,status:'pending'})};}});
 const server=http.createServer(async(req,res)=>{if(await bridge.handle(req,res,new URL(req.url,'http://local')))return;res.end('read');});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+server.address().port;
 try{
  await fetch(base+'/api/resource-policy');assert.equal(calls.length,0);
  assert.equal((await fetch(base+'/api/resource-policy',{method:'POST',body:'{}'})).status,403);
  const revision='a'.repeat(64),send=value=>fetch(base+'/api/resource-policy',{method:'POST',headers:{'X-Oversight-Token':bridge.csrf},body:JSON.stringify(value)});
  assert.equal((await send({max_gpus:1.5,expected_revision:revision})).status,400);
  assert.equal((await send({max_gpus:0,expected_revision:revision})).status,200);
  assert.equal(calls.length,1);assert.equal(calls[0][1][1],'tools.self_evolution.resource_policy');assert.equal(calls[0][1].at(-1),'dashboard_user');
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('chat receipt displays pending and actual answer without pretending to steer a running turn',()=>{
 const value=controllerConversation({run:{status:'finished'},conversation:{session_id:'same',messages:[{id:'a',text:'question',status:'delivered',response:'actual reply',created_at:1,updated_at:2},{id:'b',text:'followup',status:'queued',created_at:3,updated_at:3}]}} ,'csrf');
 assert.equal(value.mode,'controller_live');assert.equal(value.messages[1].text,'actual reply');assert.equal(value.messages[2].delivery,'queued');assert.equal(value.thread_id,'same');assert.equal(value.automatic_monitoring,false);
});

test('live controller progress includes only public messages from the bound active turn',()=>{
 const snapshot={native_controller:{active_turn_task_id:'turn',current_session_id:'sid'},tasks:[{id:'turn',state:'running',updated_at:'2026-09-26T00:10:00Z'}]};
 const detail={id:'sid',items:[{role:'assistant',type:'message',at:'2026-09-26T00:00:00Z',text:'old'},{role:'assistant',type:'message',at:'2026-09-26T00:11:00Z',text:'public'},{role:'tool',type:'message',at:'2026-09-26T00:11:00Z',text:'machine'},{role:'assistant',type:'message',channel:'analysis',at:'2026-09-26T00:11:00Z',text:'private'}]};
 assert.deepEqual(controllerLiveMessages(snapshot,detail).map(m=>m.text),['public']);
 assert.deepEqual(controllerLiveMessages(snapshot,{...detail,id:'other'}),[]);
 assert.deepEqual(controllerLiveMessages({...snapshot,tasks:[{...snapshot.tasks[0],state:'done'}]},detail),[]);
});
