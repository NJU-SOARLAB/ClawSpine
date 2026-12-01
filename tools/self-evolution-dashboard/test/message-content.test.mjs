import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';

test('controller replies render readable tables and inert code without executable HTML or links',async()=>{
 const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.message-render-')),file=path.join(temp,'component.mjs');
 try{
  buildSync({entryPoints:[path.join(root,'src/message-content.jsx')],bundle:true,platform:'node',format:'esm',external:['react'],outfile:file});
  const {default:Pane}=await import(pathToFileURL(file));
  const text='**本轮进展**\n\n| 模型 | 结果 |\n| --- | --- |\n| Qwen | 2 / 3 |\n\n- 已完成核对\n- 等待回执\n\n```json\n{"status":"running","model":"Qwen"}\n```\n\n<script>alert(1)</script>\n[危险](javascript:alert) [来源](https://example.com/report)';
  const html=renderToStaticMarkup(React.createElement(Pane,{text}));
  assert.match(html,/<strong>本轮进展<\/strong>/);assert.match(html,/<th>模型<\/th>/);assert.match(html,/<td>2 \/ 3<\/td>/);assert.match(html,/<li>已完成核对<\/li>/);
  assert.match(html,/<details class="message-code">/);assert.match(html,/<dt>状态<\/dt><dd>运行中<\/dd>/);
  assert.doesNotMatch(html,/<script|href="javascript:/);assert.match(html,/&lt;script&gt;/);assert.match(html,/href="https:\/\/example.com\/report"/);
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
