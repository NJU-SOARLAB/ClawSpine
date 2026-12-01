import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {createTrialProxy} from './trial-proxy.mjs';

test('partial incoming request abort is recorded without an upstream call; next request and cleanup work',async()=>{
 let upstream=0,notify;const errorSeen=new Promise(resolve=>notify=resolve);
 const proxy=await createTrialProxy({model:'qwen3.8-flash',credential:'test-local',upstreamKey:'fake-only',instructions:'public',
  onInputError:entry=>notify(entry),fetchImpl:async()=>{upstream++;return new Response(JSON.stringify({model:'qwen3.8-flash',usage:{prompt_tokens:3,completion_tokens:1}}));}});
 try{
  const port=Number(new URL(proxy.baseURL).port);
  const client=net.connect(port,'127.0.0.1');await new Promise(resolve=>client.once('connect',resolve));
  client.write('POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer test-local\r\nContent-Length: 100000\r\n\r\n{"partial":');
  await new Promise(resolve=>setTimeout(resolve,30));client.destroy();
  let timer;const error=await Promise.race([errorSeen,new Promise((_,reject)=>timer=setTimeout(()=>reject(Error('input error not recorded')),2000))]).finally(()=>clearTimeout(timer));
  assert.equal(error.phase,'request_body');assert.equal(error.upstream_started,false);assert.equal(error.code,'ECONNRESET');assert.equal(error.received_bytes,11);
  assert.equal(upstream,0);assert.equal(proxy.wire.length,0);assert.equal(proxy.inputErrors.length,1);
  assert(!JSON.stringify(error).includes('partial'));assert(!JSON.stringify(error).includes('test-local'));
  const response=await fetch(proxy.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer test-local'},body:JSON.stringify({model:'qwen3.8-flash',temperature:0,enable_thinking:false,max_tokens:8192,messages:[{role:'user',content:'public'}]})});
  assert.equal(response.status,200);await response.text();assert.equal(upstream,1);assert.equal(proxy.wire.length,1);assert.equal(proxy.wire[0].usage.prompt_tokens,3);
 }finally{await proxy.close();}
});

test('cleanup during request upload cannot escape as an unhandled exception',async()=>{
 const proxy=await createTrialProxy({model:'qwen3.8-flash',credential:'test-local',upstreamKey:'fake-only',instructions:'public',fetchImpl:async()=>{throw Error('must not start');}});
 const client=net.connect(Number(new URL(proxy.baseURL).port),'127.0.0.1');await new Promise(r=>client.once('connect',r));client.on('error',()=>{});
 client.write('POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer test-local\r\nContent-Length: 100000\r\n\r\nx');
 await new Promise(r=>setTimeout(r,30));await proxy.close();client.destroy();assert.equal(proxy.wire.length,0);
});
