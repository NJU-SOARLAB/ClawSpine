import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL,fileURLToPath} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
test('new preregistered candidates with structured rules and pending comparisons render without crashing',async()=>{
 const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.lineage-render-')),file=path.join(temp,'component.mjs');
 try{
  buildSync({entryPoints:[path.join(root,'src/lineage-pane.jsx')],bundle:true,platform:'node',format:'esm',external:['react','react-dom','zustand','use-sync-external-store'],outfile:file});
  const {Candidate:Pane}=await import(pathToFileURL(file));
  const candidate={candidate_id:'P3-execution-terminal',parent_candidate_id:'B0-local-v1',cohort:'development_authoring',decision:'frozen_pending_development',acceptance_rule:{complete_matched_coverage:'all paired outcomes',per_model:'both models',strict_improvement:'success improvement',decision:'no promotion yet'},per_model:[{model:'qwen3.8-flash'}],prompt:{verified:true,length_source:'frozen_prompt_bytes'},hypothesis:'Actual proposal'};
  const html=renderToStaticMarkup(React.createElement(Pane,{candidate}));
  assert.ok(html.includes('完整配对覆盖'));assert.ok(html.includes('all paired outcomes'));assert.ok(html.includes('等待开发对照'));assert.ok(html.includes('冻结提示词文件'));
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
