/** Source-bound public hook. No private receipts or historical deployment flags. */
import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const equal=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
const sha=b=>createHash('sha256').update(b).digest('hex');
export function readIntegratedTrends(root,run){
 const empty={groups:[],points:[],gaps:[]};
 function read(relative,hash){
  if(typeof relative!=='string'||path.isAbsolute(relative)||relative.split('/').includes('..')||/private|holdout|secret|credential/i.test(relative))throw Error('unsafe public binding');
  const p=fs.realpathSync(path.join(root,relative)),rel=path.relative(fs.realpathSync(root),p);
  if(rel.startsWith('..')||/private|holdout|secret|credential/i.test(rel))throw Error('unsafe resolved binding');
  const bytes=fs.readFileSync(p);if(bytes.length>8*1024*1024||hash&&sha(bytes)!==hash)throw Error('changed public binding');return JSON.parse(bytes);
 }
 try{
  const value=read('reports/integrated-benchmark-trends.json');if(value.schema!=='benchmark.integrated-trends.v1')throw Error('unknown integrated schema');
  const verified=new Map();
  for(const p of value.points||[]){
   if(p.split!=='selection'||p.source_kind!=='integrated_selection'||p.eligible!==true||p.formal_promotion!==false||p.planned<=0||p.valid!==p.planned||p.terminal!==p.planned||p.invalid!==0||!Number.isFinite(Date.parse(p.at)))continue;
   const refs=p.sources||[];if(refs.length!==3)continue;
   const [freeze,collection,inventory]=refs.map(r=>{const key=r.path+':'+r.sha256;if(!verified.has(key))verified.set(key,read(r.path,r.sha256));return verified.get(key);});
   if(freeze.run_id!==run.run_id||freeze.scope!=='selection'||collection.checkpoint_id!==freeze.checkpoint_id||inventory.planned!==inventory.rows?.length)continue;
   const rows=collection.rows.filter(r=>r.suite===p.suite&&r.model===p.model),planned=inventory.rows.filter(r=>r.suite===p.suite&&r.model===p.model).length;
   if(planned!==p.planned||rows.length!==planned*2||rows.some(r=>r.status!=='valid'))continue;
   const arm=p.control?'control':'candidate',rr=rows.filter(r=>r.arm===arm),fr=freeze.rows.filter(r=>r.suite===p.suite&&r.model===p.model),ir=inventory.rows.filter(r=>r.suite===p.suite&&r.model===p.model);
   const scopeRows=a=>fr.filter(r=>r.arm===a).map(r=>Object.fromEntries(['row_id','unit_id','task_sha256','evaluator_sha256','observation_sha256','condition_sha256','wall_seconds'].map(k=>[k,r[k]]))).sort((a,b)=>a.row_id.localeCompare(b.row_id));
   const scope={suite:p.suite,model:p.model,split:'selection',condition:freeze.condition,tasks:scopeRows('control')};
   if(rr.length!==planned||fr.length!==planned*2||!equal(scopeRows('control'),scopeRows('candidate'))||!equal(scope,p.binding?.evaluation_scope)||fr.some(r=>!ir.some(i=>i.row_id===r.row_id&&i.unit_id===r.unit_id&&i.task_sha256===r.task_sha256&&i.wall_seconds===r.wall_seconds)))continue;
   if(fr.filter(r=>r.arm===arm).some(r=>r.candidate_id!==p.candidate_id||r.candidate_sha256!==p.binding?.candidate_sources?.[arm])||freeze.artifacts?.[arm]?.sha256!==p.binding?.candidate_sources?.[arm])continue;
   const at=rows.map(r=>r.available_at).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1);
   const metrics={sr:rr.filter(r=>r.success===true).length/planned};for(const key of ['spl','ndtw','ne'])metrics[key]=rr.every(r=>typeof r.metrics?.[key]==='number'&&Number.isFinite(r.metrics[key]))?rr.reduce((s,r)=>s+r.metrics[key],0)/planned:null;
   if(p.at!==at||!equal(p.metrics,metrics)||rr.some(r=>typeof r.success!=='boolean'||r.native_status==='timed_out'&&r.success===true)||!equal(p.receipt_bindings,rr.map(r=>({trial_id:r.trial_id,receipt_sha256:r.receipt_sha256,event_id:r.event_id}))))continue;
   const group=value.groups.find(g=>g.id===p.group_id);if(!group||group.binding?.comparable_scope_sha256!==p.binding?.comparable_scope_sha256)continue;
   empty.points.push(p);if(!empty.groups.some(g=>g.id===group.id))empty.groups.push(group);
  }
  empty.gaps.push(...(value.gaps||[]));return empty;
 }catch(error){if(error.code!=='ENOENT')empty.gaps.push({issue:'integrated benchmark projection unavailable: '+error.message});return empty;}
}
