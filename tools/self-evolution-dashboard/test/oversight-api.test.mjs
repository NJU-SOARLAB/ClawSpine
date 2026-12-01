import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createOversightApi} from '../src/oversight-api.mjs';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {messageId} from '../src/oversight-client.mjs';

test('LAN HTTP message IDs work without secure-context randomUUID',()=>{
 const id=messageId({getRandomValues:values=>values.fill(9)});
 assert.match(id,/^[A-Za-z0-9_-]{8,100}$/);
 assert.equal(messageId({randomUUID:()=> 'native-id'}),'native-id');
});

async function fixture(t){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'oversight-api-'));fs.mkdirSync(path.join(root,'control/oversight'),{recursive:true});fs.writeFileSync(path.join(root,'control/oversight/config.json'),JSON.stringify({socket_path:'/owned/agent.sock'}));
 const calls=[];const handler=createOversightApi(root,{transport:async(socket,method,params)=>{calls.push({socket,method,params});return method==='snapshot'?{model:'gpt-6-astra',effort:'low',messages:[],status:'idle'}:{id:params.id,delivery:'queued',accepted:true};}});
 const server=http.createServer(async(req,res)=>{if(!await handler(req,res,new URL(req.url,'http://local'))){res.writeHead(404);res.end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;
 t.after(()=>{server.closeAllConnections();server.close();fs.rmSync(root,{recursive:true,force:true});});return {url,calls};
}
test('same-origin chat writes only the bounded message API',async t=>{
 const {url,calls}=await fixture(t);const state=await(await fetch(url+'/api/oversight')).json();
 const response=await fetch(url+'/api/oversight/messages',{method:'POST',headers:{origin:url,'content-type':'application/json','x-oversight-token':state.csrf_token},body:JSON.stringify({id:'message_123',text:'请检查停滞'})});
 assert.equal(response.status,202);assert.equal((await response.json()).delivery,'queued');assert.deepEqual(calls.at(-1).params,{id:'message_123',text:'请检查停滞'});
});
test('foreign origin, missing token, oversized content and arbitrary control rejected before agent',async t=>{
 const {url,calls}=await fixture(t);const state=await(await fetch(url+'/api/oversight')).json();
 for(const headers of [{origin:'https://attacker.example','x-oversight-token':state.csrf_token},{origin:url}]){
  const response=await fetch(url+'/api/oversight/messages',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({id:'message_123',text:'test'})});assert.equal(response.status,403);
 }
 const headers={origin:url,'content-type':'application/json','x-oversight-token':state.csrf_token};
 const large=await fetch(url+'/api/oversight/messages',{method:'POST',headers,body:JSON.stringify({id:'message_123',text:'x'.repeat(10001)})});assert.equal(large.status,400);
 const unsafe=await fetch(url+'/api/oversight/control',{method:'POST',headers,body:JSON.stringify({action:'execute_shell',cmd:'ignored'})});assert.equal(unsafe.status,400);
 assert.equal(calls.length,1);
});
test('pause controls cannot become task or robot endpoints',async t=>{
 const {url,calls}=await fixture(t);const state=await(await fetch(url+'/api/oversight')).json();
 const response=await fetch(url+'/api/oversight/control',{method:'POST',headers:{origin:url,'content-type':'application/json','x-oversight-token':state.csrf_token},body:JSON.stringify({action:'pause'})});
 assert.equal(response.status,202);assert.deepEqual(calls.at(-1).params,{action:'pause'});
 assert.equal((await fetch(url+'/api/oversight/execute',{method:'POST'})).status,404);
});
