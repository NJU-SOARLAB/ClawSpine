import {readIntegratedTrends} from './integrated-benchmark.mjs';
import {ModernBindings} from './modern-lineage.mjs';
import fs from 'node:fs';import path from 'node:path';import {createHash} from 'node:crypto';
const sha=x=>createHash('sha256').update(x).digest('hex');
const names=['hypothesis.json','freeze-receipt.json','completed-comparison.json','comparison-plan.json','live-comparison.json','compact-observation.json','materialization.json','final-decision.json','decision.json','checkpoint.json','freeze.json','execution-freeze.json','execution-checkpoint.json','live-native.json','source-change.json','prospective-candidate.json'];
export class EvolutionSources{
 constructor(root){this.root=root;this.bindings=new ModernBindings(root);this.cache=new Map();this.lastScan=0;this.dirs=[];}
 read(run){
  const base=path.join(this.root,'control/habitat'),issues=[];
  if(Date.now()-this.lastScan>30000){try{this.dirs=fs.readdirSync(base,{withFileTypes:true}).filter(x=>x.isDirectory()&&!x.isSymbolicLink()).map(x=>x.name).sort();this.truncated=this.dirs.length>2048;this.dirs=this.dirs.slice(0,2048);}catch{this.dirs=[];}this.lastScan=Date.now();}
  if(this.truncated)issues.push({path:'control/habitat',issue:'directory discovery bound reached (2048); coverage incomplete'});this.bindings.reads=0;const groups=[];for(const dir of this.dirs){const files={};for(const name of names){const relative=`control/habitat/${dir}/${name}`,p=path.join(this.root,relative);try{const stat=fs.lstatSync(p);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>2*1024*1024)throw Error('unsafe or oversized public source');const key=stat.mtimeMs+':'+stat.size;let item=this.cache.get(relative);if(item?.key!==key){const bytes=fs.readFileSync(p);item={key,data:JSON.parse(bytes),source:{path:relative,sha256:sha(bytes)},observed_mtime:new Date(stat.mtimeMs).toISOString()};this.cache.set(relative,item);}const data=item.data;if(data.run_id&&data.run_id!==run.run_id)continue;files[name.replace('.json','')]=item;}catch(e){if(e.code!=='ENOENT')issues.push({path:relative,issue:'public source unavailable or malformed'});}}
   const times=Object.values(files).map(x=>Date.parse(x.data.at)).filter(Number.isFinite),anchor=files.hypothesis?.data.at||files['freeze-receipt']?.data.at||files['comparison-plan']?.data.at;
   // This adapter reads only a run-owned namespace. Undated files require a dated peer receipt.
   if(path.basename(this.root)!==run.run_id&&!Object.values(files).some(x=>x.data.run_id===run.run_id))continue;
   if(!times.length||Math.max(...times)<Date.parse(run.t0)||Date.parse(anchor)<Date.parse(run.t0))continue;
   const group={directory:`control/habitat/${dir}`,files};try{group.modern=this.bindings.readGroup(group);group.prompt_proposal=this.bindings.readPromptProposal(group);}catch{issues.push({path:group.directory,issue:"modern binding projection unavailable"});}groups.push(group);
  }
  let live_plan=null;try{const p=path.join(this.root,'reports/live-plan.json'),bytes=fs.readFileSync(p);if(bytes.length<2*1024*1024){const d=JSON.parse(bytes);if(d.run?.run_id===run.run_id)live_plan={data:d,source:{path:'reports/live-plan.json',sha256:sha(bytes)}};}}catch{}
  return {groups,issues,run_id:run.run_id,live_plan,integrated_benchmark:readIntegratedTrends(this.root,run),scanned_at:new Date().toISOString()};
 }
 ordinals(run,records){
  const file=path.join(this.root,'dashboard/state/evolution-ordinals.json');let registry;try{registry=JSON.parse(fs.readFileSync(file));}catch{registry={version:1,runs:{}};}const rows=registry.runs[run.run_id]||{};let next=Math.max(0,...Object.values(rows).map(r=>r.ordinal))+1,changed=false;
  for(const r of [...records].sort((a,b)=>(Date.parse(a.at)||Infinity)-(Date.parse(b.at)||Infinity)||a.id.localeCompare(b.id)))if(!rows[r.id]){rows[r.id]={ordinal:next++,at:r.at||null,source:r.source};changed=true;}
  if(changed){registry.runs[run.run_id]=rows;fs.mkdirSync(path.dirname(file),{recursive:true});const tmp=file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(registry,null,2)+'\n');fs.renameSync(tmp,file);}return rows;
 }
}
