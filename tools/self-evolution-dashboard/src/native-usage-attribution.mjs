/** Evidence graph for retained native requests. No model-name/provider inference. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const cache=new Map();
function file(root,relative){
  if(typeof relative!=='string'||path.isAbsolute(relative))return null;
  try{const base=fs.realpathSync(root),p=fs.realpathSync(path.resolve(base,relative));if(!p.startsWith(base+path.sep))return null;
    const st=fs.statSync(p),version=st.ino+'|'+st.size+'|'+st.mtimeMs;let v=cache.get(p);
    if(v?.version!==version){const bytes=fs.readFileSync(p);v={version,sha256:createHash('sha256').update(bytes).digest('hex'),text:bytes.toString('utf8')};}
    cache.delete(p);cache.set(p,v);while(cache.size>64)cache.delete(cache.keys().next().value);return v;
  }catch{return null;}
}
function json(root,p){try{const f=file(root,p);if(!f)return null;return f.parsed??=(JSON.parse(f.text));}catch{return null;}}
// Discover a new owned development candidate by freeze + actual worker readback,
// then bind each request. Directory/source/candidate names carry no identity.
function discoveredBindings(root,graph,events){
  const wanted=new Set(events.filter(e=>e.type==='usage'&&e.run_id===graph.run_id&&e.payload?.role?.startsWith('native_')&&e.split!=='holdout').map(e=>e.candidate_id).filter(Boolean)),out=[];
  let entries;try{entries=fs.readdirSync(path.join(root,'control/habitat'),{withFileTypes:true});}catch{return out;}
  for(const entry of entries){
    if(!entry.isDirectory()||entry.isSymbolicLink()||/holdout/i.test(entry.name))continue;
    const freezePath='control/habitat/'+entry.name+'/freeze-receipt.json',freeze=json(root,freezePath);
    if(!freeze||!wanted.has(freeze.candidate_id)||freeze.scored!==false||!Number.isInteger(freeze.planned_development_trials)||freeze.planned_development_trials<=0||!freeze.candidate_sha256||!freeze.batch?.batch_sha256)continue;
    const template=(graph.runtime_templates||[]).find(t=>t.id==='b0_runtime'&&freeze.source_deployment_equal_to_B0===true);
    if(!template||!template.proofs.every(p=>file(root,p.path)?.sha256===p.sha256))continue;
    const factsPath='private/habitat/'+entry.name+'/comparison-facts.private.json',data=json(root,factsPath);
    const verified=(data?.facts||[]).filter(f=>{
      const r=f.receipt,w=f.worker;
      return r&&w&&r.candidate_id===freeze.candidate_id&&r.scored===false&&r.split!=='holdout'&&r.cohort!=='holdout'&&w.candidate_id===freeze.candidate_id&&w.candidate_sha256===freeze.candidate_sha256&&w.batch_sha256===freeze.batch.batch_sha256&&w.source_and_binary_bindings_verified===true&&r.configuration_sha256&&r.configuration_sha256===f.configuration_sha256;
    });
    if(verified.length)out.push({...template,source_id:null,candidate_id:freeze.candidate_id,facts_path:factsPath,verified_facts:verified,proofs:[...template.proofs,{path:freezePath,sha256:file(root,freezePath).sha256}],dynamic:true});
  }
  return out;
}
export function nativeUsageMetadata(root,events){
  const graph=json(root,'dashboard/pricing/usage-source-bindings.json'),out={};
  if(graph?.run_id!==path.basename(path.resolve(root)))return out;
  for(const binding of [...(graph.entries||[]),...discoveredBindings(root,graph,events)]){
    if(!binding.proofs?.length||!binding.proofs.every(p=>file(root,p.path)?.sha256===p.sha256))continue;
    const sourceFacts=binding.verified_facts?{facts:binding.verified_facts}:binding.facts_path?json(root,binding.facts_path):null;
    const wires=new Map();
    for(const fact of sourceFacts?.facts||[])for(const [index,w] of (fact.wire||[]).entries()){
      if(binding.dynamic&&fact.receipt?.model!==w.requested_model)continue;
      const tid=fact.trial_id||fact.receipt?.trial_id;
      for(const id of [w.response_id,w.request_sha256,binding.request_id_prefix?binding.request_id_prefix+tid+'-usage-'+index:null,binding.dynamic?'wire-index:'+index:null].filter(Boolean))wires.set(tid+'|'+id,w);
    }
    for(const e of events){
      const p=e.payload||{};if(e.type!=='usage'||e.run_id!==graph.run_id||!p.role?.startsWith('native_'))continue;
      let wire,proof;
      // New publishers can reuse a verified receipt/config graph without a new source-id allowlist.
      if(binding.receipt_prefix&&p.receipt_path?.startsWith(binding.receipt_prefix)&&Number.isSafeInteger(p.wire_index)){
        const raw=file(root,p.receipt_path);
        if(raw?.sha256!==p.receipt_sha256)continue;
        try{raw.parsed??=JSON.parse(raw.text);wire=raw.parsed.wire?.[p.wire_index];}catch{continue;}
        proof={path:p.receipt_path,wire_index:p.wire_index};
      }else if((e.source_id===binding.source_id||binding.dynamic&&e.candidate_id===binding.candidate_id&&e.split!=='holdout')&&sourceFacts){
        wire=wires.get(e.attempt_id+'|'+p.request_id)||wires.get(e.attempt_id+'|'+p.request_sha256);
        if(!wire&&binding.dynamic&&p.request_id===e.event_id){const index=/-usage-(\d+)$/.exec(e.event_id)?.[1];if(index!==undefined)wire=wires.get(e.attempt_id+'|wire-index:'+index);}
        proof={path:binding.facts_path,trial_id:e.attempt_id};
      }
      if(!wire||wire.requested_model!==e.model||wire.at!==e.occurred_at)continue;
      if(wire.response_id&&wire.response_id!==p.request_id)continue;
      if(p.request_sha256&&p.request_sha256!==wire.request_sha256)continue;
      // Metadata enrichment cannot silently correct or overwrite raw numerical usage.
      const u=wire.usage||{};if([['input_tokens','prompt_tokens'],['output_tokens','completion_tokens'],['total_tokens','total_tokens']].some(([a,b])=>p[a]!=null&&p[a]!==u[b]))continue;
      out[p.request_id||e.event_id]={actual_provider:binding.provider,actual_provider_id:binding.actual_provider_id,response_model:wire.response_model||null,configured_model:wire.requested_model,enable_thinking:wire.enable_thinking,request_status:wire.http_status,credential_alias:binding.credential_alias,credential_alias_kind:binding.credential_alias_kind,attribution_evidence:{basis:binding.dynamic?'discovered_owned_freeze_worker_and_request_endpoint':'matched_native_request_and_verified_endpoint_source',...proof,config_proofs:binding.proofs.map(x=>x.path)}};
    }
  }
  return out;
}
