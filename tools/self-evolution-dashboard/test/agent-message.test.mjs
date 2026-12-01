import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
test('shared agent messages display images, fold long task contracts and summarize tools',async()=>{
 const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.agent-message-'));
 try{
  const outfile=path.join(temp,'message.mjs');buildSync({entryPoints:[path.join(root,'src/agent-message.jsx')],bundle:true,format:'esm',platform:'node',external:['react'],outfile});
  const {default:Message,coalesceToolMessages}=await import(pathToFileURL(outfile));const render=message=>renderToStaticMarkup(React.createElement(Message,{message}));
  const task=render({role:'user',text:'检查前后画面。'.repeat(200)+'最终只输出JSON：{"smoke_review":{}}',attachments:[{id:'a',url:'/api/media/a',type:'image',name:'执行前画面',status:'available'}]});
  assert.match(task,/<img[^>]+src="\/api\/media\/a"/);assert.match(task,/展开完整任务说明/);assert.match(task,/要求的输出格式/);
  const tool=render({role:'tool',tool_name:'exec_command',arguments:{cmd:'python inspect.py',description:'检查执行回执'},output:{exit_code:0,summary:'3 条已核验'},status:'completed'});
  assert.match(tool,/<details class="agent-tool">/);assert.match(tool,/执行命令/);assert.match(tool,/检查执行回执/);assert.match(tool,/返回结果/);assert.doesNotMatch(tool,/<details[^>]+open/);
  const chat=render({role:'assistant',mode:'side',text:'**已停止**\n\n| 任务 | 状态 |\n| --- | --- |\n| 旧轮 | stopped |'});assert.match(chat,/Codex · 旁聊咨询/);assert.match(chat,/<th>任务<\/th>/);assert.match(chat,/<strong>已停止<\/strong>/);
  const merged=coalesceToolMessages([{role:'tool',call_id:'a',tool_phase:'call',tool_name:'functions.exec',arguments:'text(await tools.exec_command({cmd:"cat receipt.json"}));'},{role:'tool',call_id:'a',tool_phase:'result',output:{summary:'已核对'},status:'completed'}]);
  assert.equal(merged.length,1);assert.deepEqual(merged[0].output,{summary:'已核对'});assert.match(render(merged[0]),/执行命令/);assert.match(render(merged[0]),/cat receipt.json/);
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
