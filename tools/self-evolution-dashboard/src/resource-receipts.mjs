import fs from 'node:fs';
import path from 'node:path';
const sources=[
 {namespace:'local-goat-b0-v1',prefix:'local-b0-goat',producer:'collect.py'},
 {namespace:'local-eqa-b0-v1',prefix:'local-b0-eqa',producer:'collect.py'},
 {namespace:'local-eqa-b0-v1',prefix:'local-eqa-native-a1',producer:'root scoped readback',raw:true,queue:'native-mission-queue.json'},
 {namespace:'action-feedback-m1',prefix:'action-feedback-m1',producer:'recover_compare.py',comparison:true,arm:'M1'},
 {namespace:'local-b0-v1',prefix:'local-b0-r2r',producer:'collect.py'},
 {namespace:'local-ovon-b0-v1',prefix:'local-b0-ovon',producer:'collect.py'},
 {namespace:'p3-rxr-selection-v1',prefix:'p3-rxr',producer:'collect.py'},
 {namespace:'ovon-native-a1',prefix:'ovon-native-a1',producer:'root scoped readback',raw:true},
 {namespace:'local-goat-b0-v1',prefix:'local-goat-native-a1',producer:'root scoped readback',raw:true,queue:'native-mission-queue.json'},
 {namespace:'local-rxr-b0-v1',prefix:'local-b0-rxr',producer:'collect.py'},
 {namespace:'p3-selection-v1',prefix:'p3-r2r',producer:'collect.py'},
 {namespace:'local-objectnav-b0-v1',prefix:'local-b0-objectnav',producer:'collect.py'},
 {namespace:'prompt-authoring-a3',prefix:'prompt-authoring-a3-p3',producer:'recover_compare.py',comparison:true},
];
const read=(file)=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}};
function rawMissionFacts(root,source){
 const directory=path.join(root,'private/habitat',source.namespace),found=[];
 const walk=(dir,depth)=>{if(depth>6)return;let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{return;}
  for(const entry of entries){if(entry.isSymbolicLink())continue;const file=path.join(dir,entry.name);
   if(entry.isDirectory()&&!/holdout|inputs|source|package|evidence|usage|instance|frames|attachments/.test(entry.name))walk(file,depth+1);
   else if(entry.isFile()&&entry.name==='receipt.private.json'&&/[/]s\d+[/][^/]+[/]receipt.private.json$/.test(file))found.push(file);
  }};walk(directory,0);
 const facts=[];for(const file of found){const receipt=read(file);if(receipt?.scored!==false)continue;
  let parent=path.dirname(file),worker=null;while(parent.startsWith(directory)&&!worker){worker=read(path.join(parent,'worker-input-receipt.json'));if(parent===directory)break;parent=path.dirname(parent);}
  facts.push({receipt,cohort:'dev',job_group:'dev-g00',wire:Array.isArray(receipt.wire)?receipt.wire:[],worker,condition:worker?.benchmark_condition,body_admission_event:receipt.admitted===true,source_path:file});
 }
 return facts.length?{facts}:null;
}
export function readResourceReceipts(root,run){
 const facts=[],observedSources=[];let invalid=0;const seen=new Set();
 for(const source of sources){
  const {namespace}=source;
  const relative=source.raw?`private/habitat/${namespace}`:`private/habitat/${namespace}/${source.comparison?'comparison-facts.private.json':'observed/latest-facts.private.json'}`;
  const compact=source.raw?rawMissionFacts(root,source):read(path.join(root,relative));if(!compact)continue;
  observedSources.push({namespace,source:relative,producer:source.raw?'dashboard/src/resource-receipts.mjs (root-produced files only)':`control/habitat/${namespace}/${source.producer}`});
  if(!Array.isArray(compact.facts)){invalid++;continue;}
  const queue=read(path.join(root,`control/habitat/${namespace}/${source.queue||'queue.json'}`));
  for(const raw of compact.facts){
   if(source.comparison&&raw?.arm==='B0')continue; // historical comparison controls already have a canonical source
   let fact=raw;
   if(source.comparison){
    const fragment=`/${namespace}/results/`;
    const group=typeof raw?.source_path==='string'&&raw.source_path.includes(fragment)?raw.source_path.split(fragment)[1].split('/')[0]:null;
    if(raw?.arm!==(source.arm||'P3')||raw?.receipt?.scored!==false||!group){invalid++;continue;}
    fact={...raw,cohort:'dev',job_group:group,body_admission_event:raw.diagnostics?.body_admission_event===true};
   }
   if(!fact||typeof fact!=='object'||!fact.receipt||typeof fact.receipt.trial_id!=='string'||typeof fact.receipt.candidate_id!=='string'||!(run.models||[]).includes(fact.receipt.model)||!['dev','selection','holdout'].includes(fact.cohort)||typeof fact.job_group!=='string'||!Array.isArray(fact.wire)){invalid++;continue;}
   const group=fact.job_group;
   if(!/^(dev|selection|holdout)-g\d+$/.test(group)||!group.startsWith(fact.cohort+'-')){invalid++;continue;}
   const matches=(queue?.tasks||[]).filter(t=>typeof t.output==='string'&&path.basename(t.output)===group);
   if(matches.length>1){invalid++;continue;}
   // New queues bind the actual attempt; historical R2R collected receipts predate queue metadata.
   const fallback=source.comparison&&!source.arm?`${source.prefix}-${group.replace(/^dev-/,'')}-a1`:`${source.prefix}-${group}-a1`;
   const schedulerAttempt=matches[0]?.attempt||fallback;
   if(typeof schedulerAttempt!=='string'||!schedulerAttempt.startsWith(source.prefix+'-')){invalid++;continue;}
   const key=[fact.receipt.candidate_id,fact.receipt.model,fact.receipt.trial_id].join('|');
   if(seen.has(key)){invalid++;continue;}seen.add(key);
   facts.push({...fact,scheduler_attempt:schedulerAttempt,receipt_namespace:namespace,receipt_source:source.raw?path.relative(root,fact.source_path):relative,resource_source_scored:!source.comparison&&!source.raw});
  }
 }
 for(const version of ['a3','a4','a5','a6']){
 const namespace='g1-semantic-native-'+version,g1dir='control/g1/semantic-native-'+version,g1queue=read(path.join(root,g1dir,'queue.json'));
 const g1task=g1queue?.tasks?.find(t=>t.attempt===namespace);
 if(g1task){for(const model of run.models||[]){
  const rel=`${g1dir}/recovered-private/${model.replaceAll('.','_')}`;
  const result=read(path.join(root,rel,'result.json')),runtime=read(path.join(root,rel,'runtime/run.json'));
  if(!result||result.scored!==false||result.split!=='dev'||result.model!==model||typeof result.native?.trialId!=='string')continue;
  const gpu=typeof runtime?.gpuIdentity==='string'?runtime.gpuIdentity.split(',').map(x=>x.trim()):[];
  facts.push({receipt:{trial_id:result.native.trialId,unit_id:result.task_id,candidate_id:namespace,model,scored:false,status:result.status,admitted:result.native.nativePromptAccepted===true,started_at:result.started_at,finished_at:result.finished_at,released:null},
   cohort:'dev',job_group:'dev-g00',wire:[],body_admission_event:result.native.nativePromptAccepted===true,worker:{gpu:gpu.length===5?[{name:gpu[3]}]:[]},scheduler_attempt:g1task.attempt,receipt_namespace:namespace,receipt_source:rel+'/result.json',resource_source_scored:false});
  }
 }
 }
 return{facts,invalid,observedSources};
}
