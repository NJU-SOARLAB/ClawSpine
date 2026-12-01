/** Read-only compatibility for the original ModelTrace / AIG evidence page. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const id=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const target=model=>/^gpt-6(?:[.-]|$)/i.test(String(model||'').replace(/^openai\//,''));
const safeTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?value:null;
const unique=values=>[...new Set(values.filter(Boolean))];
const counts=()=>({UNKNOWN:0,PROBATIONARY:0,VERIFIED:0,SUSPECT:0,QUARANTINED:0});

export function legacyIntegrity(snapshot) {
  if(snapshot.integrity?.epochs&&snapshot.integrity?.probe_cost)return {...snapshot.integrity,presentation:{mode:'current',run_id:snapshot.run?.id,as_of:snapshot.generated_at,read_only:true}};
  const sessions=(snapshot.dashboard?.sessions||[]).filter(s=>target(s.model));
  const receipts=(snapshot.dashboard?.usage_timeline||[]).filter(r=>target(r.model));
  const groups=new Map();
  const group=(provider,model)=>{const key=JSON.stringify([provider||'unknown',model]);if(!groups.has(key))groups.set(key,{provider:provider||'unknown',model,sessions:[],receipts:[]});return groups.get(key);};
  for(const s of sessions)group(s.provider,s.model).sessions.push(s);
  for(const r of receipts)group(r.provider,r.model).receipts.push(r);
  const epochs=[...groups.values()].map(g=>{
    const times=[...g.sessions.flatMap(s=>[s.started_at,s.ended_at]),...g.receipts.map(r=>r.at)].filter(safeTime).sort();
    return {epoch_id:'binding-'+id([snapshot.run?.id,g.provider,g.model]),start_time:times[0]||snapshot.generated_at,end_time:null,
      requested_model:g.model,returned_model:null,provider:g.provider,protocol:null,
      route_fingerprint:null,identity_status:'UNKNOWN',serving_integrity_status:'UNKNOWN',provenance_status:'UNKNOWN',integrity_state:'UNKNOWN',
      binding_kind:'persisted_execution_model_and_usage_receipts',binding_status:'OBSERVED',
      binding_evidence:{session_ids:unique(g.sessions.map(s=>s.id)),attempt_ids:unique([...g.sessions.map(s=>s.attempt_id),...g.receipts.map(r=>r.attempt_id)]),usage_receipts:g.receipts.length,last_observed_at:times.at(-1)||null},
      calls:0,successful_calls:0,observed_usage_receipts:g.receipts.length,anomalies:[],route_change:false,
      last_verified_at:null,last_known_good_at:null,first_suspect_at:null,next_known_good_at:null,
      last_verification:null,last_aig:null,verification_freshness:'UNOBSERVED',check_status:'NOT_RUN'};
  }).sort((a,b)=>String(b.start_time).localeCompare(String(a.start_time)));
  const primary=epochs.find(e=>e.binding_evidence.session_ids.length)||epochs[0];
  return {schema_version:1,enabled:true,counts:counts(),counts_basis:'recorded_independent_application_responses_excluding_probes',epochs,routes_configured:0,
    route_discovery:primary?{status:'OBSERVED_EXECUTION_BINDING',epoch_id:primary.epoch_id,provider:primary.provider,model:primary.requested_model,evidence:'Current-run persisted session/model/provider binding; endpoint/key fingerprint and identity verification unavailable'}:null,
    excluded_summary_observations:receipts.length,quarantined_runs:0,
    dimensions:Object.fromEntries(['identity_status','serving_integrity_status','provenance_status'].map(k=>[k,{UNKNOWN:epochs.length}])),
    probe_cost:{integrity_probe_requests:0,integrity_input_tokens:0,integrity_output_tokens:0,integrity_cost_usd:0,unpriced_requests:0},
    aig:{enabled:false,runtime_algorithm:'quick',periodic_check:false,capabilities:{quick:false,full:false,pamela:false,qtest:false},cost:{aig_checker_requests:0,aig_probe_requests:0,aig_input_tokens:0,aig_output_tokens:0,aig_cost:0}},
    policy:{target_model_prefixes:['gpt-6'],scope_label:'GPT-6 only',ignore_unbound_historical:true,ttl_minutes:30,fast_min_confidence:0.55,full_min_confidence:0.75},
    audit:epochs.map(e=>({at:e.start_time,action:'PERSISTED_EXECUTION_BINDING',state:'UNKNOWN',reason:`${e.provider} / ${e.requested_model}; ${e.binding_evidence.session_ids.length} sessions, ${e.observed_usage_receipts} receipts; not a ModelTrace/AIG verification`})),
    integration:{passive:'current_run_persisted_facts',active:'not_started',evolution_gate:'unchanged',historical_responses:'immutable'},
    presentation:{mode:'current',run_id:snapshot.run?.id||null,as_of:snapshot.generated_at,read_only:true,
      note:'本轮模型、Provider 与会话绑定已接入；完整 ModelTrace / AIG 功能区保留。尚无本轮指纹和服务探针结果，查看历史可读取原有完整检测记录。'},
  };
}

export function archivedIntegrity(root) {
  const snapshot=JSON.parse(fs.readFileSync(path.join(root,'reports/report_snapshot.json'),'utf8'));
  if(!snapshot.integrity?.epochs||!snapshot.integrity?.probe_cost)throw Object.assign(new Error('Archived integrity projection unavailable'),{status:404});
  return {...snapshot.integrity,presentation:{mode:'archive',run_id:snapshot.run?.id||snapshot.run_id||path.basename(root),as_of:snapshot.generated_at||snapshot.integrity.generated_at||null,read_only:true,
    note:'72 小时历史检测记录：原 ModelTrace 指纹、AIG 服务检测、隔离状态与审计完整保留；这些结论属于标注的历史路由和时点，不代表本轮结果。'}};
}

/** Explicitly linked earlier evidence stays outside the current run's verdicts/costs. */
export function referencedIntegrity(reference, currentRunId) {
  if(!reference?.root || !path.isAbsolute(reference.root))throw Object.assign(new Error('No prior integrity reference configured'),{status:404});
  const file=path.join(reference.root,'reports/integrity-current.json');
  let value;
  try{value=JSON.parse(fs.readFileSync(file,'utf8'));}
  catch(error){if(error.code==='ENOENT')throw Object.assign(new Error('Prior integrity evidence unavailable'),{status:404});throw error;}
  if(!Array.isArray(value.epochs)||!value.probe_cost)throw Object.assign(new Error('Invalid prior integrity evidence'),{status:503});
  const sourceRunId=value.presentation?.run_id||path.basename(reference.root);
  if(reference.run_id&&reference.run_id!==sourceRunId)throw Object.assign(new Error('Prior integrity run identity mismatch'),{status:409});
  return {...value,manual_check:{...value.manual_check,enabled:false,periodic:false},
    presentation:{...value.presentation,mode:'archive',read_only:true,run_id:sourceRunId,
      as_of:value.presentation?.as_of||value.manual_check?.finished_at||null,
      source_path:file,reference_for_run_id:currentRunId||null,verification_freshness:'HISTORICAL_REFERENCE',
      note:'此前运行的真实 ModelTrace / AIG 检测，仅作历史参考；保留原路由、凭据摘要与检测时间，不证明本轮路由已经验证，也不计入本轮检测费用。'}};
}
