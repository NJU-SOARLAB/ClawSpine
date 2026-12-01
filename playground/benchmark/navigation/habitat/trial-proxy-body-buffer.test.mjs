import test from 'node:test';import assert from 'node:assert/strict';import http from 'node:http';import {createHash}from'node:crypto';
import {createTrialProxy}from'./trial-proxy.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
function post(url,parts){return new Promise((resolve,reject)=>{const req=http.request(url,{method:'POST',headers:{authorization:'Bearer fixture', 'content-type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);(async()=>{for(const part of parts){if(!req.write(part))await new Promise(r=>req.once('drain',r));await new Promise(r=>setImmediate(r));}req.end();})().catch(reject);});}
function body(text){return JSON.stringify({model:'qwen3.8-flash',temperature:0,enable_thinking:false,max_tokens:8192,messages:[{role:'user',content:text}]});}
test('chunked large request forwards exact text/hash/byte length and preserves usage',async()=>{
 const sent=body('public '+ 'x'.repeat(8*1024*1024));let captured;const p=await createTrialProxy({model:'qwen3.8-flash',credential:'fixture',upstreamKey:'fake-only',instructions:'public',fetchImpl:async(_url,args)=>{captured=args.body;return Response.json({model:'qwen3.8-flash',usage:{prompt_tokens:3,completion_tokens:1}});}});
 try{const b=Buffer.from(sent),parts=[];for(let at=0;at<b.length;at+=16384)parts.push(b.subarray(at,at+16384));assert.equal(await post(p.baseURL+'/chat/completions',parts),200);assert.equal(captured,sent);assert.equal(p.wire[0].request_sha256,hash(sent));assert.equal(p.wire[0].request_bytes,b.length);assert.equal(p.wire[0].usage.prompt_tokens,3);assert(p.wire[0].candidate_instructions_present);}finally{await p.close();}
});
test('UTF8 split inside a multibyte codepoint survives stream boundaries exactly',async()=>{
 const text=body('public 门🚪'),b=Buffer.from(text),cut=b.indexOf(Buffer.from('门'))+1;let captured;const p=await createTrialProxy({model:'qwen3.8-flash',credential:'fixture',upstreamKey:'fake-only',instructions:'public',fetchImpl:async(_url,args)=>{captured=args.body;return Response.json({model:'qwen3.8-flash'});}});
 try{assert.equal(await post(p.baseURL+'/chat/completions',[b.subarray(0,cut),b.subarray(cut,cut+2),b.subarray(cut+2)]),200);assert.equal(captured,text);assert.equal(p.wire[0].request_sha256,hash(b));}finally{await p.close();}
});
test('oversized raw body is rejected before provider dispatch; exact 32MiB remains admitted',async()=>{
 let calls=0;const p=await createTrialProxy({model:'qwen3.8-flash',credential:'fixture',upstreamKey:'fake-only',instructions:'public',fetchImpl:async()=>{calls++;return Response.json({model:'qwen3.8-flash'});}});
 try{const prefix=body('public ');const exact=body('public '+'x'.repeat(32*1024*1024-Buffer.byteLength(prefix)));assert.equal(Buffer.byteLength(exact),32*1024*1024);assert.equal(await post(p.baseURL+'/chat/completions',[Buffer.from(exact)]),200);assert.equal(calls,1);assert.equal(await post(p.baseURL+'/chat/completions',[Buffer.from(exact+' ')]),413);assert.equal(calls,1);assert.equal(p.wire.length,1);}finally{await p.close();}
});
