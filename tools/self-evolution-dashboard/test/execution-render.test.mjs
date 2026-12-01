import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {buildExecutionProgress} from '../src/execution-progress.mjs';
import {derivePresentationRun} from '../src/run-presentation.mjs';
test('render clearly separates actual baseline and planned admission window, with authoritative primary CLI',async()=>{
  const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.execution-render-')),file=path.join(temp,'component.mjs');
  try{
    buildSync({entryPoints:[path.join(root,'src/execution-pane.jsx')],bundle:true,platform:'node',format:'esm',external:['react'],outfile:file});
    const {default:Pane}=await import(pathToFileURL(file));
    const run=derivePresentationRun({stage_id:'baseline',monitoring:{session_id:'stale-preflight-session'}},{review_id:'primary-review',session_id:'actual-baseline-session',stage:'baseline',status:'running',model:'gpt-6-astra',reasoning_effort:'ultra'},{});
    const execution=buildExecutionProgress(run,{b0:{planned:228,admitted:143,completed:138},not_run:85,holdout:{admitted:0,completed:0,planned:456}});
    const html=renderToStaticMarkup(React.createElement(Pane,{execution,monitoring:run.monitoring,elapsed:10.7}));
    assert.match(html,/data-stage="baseline" data-state="current"/);assert.match(html,/data-plan-stage="preflight" data-planned-now="true"/);
    assert.match(html,/实际执行进度/);assert.match(html,/仅计划，不是实际进度/);assert.match(html,/已完成 138 \/ 228 · 已准入 143 · 历史未执行 85/);
    assert.match(html,/不代表所有基础设施或 G1 已就绪/);assert.match(html,/actual-baseline-session/);assert(!html.includes('stale-preflight-session'));
    assert.match(html,/data-stage="evolution" data-state="planned"/);assert.match(html,/当前工程 CLI（Controller 记录）/);
    const late=renderToStaticMarkup(React.createElement(Pane,{execution,monitoring:run.monitoring,elapsed:50}));
    assert.match(late,/data-stage="baseline" data-state="current"/);assert.match(late,/data-plan-stage="holdout" data-planned-now="true"/);
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
