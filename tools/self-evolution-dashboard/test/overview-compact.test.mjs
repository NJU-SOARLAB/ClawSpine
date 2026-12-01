import test from 'node:test';import assert from 'node:assert/strict';
import {build} from 'esbuild';import {createRequire} from 'node:module';import React from 'react';import {renderToStaticMarkup} from 'react-dom/server';
const require=createRequire(import.meta.url);
async function component(){const out=await build({entryPoints:['src/execution-workflow.jsx'],bundle:true,write:false,platform:'node',format:'cjs',external:['react'],loader:{'.css':'empty'},logLevel:'silent'});const module={exports:{}};new Function('require','module','exports',out.outputFiles[0].text)(require,module,module.exports);return module.exports.default;}
const fixture=()=>({nodes:[['resource-preflight','completed'],['initial-smoke','completed'],['baseline','completed'],['research','completed'],['hypothesis','observed'],['candidate-smoke','blocked'],['dev','current'],['selection','waiting'],['decision','planned'],['ablation','not_configured'],['freeze','not_configured'],['holdout','not_configured'],['final-report','planned']].map(([id,state])=>({id,label:id,state,done:state==='completed'?2:0,planned:2,detail:'Evidence '+id,task_ids:[id+'-task']})),current_node_ids:['dev'],controller:{blocked:false}});
test('compact overview retains preparation and closeout as expandable content while exposing current problems',async()=>{
 const C=await component(),workflow=fixture(),html=renderToStaticMarkup(React.createElement(C,{workflow,compact:true}));
 assert.match(html,/<details class="execution-preparation-summary"><summary>/);assert.match(html,/<details class="execution-closeout-summary"><summary>/);assert.match(html,/<details class="execution-optional-summary"><summary>/);
 for(const node of workflow.nodes)assert.ok(html.includes(`data-stage="${node.id}"`));
 assert.match(html,/data-stage="candidate-smoke" data-state="blocked"/);assert.match(html,/data-stage="dev" data-state="current" data-current="true"/);
 assert.doesNotMatch(html,/execution-node-evidence is-open/);assert.match(html,/data-parallel-track="baseline"/);assert.match(html,/data-parallel-track="iteration"/);
});
test('unfinished preparation and active closeout remain expanded without a user click',async()=>{
 const C=await component(),workflow=fixture();workflow.nodes.find(n=>n.id==='initial-smoke').state='blocked';workflow.nodes.find(n=>n.id==='final-report').state='current';workflow.current_node_ids=['final-report'];
 const html=renderToStaticMarkup(React.createElement(C,{workflow,compact:true}));assert.doesNotMatch(html,/execution-preparation-summary|execution-closeout-summary/);assert.match(html,/data-stage="initial-smoke" data-state="blocked"/);assert.match(html,/data-stage="final-report" data-state="current" data-current="true"/);
});
