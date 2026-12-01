import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';

test('baseline history panel retains bound initial passes while later candidate smoke fails',async()=>{
  const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.smoke-render-')),file=path.join(temp,'component.mjs');
  try{
    buildSync({entryPoints:[path.join(root,'src/current-smoke.jsx')],bundle:true,platform:'node',format:'esm',external:['react'],outfile:file});
    const {default:Pane}=await import(pathToFileURL(file));
    const base={scope:'r2r/q',model:'q',candidate_id:'r2r-base',task_id:'initial-r2r',state:'passed',summary:'初始画面检查通过',updated_at:'2026-09-25T00:00:00Z'};
    const base2={...base,scope:'rxr/q',candidate_id:'rxr-base',task_id:'initial-rxr'};
    const failed={...base,candidate_id:'r2r-c3',task_id:'candidate-c3',state:'failed',summary:'候选画面证据不足',updated_at:'2026-09-26T00:00:00Z'};
    const checks=[base,base2,failed];
    const execution={workflow:{baseline_bindings:[base,base2].map(row=>({...row,check:row})),nodes:[{id:'candidate-smoke',candidate_ids:['r2r-c3']}]}};
    const html=renderToStaticMarkup(React.createElement(Pane,{checks,execution}));
    const [initial,history]=html.split('<details class="smoke-history">');
    assert.match(initial,/data-initial-smoke-summary="true">2 \/ 2 通过/);
    assert.match(initial,/data-smoke-candidate="r2r-base" data-smoke-state="passed"/);
    assert.doesNotMatch(initial,/r2r-c3|候选画面证据不足/);
    assert.match(history,/全部冒烟历史 · 3 条/);
    assert.match(history,/data-smoke-candidate="r2r-c3" data-smoke-state="failed"/);
    assert.match(history,/候选版本冒烟/);
    for(const check of checks)assert.ok(history.includes(check.task_id));
    const legacy=renderToStaticMarkup(React.createElement(Pane,{checks}));
    assert.match(legacy,/历史快照未提供初始基线绑定/);
    assert.doesNotMatch(legacy,/data-initial-smoke-summary|基线前冒烟测试/);
    assert.match(legacy,/r2r-c3/);
  }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
