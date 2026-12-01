import {entriesOf,safeText} from './lineage-data.mjs';
export function sourceKind(c){
 const id=safeText(c?.candidate_id,'');
 if(c?.cohort==='local_frozen_baseline'||id==='B0')return 'baseline';
 if(/^G1|^EQA|^M2|ovon-native/.test(id)||c?.cohort==='supplemental_condition')return 'diagnostic';
 return 'hypothesis';
}
export function buildForest(candidates){
 const nodes=entriesOf(candidates,['candidate_id']).map((e,i)=>({...e,id:safeText(e.value?.candidate_id,`未知记录 ${i+1}`),kind:sourceKind(e.value),warnings:[],depth:0}));
 const byId=new Map();for(const n of nodes){if(byId.has(n.id))n.warnings.push('重复候选 ID');else byId.set(n.id,n);}
 for(const n of nodes)if(n.value?.cohort&&!['development_authoring','v2_candidate_evaluation','local_frozen_baseline','local_frozen_selection','supplemental_condition','modern_version'].includes(n.value.cohort))n.warnings.push('未知 cohort 类型；保留原记录');
 const edges=[];
 for(const n of nodes){const p=n.value?.parent_candidate_id;if(!p)continue;
  const parent=byId.get(p);if(!parent){n.warnings.push('缺失父节点：'+safeText(p));continue;}
  edges.push({from:parent.key,to:n.key,raw_parent:p});
  const seen=new Set([n.id]);let a=parent;
  while(a){if(seen.has(a.id)){n.warnings.push('父关系存在循环；原边保留');break;}seen.add(a.id);n.depth++;a=byId.get(a.value?.parent_candidate_id);}
 }
 for(const n of nodes)for(const relation of n.value?.inheritance||[]){const parent=byId.get(relation.from);if(parent)edges.push({...relation,from:parent.key,to:n.key,derived:true});else n.warnings.push('组件来源节点缺失：'+relation.from);}
 return {nodes,edges};
}

// UI projection only: raw edges and records remain untouched in buildForest.
export function layoutForest(forest,{expanded=false,diagnostics=false,compact=false,secondary=false}={}){
 const visible=forest.nodes.filter(n=>n.warnings.length||n.kind==='hypothesis'||(n.kind==='baseline'&&(expanded||n.id==='B0'))||(n.kind==='diagnostic'&&diagnostics));
 const all=new Map(forest.nodes.map(n=>[n.key,n])), shown=new Set(visible.map(n=>n.key));
 const primary=primaryRelations(forest),incoming=new Map(primary.map(e=>[e.to,e.from]));const parents=new Map(), paths=new Map(), omitted=[];
 for(const n of visible){let p=incoming.get(n.key);const seen=new Set([n.key]),path=[];
  while(p!==undefined&&!seen.has(p)){seen.add(p);path.push(p);if(shown.has(p)){parents.set(n.key,p);break;}p=incoming.get(p);}
  paths.set(n.key,path);
 }
 // Cut only the layout edge that closes a cycle; expose the retained raw relation.
 for(const n of visible){const seen=new Set([n.key]);let p=parents.get(n.key);
  while(p!==undefined){if(seen.has(p)){omitted.push({to:n.key,from:parents.get(n.key),reason:'循环关系仅在详情保留，不绘制误导连线'});parents.delete(n.key);break;}seen.add(p);p=parents.get(p);}
 }
 const children=new Map(visible.map(n=>[n.key,[]]));for(const n of visible)if(parents.has(n.key))children.get(parents.get(n.key)).push(n.key);
 const nodeWidth=280,nodeHeight=112,column=460,row=148,coordinates=new Map(),groups=[];
 let cursor=54;
 function place(key,depth){const kids=children.get(key);let y;if(kids.length){const ys=kids.map(k=>place(k,depth+1));y=(ys[0]+ys.at(-1))/2;}else{y=cursor;cursor+=row;}coordinates.set(key,{x:30+depth*column,y});return y;}
 for(const root of visible.filter(n=>!parents.has(n.key))){const top=cursor-34;place(root.key,0);groups.push({root:root.id,top,bottom:cursor-16});cursor+=58;}
 if(compact){let y=24;for(const n of [...visible].sort((a,b)=>coordinates.get(a.key).x-coordinates.get(b.key).x)){coordinates.set(n.key,{x:20,y});y+=160;}cursor=y+16;groups.length=0;}
 const edges=[];for(const n of visible){const parent=parents.get(n.key);if(parent===undefined)continue;const a=coordinates.get(parent),b=coordinates.get(n.key),x=a.x+nodeWidth,channel=x+90;
  edges.push({...primary.find(e=>e.from===parent&&e.to===n.key),from:parent,to:n.key,path:paths.get(n.key).map(k=>all.get(k).id),indirect:paths.get(n.key).length>1,points:compact?[[a.x+nodeWidth/2,a.y+nodeHeight],[a.x+nodeWidth/2,b.y]]:[[x,a.y+nodeHeight/2],[channel,a.y+nodeHeight/2],[channel,b.y+nodeHeight/2],[b.x,b.y+nodeHeight/2]]});
 }
 // Draw additional component parents without changing the spanning layout.
 for(const e of (secondary?forest.edges:[])){if(!e.derived||!shown.has(e.from)||!shown.has(e.to)||edges.some(x=>x.from===e.from&&x.to===e.to&&x.component===e.component))continue;
  const a=coordinates.get(e.from),b=coordinates.get(e.to);if(!a||!b||e.from===e.to)continue;
  edges.push({...e,secondary:true,indirect:false,path:[all.get(e.from).id],points:[[a.x+nodeWidth,a.y+nodeHeight/2],[a.x+nodeWidth+35,a.y+nodeHeight/2],[b.x-25,b.y+nodeHeight/2+18],[b.x,b.y+nodeHeight/2+18]]});
 }
 return {visible,coordinates,edges,groups,omitted,paths:new Map([...paths].map(([k,v])=>[k,v.map(p=>all.get(p).id)])),width:Math.max(compact?320:760,...[...coordinates.values()].map(p=>p.x+nodeWidth+30)),height:Math.max(180,cursor),nodeWidth,nodeHeight};
}

// Prefer authority-bound direct prompt mutation, then byte reuse/extension.
// Secondary component bindings never dictate the primary layout.
export function primaryRelations(forest){
 const rank=e=>e.kind==='explicit_prompt_mutation'?0:!e.derived?1:e.component==='prompt'&&e.kind==='exact_reuse'?2:e.component==='prompt'?3:9;
 const chosen=new Map();for(const e of forest.edges){if(rank(e)===9)continue;const prior=chosen.get(e.to);if(!prior||rank(e)<rank(prior))chosen.set(e.to,e);}return [...chosen.values()];
}
export function nodeScrollTarget(pos,{zoom=1,nodeWidth=280,nodeHeight=112,viewportWidth,viewportHeight,canvasWidth,canvasHeight}){
 return {left:Math.max(0,Math.min(Math.max(0,canvasWidth*zoom-viewportWidth),(pos.x+nodeWidth/2)*zoom-viewportWidth/2)),top:Math.max(0,Math.min(Math.max(0,canvasHeight*zoom-viewportHeight),(pos.y+nodeHeight/2)*zoom-viewportHeight/2))};
}
export function positionSelectedNode(box){
 const node=box?.querySelector('[data-lineage-selected="true"]');if(!node)return null;
 const rect=node.getBoundingClientRect(),frame=box.getBoundingClientRect();
 const left=Math.max(0,Math.min(Math.max(0,box.scrollWidth-box.clientWidth),box.scrollLeft+rect.left+rect.width/2-frame.left-box.clientLeft-box.clientWidth/2));
 const top=Math.max(0,Math.min(Math.max(0,box.scrollHeight-box.clientHeight),box.scrollTop+rect.top+rect.height/2-frame.top-box.clientTop-box.clientHeight/2));
 box.scrollLeft=left;box.scrollTop=top;return {left,top};
}
// A null explicit selection means "use this mode's default". Closing details is
// independent UI state; it does not discard the visible graph selection.
export function lineageView(candidates,lineage,{mode='current',selected=null,incumbent=null,secondary=false,currentCandidateId=null,treeSearch=null}={}){
 const forest=buildForest(candidates),byId=new Map(forest.nodes.map(n=>[n.id,n]));
 const promotions=lineage?.official_promotions||lineage?.promotions||[],promotedIds=new Set(promotions.map(p=>p.candidate_id));
 const legacyLead=candidates.flatMap(c=>(c.comparisons||[]).filter(p=>p.complete===true&&Number.isFinite(p.delta_sr)&&p.delta_sr>0).map(p=>({...p,candidate_id:c.candidate_id}))).sort((a,b)=>b.delta_sr-a.delta_sr)[0];
 const active=candidates.filter(c=>c.status!=='retired'),derived=active.filter(c=>c.parent_candidate_id);
 const newest=[...(derived.length?derived:active)].sort((a,b)=>(Date.parse(a.hypothesis_at||a.updated_at)||0)-(Date.parse(b.hypothesis_at||b.updated_at)||0)).at(-1)?.candidate_id;
 const leader=lineage?.local_leads?.[0]||legacyLead,official=promotions.at(-1)?.candidate_id,latest=currentCandidateId&&byId.has(currentCandidateId)?[currentCandidateId]:lineage?.latest_cohort?.version_ids||(newest?[newest]:[]);
 const fallback=mode==='leading'?official||leader?.candidate_id||latest.at(-1):latest.at(-1)||official||leader?.candidate_id;
 const chosen=selected&&byId.has(selected)?selected:fallback||null;
 const primary=primaryRelations(forest),ancestors=new Set(),highlightEdges=new Set(),visited=new Set();
 function walk(target){if(visited.has(target))return;visited.add(target);const n=byId.get(target);if(!n)return;for(const e of primary.filter(e=>e.to===n.key)){const p=forest.nodes.find(x=>x.key===e.from);if(!p||p.id===chosen)continue;ancestors.add(p.id);highlightEdges.add(`${e.from}:${e.to}`);walk(p.id);}}
 walk(chosen);
 const shown=new Set([chosen,...ancestors].filter(Boolean));
 if(secondary){const pending=[...shown];while(pending.length){const n=byId.get(pending.pop());for(const e of forest.edges.filter(e=>e.to===n?.key)){const p=forest.nodes.find(x=>x.key===e.from);if(p&&!shown.has(p.id)){shown.add(p.id);pending.push(p.id);}}}}
 const frontierIds=new Set((treeSearch?.frontier||[]).map(row=>row.candidate_id));
 const labels=new Map();for(const n of forest.nodes){const role=treeSearch?.enabled&&n.id===treeSearch.champion_id?'champion':treeSearch?.enabled&&frontierIds.has(n.id)?(['finished','completed','stopped','cancelled'].includes(treeSearch.run_status)?'frontier-history':'frontier'):promotedIds.has(n.id)?'promoted':n.id===incumbent?'incumbent':n.id===leader?.candidate_id?'local-lead':ancestors.has(n.id)?'inherited':latest.includes(n.id)?'current':n.value?.modern&&n.value.ancestry_status==='unknown'?'unknown':null;labels.set(n.id,role);}
 const edges=secondary?forest.edges:primary,filtered=mode==='all'||!lineage?.counts?.versions?{...forest,edges}:{nodes:forest.nodes.filter(n=>shown.has(n.id)),edges:edges.filter(e=>shown.has(forest.nodes.find(n=>n.key===e.from)?.id)&&shown.has(forest.nodes.find(n=>n.key===e.to)?.id))};
 return {forest:filtered,all:forest,selected:chosen,roles:labels,highlightEdges,chainKind:promotedIds.has(chosen)?'official':chosen===leader?.candidate_id?'local':'current'};
}
