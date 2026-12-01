import test from 'node:test';import assert from 'node:assert/strict';
import {positionSelectedNode,layoutForest,lineageView,nodeScrollTarget} from '../src/lineage-tree.mjs';
test('selected node is inside desktop and mobile viewport after initial entry, switch, resize and re-entry',()=>{
 for(const width of [850,320,252])for(const selectedY of [24,664,984]){
  const zoom=.85,height=380,canvasHeight=1200;
  const box={clientWidth:width,clientHeight:height,clientLeft:1,clientTop:1,scrollWidth:Math.max(width,320*zoom),scrollHeight:canvasHeight*zoom,scrollLeft:0,scrollTop:0,getBoundingClientRect:()=>({left:45,top:200}),querySelector:()=>({getBoundingClientRect:()=>({left:46+20*zoom-box.scrollLeft,top:201+selectedY*zoom-box.scrollTop,width:280*zoom,height:112*zoom})})};
  for(const start of [0,400]){box.scrollTop=start;positionSelectedNode(box);const rect=box.querySelector().getBoundingClientRect();assert(rect.left>=46-.01);assert(rect.left+rect.width<=46+width+.01);assert(rect.top>=201-.01);assert(rect.top+rect.height<=201+height+.01);}
 }
});
test('default compact spine omits code/memory diagonals while API/all graph retains relationships',()=>{
 const candidates=[{candidate_id:'PROMPT',modern:true},{candidate_id:'CODE',modern:true},{candidate_id:'MEMORY',modern:true},{candidate_id:'CURRENT',modern:true,inheritance:[{from:'PROMPT',to:'CURRENT',kind:'explicit_prompt_mutation',component:'prompt'},{from:'CODE',to:'CURRENT',kind:'exact_reuse',component:'code'},{from:'MEMORY',to:'CURRENT',kind:'exact_reuse',component:'memory'}]}],m={counts:{versions:4},latest_cohort:{version_ids:['CURRENT']}};
 const v=lineageView(candidates,m),l=layoutForest(v.forest,{compact:true});assert.equal(v.all.edges.length,3);assert.equal(v.forest.edges.length,1);assert.equal(l.visible.length,2);assert(l.edges.every(e=>e.component==='prompt'));assert([...l.coordinates.values()].every(p=>p.x===20));
 const expanded=lineageView(candidates,m,{secondary:true});assert.equal(expanded.forest.edges.length,3);assert.equal(lineageView(candidates,m,{mode:'all'}).forest.nodes.length,4);
 const selected=l.coordinates.get(v.forest.nodes.find(n=>n.id==='CURRENT').key);const target=nodeScrollTarget(selected,{zoom:.85,viewportWidth:252,viewportHeight:280,canvasWidth:l.width,canvasHeight:l.height});assert(target.left>=0&&target.top>=0);
});
