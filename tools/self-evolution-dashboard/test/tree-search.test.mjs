import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {buildSync} from 'esbuild';
import {resourceCapacity,treeSearchSummary} from '../src/tree-search-state.mjs';
import {lineageView} from '../src/lineage-tree.mjs';
import {uiSnapshot} from '../src/self-evolution-v2-server.mjs';

test('GPU allocations remain distinct from active episodes and provider gates',()=>{
 const value=resourceCapacity({resource_policy:{max_gpus:1},resources:{registry_status:'connected'},workers:[{status:'RUNNING',gpus:2},{status:'PENDING',gpus:4},{status:'UNKNOWN',gpus:1}],infra:{active_episodes:128,queued:40,resources:{gpu:{in_use:7,limit:16}}}});
 assert.equal(value.allocated,2);assert.equal(value.pending,4);assert.equal(value.activeEpisodes,128);assert.equal(value.shrinking,true);assert.equal(value.unknown,1);
 assert.equal(resourceCapacity({infra:{active_episodes:128}}).allocated,null);
 assert.equal(resourceCapacity({resources:{registry_status:'connected'},workers:[{status:'RUNNING'}]}).allocated,null);
 const authoritative=resourceCapacity({resources:{registry_status:'connected'},workers:[{status:'RUNNING',gpus:64}],infra:{allocated_gpus:null,pending_gpus:1,active_episodes:128}});
 assert.equal(authoritative.allocated,null);assert.equal(authoritative.pending,1);
 assert.equal(resourceCapacity({infra:{allocated_gpus:2,active_episodes:128}}).allocated,2);
});
test('tree focus never changes champion or frontier and sibling edges remain',()=>{
 const tree={enabled:true,champion_id:'B1',frontier:[{candidate_id:'B2',state:'measuring'}],proposals:[]};
 const candidates=[{candidate_id:'B0'},{candidate_id:'B1',parent_candidate_id:'B0'},{candidate_id:'B2',parent_candidate_id:'B0'}];
 const view=lineageView(candidates,null,{mode:'all',selected:'B0',treeSearch:tree});
 assert.equal(view.forest.edges.length,2);assert.equal(view.roles.get('B1'),'champion');assert.equal(view.roles.get('B2'),'frontier');assert.equal(view.selected,'B0');
 assert.equal(treeSearchSummary(tree).champion,'B1');
 const ui=uiSnapshot({tree_search:tree,dashboard:{},resource_policy:{max_gpus:16}},'overview');
 assert.equal(ui.tree_search.champion_id,'B1');assert.equal(ui.resource_policy.max_gpus,16);
});
test('compact tree and capacity render real counts and unknown allocations',async()=>{
 const root=path.dirname(path.dirname(fileURLToPath(import.meta.url))),temp=fs.mkdtempSync(path.join(root,'.tree-search-test-'));
 try{
  for(const name of ['tree-search-pane','resource-capacity-pane'])buildSync({entryPoints:[path.join(root,`src/${name}.jsx`)],bundle:true,platform:'node',format:'esm',external:['react','react-dom'],loader:{'.css':'empty'},outfile:path.join(temp,name+'.mjs')});
  const {default:Tree}=await import(pathToFileURL(path.join(temp,'tree-search-pane.mjs')));
  const {default:Resource}=await import(pathToFileURL(path.join(temp,'resource-capacity-pane.mjs')));
  const html=renderToStaticMarkup(React.createElement(Tree,{tree:{enabled:true,champion_id:'B1',frontier:[{candidate_id:'B2',state:'measuring'}],proposals:[{id:'p1',title:'Distinct mechanism',state:'deferred',disposition_reason:'Await evidence'}]}}));
  assert.match(html,/B1/);assert.match(html,/B2/);assert.match(html,/Await evidence/);
  const capacity=renderToStaticMarkup(React.createElement(Resource,{snapshot:{resource_policy:{max_gpus:16},infra:{active_episodes:128}}}));
  assert.match(capacity,/已分配 GPU<\/span><strong>—/);assert.match(capacity,/执行中任务<\/span><strong>128/);
 }finally{fs.rmSync(temp,{recursive:true,force:true});}
});
