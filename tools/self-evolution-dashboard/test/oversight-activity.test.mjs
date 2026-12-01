import test from 'node:test';
import assert from 'node:assert/strict';
import {controllerConversation,controllerActivity} from '../src/controller-actions.mjs';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
const require=createRequire(import.meta.url);
const snapshot={tasks:[{id:'proposal-1',kind:'proposal',scope:'rxr/qwen',state:'done',updated_at:'2026-09-23T10:00:00Z',candidate_id:'candidate-1'},
 {id:'review-1',kind:'smoke',scope:'rxr/qwen',state:'done',updated_at:'2026-09-23T09:00:00Z'},
 {id:'eval-1',kind:'evaluate',scope:'rxr/qwen',state:'running',updated_at:'2026-09-23T11:00:00Z'}],
 dashboard:{status:'ready',sessions:[{id:'actual-proposal-session',task_id:'proposal-1',kind:'proposal',model:'gpt-6-astra',provider:'actual-provider',reasoning_effort:'high',status:'completed'},
 {id:'actual-review-session',task_id:'review-1',kind:'smoke_review',model:'gpt-6-astra',status:'completed'}]}};
test('empty user chat still exposes real controller work and session bindings separately',()=>{
 const value=controllerConversation(snapshot,'csrf',true);
 assert.deepEqual(value.messages,[]);assert.equal(value.thread_id,undefined);
 assert.equal(value.activity.total,3);assert.equal(value.activity.running,1);
 assert.equal(value.activity.items[0].id,'eval-1');
 assert.equal(value.activity.items[1].sessions[0].id,'actual-proposal-session');
 assert.equal(value.activity.items[2].sessions[0].kind,'smoke_review');
 assert.equal(value.automatic_monitoring,false);assert.equal(value.activity.read_only,true);
});
test('real user replies remain separate from automatic activity and preserve resume session',()=>{
 const value=controllerConversation({...snapshot,conversation:{session_id:'persistent-chat',messages:[{id:'m1',text:'status',status:'delivered',response:'actual answer',created_at:1,updated_at:2}]}},'csrf',true);
 assert.equal(value.thread_id,'persistent-chat');assert.equal(value.messages.length,2);
 assert.equal(value.messages[1].text,'actual answer');assert.equal(value.activity.total,3);
});
test('activity is bounded, ignores arbitrary session URLs and does not invent missing evidence',()=>{
 const result=controllerActivity({tasks:Array.from({length:80},(_,i)=>({id:String(i),kind:'proposal',state:'done'})),dashboard:{sessions:[{id:'a/b',task_id:'0',detail_url:'https://bad.example'}]}});
 assert.equal(result.items.length,60);assert.equal(result.truncated,true);
 const record=result.items.find(x=>x.id==='0');assert.equal(record.sessions[0].detail_url,'/api/codex/a%2Fb');
 assert.deepEqual(result.items.find(x=>x.id==='1').sessions,[]);
});
test('activity renders actual work separately with opt-in transcript access',async()=>{
 const out=await build({entryPoints:['src/oversight-activity.jsx'],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],logLevel:'silent'});
 const module={exports:{}};new Function('require','module','exports',out.outputFiles[0].text)(require,module,module.exports);
 const html=renderToStaticMarkup(React.createElement(module.exports.default,{activity:controllerActivity(snapshot)}));
 assert.match(html,/控制器活动与原生会话/);assert.match(html,/actual-proposal-session/);
 assert.match(html,/查看真实会话/);assert.match(html,/本页读取不调用模型/);
 assert.doesNotMatch(html,/正在读取已保存的会话/);
});
