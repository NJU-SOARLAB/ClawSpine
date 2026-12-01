// Read-only modern lineage. Private bytes terminate at the binding/identity boundary.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
export const sha256=x=>createHash('sha256').update(x).digest('hex');
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
export const digest=x=>sha256(JSON.stringify(canonical(x)));
const pick=(o,keys)=>Object.fromEntries(keys.filter(k=>o?.[k]!==undefined).map(k=>[k,o[k]]));
const hashOK=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const id=x=>typeof x==='string'&&/^[a-zA-Z0-9_.:+ /-]{1,240}$/.test(x)?x:null;
const at=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?x:null;
const latest=xs=>xs.filter(at).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)||null;
const numeric=x=>typeof x==='number'&&Number.isFinite(x);
const equal=(a,b)=>digest(a)===digest(b);

export class ModernBindings {
 constructor(root){this.root=path.resolve(root);this.cache=new Map();this.reads=0;}
 bytes(relative){
  if(typeof relative!=='string'||path.isAbsolute(relative)||relative.split('/').includes('..')||! /^(private|control)\/habitat\//.test(relative))throw Error('outside binding scope');
  const p=path.resolve(this.root,relative);if(!fs.realpathSync(p).startsWith(this.root+path.sep)||fs.realpathSync(p)!==p)throw Error('symlink binding');
  const stat=fs.lstatSync(p);if(!stat.isFile()||stat.size>8*1024*1024)throw Error('bounded binding unavailable');
  const key=`${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;let c=this.cache.get(relative);
  if(c?.key!==key){if(++this.reads>4096)throw Error('binding read budget');const bytes=fs.readFileSync(p);c={key,bytes,sha256:sha256(bytes)};this.cache.set(relative,c);if(this.cache.size>8192)this.cache.delete(this.cache.keys().next().value);}return c;
 }
 readPromptProposal(g){
  const receipt=g.files['prospective-candidate'];if(!receipt)return null;
  const d=receipt.data;if(!d.parent_prompt||!d.candidate_path||!hashOK(d.parent_sha256)||!hashOK(d.candidate_sha256))return null;
  try{
   const parent=this.bytes(d.parent_prompt),candidate=this.bytes(d.candidate_path);
   if(parent.sha256!==d.parent_sha256||candidate.sha256!==d.candidate_sha256||parent.sha256===candidate.sha256)throw Error('proposal digest mismatch');
   let prefix=0,suffix=0;while(prefix<Math.min(parent.bytes.length,candidate.bytes.length)&&parent.bytes[prefix]===candidate.bytes[prefix])prefix++;
   while(suffix<Math.min(parent.bytes.length,candidate.bytes.length)-prefix&&parent.bytes[parent.bytes.length-1-suffix]===candidate.bytes[candidate.bytes.length-1-suffix])suffix++;
   const result={status:'verified',parent_sha256:parent.sha256,candidate_sha256:candidate.sha256,source:receipt.source,changed_parent_bytes:parent.bytes.length-prefix-suffix,changed_candidate_bytes:candidate.bytes.length-prefix-suffix,preserved_prefix_bytes:prefix,preserved_suffix_bytes:suffix};
   Object.defineProperty(result,'parent_directory',{value:path.dirname(d.parent_prompt).replace(/^private\//,'control/')});
   Object.defineProperty(result,'parentBytes',{value:parent.bytes});Object.defineProperty(result,'candidateBytes',{value:candidate.bytes});return result;
  }catch{return {status:'unverified',source:receipt.source,issue:'提示词修改提案的本地字节缺失或摘要不符；不创建直接修改关系'};}
 }
 readGroup(g){
  const f=g.files;let freeze=f['execution-freeze']||f.freeze;
  if(!Array.isArray(freeze?.data.rows)){const peer=[f['live-native'],f['live-comparison'],f.hypothesis].find(x=>Array.isArray(x?.data.rows));if(!peer){if(!f.hypothesis?.data.cohort_id||f['comparison-plan'])return null;freeze={data:{rows:[],files:[],cohort_id:f.hypothesis.data.cohort_id},source:f.hypothesis.source};}else freeze={data:{rows:peer.data.rows,files:[],cohort_id:peer.data.cohort_id},source:peer.source};}
  const files=[...(f.freeze?.data.files||[]),...(freeze.data.files||[])],issues=[];
  let mirrors={};try{mirrors=JSON.parse(this.bytes('private/habitat/prospective-materialization-a7/mirrors-complete.private.json').bytes);}catch{}
  const resolve=ref=>{if(!ref||!hashOK(ref.sha256))throw Error('missing digest');const entries=files.filter(x=>x.remote===ref.path&&x.sha256===ref.sha256);const mirror=mirrors[ref.path];const entry=entries.at(-1)||(mirror?.sha256===ref.sha256?{local:mirror.path}:null);if(!entry)throw Error('no frozen local binding');const value=this.bytes(entry.local);if(value.sha256!==ref.sha256)throw Error('binding hash mismatch');return value;};
  const json=ref=>JSON.parse(resolve(ref).bytes);
  const frozenRows=[...freeze.data.rows];for(const row of f.freeze?.data.rows||[])if(!frozenRows.some(r=>r.trial_id===row.trial_id))frozenRows.push(row);
  const rows=frozenRows.slice(0,512).map((row,index)=>{
   const out={...pick(row,['attempt','trial_id','unit_id','pair','model','condition']),binding_status:'missing',issues:[],index,freeze_source:freeze.source};
   try{
    const trial=json(row.configuration),candidate=json(trial.bindings?.candidate);
    if(trial.trial_id!==row.trial_id||trial.model!==row.model||candidate.candidate_id!==trial.candidate_id)throw Error('frozen identity disagreement');
    if(trial.cohort==='holdout'||trial.split==='holdout')return null;
    out.deployment_id=id(candidate.candidate_id);out.template_parent=id(candidate.parent_candidate_id);
    out.configuration_sha256=row.configuration.sha256;out.candidate_sha256=trial.bindings.candidate.sha256;
    out.unit_id=id(trial.unit_id);out.suite=id(trial.suite);out.split=id(trial.cohort)||'unknown';out.task_binding=digest([trial.unit_id,trial.source_unit_sha256,trial.runtime]);
    const cfiles=candidate.files||[],prompt=cfiles.find(x=>x.role==='prompt'),runtimeRef=cfiles.find(x=>x.role==='runtime');
    const promptBytes=resolve(prompt).bytes,runtime=json(runtimeRef);
    if(row.source_sha256&&runtime.source_overlay_sha256!==row.source_sha256)throw Error('frozen identity disagreement');
    const trees=Object.fromEntries(Object.entries(candidate.deployment?.source_trees||{}).map(([k,v])=>[k,v.manifest?.sha256||null]));
    // Verify local source manifests when frozen publication bindings exist. Do not read remote trees.
    for(const v of Object.values(candidate.deployment?.source_trees||{}))resolve(v.manifest);
    const binaries=Object.fromEntries(Object.entries(candidate.deployment?.files||{}).map(([k,v])=>[k,v.sha256||null]));
    const relocate=x=>typeof x==='string'?x.replaceAll(freeze.data.namespace||'__NO_NAMESPACE__','$DEPLOYMENT').replaceAll(row.root||'__NO_ROOT__','$INSTANCE'):Array.isArray(x)?x.map(relocate):x&&typeof x==='object'?Object.fromEntries(Object.entries(x).map(([k,v])=>[k,relocate(v)])):x;
    const dependencyRef=cfiles.find(x=>x.role==='dependency_manifest');
    const normalizedDependency=dependencyRef?digest(relocate(json(dependencyRef))):null;
    const artifacts=cfiles.filter(x=>!['prompt','runtime','source'].includes(x.role)).map(x=>({role:x.role,path:relocate(x.path),sha256:x.role==='dependency_manifest'?normalizedDependency:x.sha256})).sort((a,b)=>(a.role+a.sha256).localeCompare(b.role+b.sha256));
    if(!artifacts.some(x=>x.role==='evaluator'&&hashOK(x.sha256)))throw Error('missing evaluator binding');
    // Deployment paths, per-row UUID roots and cohort labels are not algorithm changes.
    // Hash every other runtime/config field, including unknown future fields (fail closed on changes).
    const rt={...runtime};delete rt.deployment;delete rt.condition_id;if(normalizedDependency&&rt.dependency_inventory_sha256===dependencyRef.sha256)rt.dependency_inventory_sha256=normalizedDependency;
    const config={...trial};for(const k of ['bindings','candidate_id','trial_id','unit_id','source_unit_sha256','configuration_sha256','planned_slot','attempt','actor_uid','deadline','reason','status','runtime'])delete config[k];
    config.runtime={...trial.runtime};delete config.runtime.env_config;
    const identity={prompt:prompt.sha256,trees,binaries,artifacts,runtime:rt,configuration:config,condition:candidate.condition||null};
    out.version_id='V-'+digest(identity).slice(0,20);out.identity_sha256=digest(identity);out.prompt_hash=prompt.sha256;out.prompt_bytes=promptBytes.length;
    out.runtime_hash=digest({trees,binaries,artifacts,runtime:rt,configuration:config,condition:candidate.condition||null});
    out.source_hash=runtime.source_overlay_sha256||row.source_sha256||null;out.memory_hash=trees.MEMORY_SOURCE||null;
    out.module_bindings=[{module:'runtime / configuration',sha256:out.runtime_hash},...Object.entries(trees).map(([module,sha256])=>({module,sha256})),...artifacts.filter(x=>['modules','evaluator'].includes(x.role)).map(x=>({module:x.role,sha256:x.sha256}))];
    out.runtime_condition=id(runtime.condition_id);out.binding_status='verified';out.identity_normalization='cohort namespace + per-instance root relocation; dependency manifest normalized by verified file bindings; all other conditions retained';
    // Non-enumerable prompt bytes are accessible only for local byte-relation checks.
    Object.defineProperty(out,'promptBytes',{value:promptBytes});
   }catch(error){out.issues.push(['missing digest','no frozen local binding','binding hash mismatch','frozen identity disagreement','missing evaluator binding','bounded binding unavailable','binding read budget','symlink binding','outside binding scope'].includes(error.message)?error.message:'local binding unavailable');out.issues.push('冻结配置 / 提示词 / 源清单缺失或摘要不匹配；身份独立保留');out.version_id='U-'+digest([g.directory,row.trial_id,index]).slice(0,20);}
   return out;
  }).filter(Boolean);
  if(frozenRows.length>512)issues.push('row bound reached');
  return {rows,issues,freeze_source:freeze.source,source_change:f['source-change']};
 }
}

function receiptValid(row,lc,index){
 // The authoritative validity flag admits measured algorithm failures. This
 // status alone never proves validity or success; all existing gates still apply.
 const terminal=['completed','timeout','timed_out'].includes(row.receipt_status)||
  (row.receipt_status==='model_incomplete'&&row.body_metrics?.success===0&&row.body_metrics?.spl===0);
 return lc?.valid_rows?.[index]===true&&row.admitted===true&&row.released===true&&row.model_binding_verified===true&&row.prompt_wire_verified===true&&row.receipt_present===true&&terminal&&[0,1].includes(row.body_metrics?.success)&&numeric(row.body_metrics?.spl);
}
export function buildModernLineage(facts,legacy=[],run={}){
 const versions=new Map(),cohorts=[],edges=[],allRows=[],promotions=[],localLeads=[];
 const groups=facts.groups.filter(g=>g.modern).sort((a,b)=>(Date.parse(a.files.hypothesis?.data.at||a.files['execution-checkpoint']?.data.at)||0)-(Date.parse(b.files.hypothesis?.data.at||b.files['execution-checkpoint']?.data.at)||0));
 const internals=new Map();
 for(const g of groups){
  const f=g.files,m=g.modern,h=f.hypothesis?.data||{},d=(f['final-decision']||f.decision)?.data||{},lc=f['live-comparison']?.data,ln=f['live-native']?.data,checkpoint=f['execution-checkpoint']?.data||{};
  const authored=at(h.at)||at(f.freeze?.data.at)||at(checkpoint.at)||Object.values(f).map(x=>at(x.data.at)).filter(Boolean).sort((a,b)=>Date.parse(a)-Date.parse(b))[0]||null,updated=latest(Object.values(f).map(x=>x.data.at));
  const cohortId=id(h.cohort_id)||id(f['execution-freeze']?.data.cohort_id)||id(f.freeze?.data.cohort_id)||g.directory.split('/').at(-1);
  const cohortBindings=[h.cohort_id,f.freeze?.data.cohort_id,f['execution-freeze']?.data.cohort_id,ln?.cohort_id,lc?.cohort_id].filter(Boolean);const coherentCohort=new Set(cohortBindings).size<=1;
  const sources=Object.values(f).map(x=>({...x.source,at:at(x.data.at),observed_mtime:x.observed_mtime||null})),trials=[];
  for(const r of m.rows){
   const compareMatches=(lc?.rows||[]).filter(x=>x.trial_id===r.trial_id),liveMatches=(ln?.rows||[]).filter(x=>x.trial_id===r.trial_id);
   const cr=compareMatches.length===1?compareMatches[0]:null,nr=liveMatches.length===1?liveMatches[0]:null;
   const receipt=Date.parse(ln?.at)>Date.parse(lc?.at||0)?nr||cr:cr||nr;
   const bound=receipt&&receipt.model===r.model&&(!receipt.unit_id||receipt.unit_id===r.unit_id)&&(!r.condition||!receipt.condition||receipt.condition===r.condition);
   const receiptFields=['trial_id','unit_id','model','condition','admitted','released','model_binding_verified','prompt_wire_verified','receipt_present','receipt_status','body_metrics'];
   const coherent=!(nr&&cr&&Date.parse(ln?.at)>Date.parse(lc?.at||0))||equal(pick(nr,receiptFields),pick(cr,receiptFields));
   const valid=!!(coherentCohort&&bound&&coherent&&cr&&compareMatches.length===1&&r.binding_status==='verified'&&receiptValid(cr,lc,lc.rows.indexOf(cr)));
   const t={...pick(r,['trial_id','attempt','deployment_id','version_id','template_parent','configuration_sha256','candidate_sha256','unit_id','pair','model','condition','suite','split','binding_status','runtime_condition','issues']),cohort_id:cohortId,directory:g.directory,condition:id(r.condition)||id(receipt?.condition),at:latest([receipt?.native_completed_at,ln?.at,lc?.at,authored]),status:bound?id(receipt.receipt_status)||id(receipt.stage)||'running':'planned',admitted:bound?receipt.admitted===true:null,released:bound?receipt.released===true:null,valid,metrics:bound?pick(receipt.body_metrics,['success','spl','ndtw','distance_to_goal','steps_taken']):{},sources:[m.freeze_source,...[f['live-native'],f['live-comparison']].filter(Boolean).map(x=>x.source)]};
   trials.push(t);allRows.push(t);
   let v=versions.get(r.version_id);
   if(!v){v={candidate_id:r.version_id,label:`${id(r.condition)||'冻结版本'} · ${r.version_id.slice(2,10)}`,cohort:'modern_version',modern:true,parent_candidate_id:null,template_parent_candidate_ids:[],formal_promotion:false,scored:false,hypothesis:'按冻结提示词、运行时、记忆源、模块与评估器绑定区分版本；相同身份的重复验证合并展示。',hypothesis_at:authored,updated_at:updated,prompt_hash:r.prompt_hash||null,prompt_bytes:r.prompt_bytes||null,identity_sha256:r.identity_sha256||null,runtime_hash:r.runtime_hash||null,source_hash:r.source_hash||null,memory_hash:r.memory_hash||null,module_bindings:r.module_bindings||[],binding_status:r.binding_status,inheritance:[],trials:[],cohort_ids:[],artifact_provenance:[],history:[],limitations:['批次号、试验数、布局列数均不是科学代数。','模板父节点不是直接算法祖先；组件沿用不表示该来源曾获晋级。']};versions.set(r.version_id,v);internals.set(r.version_id,r);}
   if(r.template_parent&&!v.template_parent_candidate_ids.includes(r.template_parent))v.template_parent_candidate_ids.push(r.template_parent);
   v.trials.push(t);if(!v.cohort_ids.includes(cohortId))v.cohort_ids.push(cohortId);
   v.updated_at=latest([v.updated_at,updated]);if(authored&&(!v.hypothesis_at||Date.parse(authored)<Date.parse(v.hypothesis_at)))v.hypothesis_at=authored;
   for(const s of sources)if(!v.artifact_provenance.some(x=>x.path===s.path))v.artifact_provenance.push(s);
   const decision=id(d.candidate_decision)||id(d.decision)|| (d.promotion===false?'未晋级':'等待决定');
   if(!v.history.some(x=>x.cohort_id===cohortId))v.history.push({cohort_id:cohortId,at:at(d.at),decision,formal_promotion:false});v.decision=decision;
  }
  const terminal=trials.filter(t=>t.released||['completed','timeout','timed_out','infra_failure','failed'].includes(t.status)).length;
  const cohort={id:cohortId,candidate_id:[...new Set(trials.map(t=>t.version_id))].join(' / '),version_ids:[...new Set(trials.map(t=>t.version_id))],directory:g.directory,authored_at:authored,at:updated,valid_at:at(lc?.at),kind:'development',modern:true,ordinal:null,models:[...new Set(trials.map(t=>t.model).filter(Boolean))],planned:Math.max(trials.length,Number.isInteger(h.planned)?h.planned:0),terminal,valid:trials.filter(t=>t.valid).length,invalid:trials.filter(t=>!t.valid&&(t.released||['infra_failure','failed'].includes(t.status))).length,inflight:trials.filter(t=>t.admitted&&!t.released).length,skipped:null,provisional_valid:null,status:at(d.at)?'reviewed':terminal===trials.length&&trials.length?'analysis':ln?'evaluating':'prepared',decision:id(d.candidate_decision)||id(d.decision),sources,trials,complete_pairs:0,planned_pairs:0,missing_sources:['hypothesis','freeze','execution-freeze','live-native','live-comparison','decision','execution-checkpoint'].filter(k=>!f[k]),binding_issues:[...m.issues,...(coherentCohort?[]:['cohort identity disagreement; comparison ineligible'])]};
  // Never infer arms from order, success, batch name or prompt length. The paired
  // public receipt's explicit comparable flag + signed delta binds the direction.
  const pairs=Array.isArray(lc?.pairs)?lc.pairs:[];
  cohort.planned_pairs=new Set(m.rows.filter(r=>r.pair!==undefined).map(r=>`${r.model}:${r.pair}`)).size;
  for(const pair of pairs){
   const rows=m.rows.filter(r=>r.pair===pair.pair&&r.model===pair.model&&(!pair.unit_id||r.unit_id===pair.unit_id));
   const ts=rows.map(r=>trials.find(t=>t.trial_id===r.trial_id));
   if(pair.comparable!==true||rows.length!==2||new Set(rows.map(r=>r.trial_id)).size!==2||!ts.every(t=>t?.valid)||!rows.every(r=>r.binding_status==='verified')||rows[0].task_binding!==rows[1].task_binding||rows[0].runtime_hash!==rows[1].runtime_hash)continue;
   cohort.complete_pairs++;
   const delta=pair.difference?.spl;if(!numeric(delta)||delta<=0||!numeric(pair.difference?.success)||pair.difference.success<0)continue;
   const orders=[[0,1],[1,0]].filter(([a,b])=>Math.abs(ts[b].metrics.spl-ts[a].metrics.spl-delta)<1e-9&&ts[b].metrics.success-ts[a].metrics.success===pair.difference.success);
   if(orders.length!==1)continue;const [a,b]=orders[0];
   if(ts[a].version_id===ts[b].version_id)continue;
   localLeads.push({candidate_id:ts[b].version_id,baseline_id:ts[a].version_id,cohort_id:cohortId,pair:pair.pair,model:pair.model,unit_id:ts[b].unit_id,suite:ts[b].suite,split:ts[b].split,at:at(lc.at),metric:'SPL',baseline:ts[a].metrics.spl,candidate:ts[b].metrics.spl,delta,success_delta:pair.difference.success,formal_promotion:false,source:f['live-comparison'].source,limitations:['仅本模型 / 本任务完整有效配对的描述性局部领先；不表示正式晋级或总体收益。'],trial_ids:[ts[a].trial_id,ts[b].trial_id]});
  }
  for(const lead of localLeads.filter(x=>x.cohort_id===cohortId)){lead.complete_pairs=cohort.complete_pairs;lead.planned_pairs=cohort.planned_pairs;lead.valid_rows=cohort.valid;lead.planned_rows=cohort.planned;}
  // Explicit, identity-bound, dated promotion decisions only. A bare boolean on a
  // comparison/checkpoint or an unbound cohort decision cannot promote a version.
  if(coherentCohort&&at(d.at)&&(d.formal_promotion===true||d.promotion===true||d.H_E_promotion===true)&&d.promotion!==false&&d.formal_promotion!==false){
   const target=d.candidate_id||d.candidate,matching=trials.filter(t=>t.deployment_id===target||t.version_id===target);
   const ids=[...new Set(matching.map(t=>t.version_id))];if(ids.length===1&&versions.get(ids[0])?.binding_status==='verified'){
    const p={candidate_id:ids[0],at:d.at,source:(f['final-decision']||f.decision).source,scope:cohortId};promotions.push(p);versions.get(ids[0]).formal_promotion=true;versions.get(ids[0]).decision_at=d.at;const history=versions.get(ids[0]).history.find(x=>x.cohort_id===cohortId);if(history)history.formal_promotion=true;
   }
  }
  cohorts.push(cohort);
 }
 const vs=[...versions.values()].sort((a,b)=>(Date.parse(a.hypothesis_at)||Infinity)-(Date.parse(b.hypothesis_at)||Infinity)||a.candidate_id.localeCompare(b.candidate_id));
 const addEdge=(from,to,kind,component,evidence)=>{if(!from||from===to||edges.some(e=>e.from===from&&e.to===to&&e.kind===kind&&e.component===component))return;const e={from,to,kind,component,evidence,mutation_generation:kind==='exact_reuse'?false:null,component_mutation:kind!=='exact_reuse'};edges.push(e);versions.get(to)?.inheritance.push(e);};
 for(let i=0;i<vs.length;i++){
  const v=vs[i],r=internals.get(v.candidate_id);if(r.binding_status!=='verified')continue;
  const prior=vs.slice(0,i).filter(p=>p.binding_status==='verified'&&at(p.hypothesis_at)&&at(v.hypothesis_at)&&Date.parse(p.hypothesis_at)<Date.parse(v.hypothesis_at));
  const proposals=facts.groups.map(g=>g.prompt_proposal).filter(p=>p?.status==='verified'&&p.candidate_sha256===v.prompt_hash&&p.candidateBytes.equals(r.promptBytes));
  for(const proposal of proposals){const matches=vs.filter(p=>p.candidate_id!==v.candidate_id&&p.prompt_hash===proposal.parent_sha256&&p.trials.some(t=>t.directory===proposal.parent_directory)&&internals.get(p.candidate_id)?.promptBytes?.equals(proposal.parentBytes));
   for(const parent of matches)addEdge(parent.candidate_id,v.candidate_id,'explicit_prompt_mutation','prompt',{path:proposal.source.path,receipt_sha256:proposal.source.sha256,parent_sha256:proposal.parent_sha256,sha256:proposal.candidate_sha256,changed_parent_bytes:proposal.changed_parent_bytes,changed_candidate_bytes:proposal.changed_candidate_bytes,preserved_prefix_bytes:proposal.preserved_prefix_bytes,preserved_suffix_bytes:proposal.preserved_suffix_bytes,basis:'明确提示词修改提案；父与候选本地字节、冻结提示词摘要均已核验。仅提示词组件继承，不声明运行时父版本。'});
  }
  const reuse=prior.find(p=>p.prompt_hash===v.prompt_hash);
  if(reuse)addEdge(reuse.candidate_id,v.candidate_id,'exact_reuse','prompt',{sha256:v.prompt_hash,basis:'verified frozen prompt bytes equal; earliest observed source, not asserted direct authoring parent'});
  else {
   const prefixes=prior.filter(p=>{const bytes=internals.get(p.candidate_id)?.promptBytes;return bytes?.length>=128&&bytes.length<r.promptBytes.length&&r.promptBytes.subarray(0,bytes.length).equals(bytes);}).sort((a,b)=>b.prompt_bytes-a.prompt_bytes);
   if(prefixes.length){const p=prefixes[0];addEdge(p.candidate_id,v.candidate_id,'verified_extension','prompt',{parent_sha256:p.prompt_hash,sha256:v.prompt_hash,preserved_bytes:p.prompt_bytes,added_bytes:v.prompt_bytes-p.prompt_bytes,basis:'complete frozen parent prompt is exact byte prefix; component relationship, authoring history unknown'});}
   else {const p=legacy.find(p=>p.prompt_hash===v.prompt_hash);if(p)addEdge(p.candidate_id,v.candidate_id,'exact_reuse','prompt',{sha256:v.prompt_hash,basis:'verified modern bytes equal legacy declared hash; legacy provenance remains unchanged'});}
  }
  for(const [field,component] of [['source_hash','code'],['memory_hash','memory']]){const p=prior.find(p=>v[field]&&p[field]===v[field]);if(p)addEdge(p.candidate_id,v.candidate_id,'exact_reuse',component,{sha256:v[field],basis:'frozen source binding identity; earliest observed matching source'});}
  for(const g of groups.filter(g=>v.trials.some(t=>t.directory===g.directory))){const sc=g.modern.source_change;if(sc&&sc.data.candidate_sha256===v.source_hash&&sc.data.parent_sha256!==v.source_hash){const p=prior.find(p=>p.source_hash===sc.data.parent_sha256);if(p)addEdge(p.candidate_id,v.candidate_id,'explicit_source_change','code',{...sc.source,parent_sha256:p.source_hash,sha256:v.source_hash});}}
  v.ancestry_status=v.inheritance.length?'component_sources_verified':'unknown';
  v.change_summary=v.inheritance.some(e=>e.kind==='explicit_prompt_mutation')?'明确提案绑定的提示词局部修改；保留前后字节，修改长度与来源摘要可核验。':v.inheritance.some(e=>e.kind==='verified_extension')?'冻结提示词包含较早版本完整字节并新增段落；组件来源见下方。':v.inheritance.some(e=>e.component==='prompt'&&e.kind==='exact_reuse')?'提示词字节沿用；运行时 / 记忆 / 模块条件见版本绑定。':'独立冻结签名；直接提示词修改来源未知。';
 }
 localLeads.sort((a,b)=>(Date.parse(b.at)||0)-(Date.parse(a.at)||0));promotions.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));cohorts.sort((a,b)=>(Date.parse(b.authored_at)||0)-(Date.parse(a.authored_at)||0));
 return {schema:'navigation.modern-lineage.v1',versions:vs,edges,cohorts,local_leads:localLeads,promotions,latest_cohort:cohorts[0]||null,counts:{versions:vs.length,edges:edges.length,cohorts:cohorts.length,planned_rows:allRows.length,declared_planned_rows:cohorts.reduce((n,c)=>n+c.planned,0),unmaterialized_rows:cohorts.reduce((n,c)=>n+Math.max(0,c.planned-c.trials.length),0),verified_rows:allRows.filter(r=>r.binding_status==='verified').length,valid_rows:allRows.filter(r=>r.valid).length},freshness:{source_at:latest(cohorts.map(c=>c.at)),scanned_at:facts.scanned_at||null,discovery_interval_seconds:30,coverage:cohorts.every(c=>c.planned===c.trials.length&&!c.binding_issues.length)&&allRows.every(r=>r.binding_status==='verified')?'complete_frozen_bindings':'partial_frozen_bindings',issues:[...(facts.issues||[]),...facts.groups.map(g=>g.prompt_proposal).filter(p=>p?.status==='unverified').map(p=>({path:p.source.path,issue:p.issue}))]},identity_policy:'Exact prompt + runtime/configuration + memory/native tree + module/dependency/evaluator/binary bindings. Deployment UUID/path/condition labels excluded; trial/cohort/task receipts retained separately. No cross-cohort metric pooling.',official_incumbent:promotions.at(-1)?.candidate_id||run.baseline_candidate_id||null,official_status:promotions.length?'explicit_promotions':'no_modern_promotion'};
}
