import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import React from 'react';import {renderToStaticMarkup} from 'react-dom/server';import {buildSync} from 'esbuild';import {pathToFileURL} from 'node:url';
const dir=fs.mkdtempSync(path.join(process.cwd(),'.delivery-render-')),output=path.join(dir,'pane.mjs');
buildSync({entryPoints:['src/evolution-progress.jsx'],bundle:true,platform:'node',format:'esm',external:['react'],outfile:output});
const {default:Pane}=await import(pathToFileURL(output));
const render=s=>renderToStaticMarkup(React.createElement(Pane,{snapshot:s}));
try{
 test('final report follows actual delivery evidence and preserves independent sync state',()=>{
  const s={evolution:{phase:'final-report',activity:'completed',adopted_count:0},progress:{},sync:{status:'not_configured'},dashboard:{report_delivery:{completed:true,source:'/campaign/reports/campaign-summary.json',generated_at:'2026-09-23T15:00:00Z'}}};
  const ready=render(s);assert.ok(ready.includes('汇总已完成'));assert.ok(ready.includes('campaign-summary.json'));assert.ok(ready.includes('not_configured'));assert.ok(!ready.includes('尚无专门绑定回执'));
  s.dashboard.report_delivery={completed:false,reason:'运行中汇总，尚未收尾'};
  const pending=render(s);assert.ok(pending.includes('运行中汇总，尚未收尾'));assert.ok(!pending.includes('汇总已完成'));
 });
 test('absent optional provisional and ordinal values never render undefined',()=>{
  const html=render({progress:{},evolution:{phase:'evolution',current:{candidate_id:'child',models:[],sources:[]}}});
  assert.ok(!html.includes('undefined'));assert.ok(!html.includes('较新初步有效'));assert.ok(!html.includes('假设序号'));
 });
}finally{fs.rmSync(dir,{recursive:true,force:true});}
