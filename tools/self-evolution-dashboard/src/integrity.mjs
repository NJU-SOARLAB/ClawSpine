import {modeltraceMatch} from './modeltrace-policy.mjs';
import {integrityHistory} from './integrity-history.mjs';
import {IntegrityChecks} from './integrity-checks.mjs';
import {evaluateAIGPolicy} from './integrity-policy.mjs';
/** Durable integrity sidecar. Never rewrites source events or model responses. */
import fs from 'node:fs';
import {createHash,randomUUID} from 'node:crypto';
const hash=v=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
const iso=()=>new Date().toISOString();
const fields='timestamp experiment_id run_id agent_id provider base_url_hash api_key_sha256 requested_model returned_model response_id protocol reasoning_effort temperature top_p max_output_tokens system_prompt_hash agent_prompt_hash harness_version git_sha input_tokens cached_input_tokens output_tokens reasoning_tokens provider_reported_total_tokens finish_reason http_status ttft_ms latency_ms tokens_per_second streaming provenance_basis route_config_hash'.split(' ');
export function provenance(raw){
  const p=Object.fromEntries(fields.map(k=>[k,raw[k]??null]));
  if(raw.base_url){const u=new URL(raw.base_url);u.username='';u.password='';u.search='';u.hash='';p.base_url_hash=hash(u.href.replace(/\/+$/,''));}
  if(raw.api_key)p.api_key_sha256=hash(raw.api_key);
  for(const k of ['system_prompt','agent_prompt'])if(raw[k]!=null)p[k+'_hash']=hash(raw[k]);
  p.route_fingerprint=p.base_url_hash&&p.api_key_sha256&&p.requested_model&&p.protocol?hash([p.base_url_hash,p.requested_model,p.api_key_sha256,p.protocol]):null;
  // Explicit allowlist; arbitrary backend headers can contain credentials.
  p.response_headers=Object.fromEntries(['x-request-id','request-id','x-model','x-backend','x-cache'].filter(k=>raw.response_headers?.[k]!=null).map(k=>[k,String(raw.response_headers[k]).slice(0,256)]));
  return p;
}
export function classifyTrace(result,claimed,mode,config){
  if(!result||!result.results?.some(r=>r.model===claimed)||result.used_outputs!==(mode==='FULL'?config.full_queries:config.fast_queries)||!Number.isFinite(result.probability))return 'MODELTRACE_INCONCLUSIVE';
  const match=result.prediction===claimed;
  if(mode==='FAST')return match&&result.probability>=config.fast_min_confidence?'FAST_PASS':'FAST_SUSPECT';
  return result.probability>=config.full_min_confidence?(match?'MODELTRACE_PASS':'MODELTRACE_FAIL'):'MODELTRACE_INCONCLUSIVE';
}
export function ewma(previous,value,alpha){if(!previous)return {n:1,mean:value,variance:0};const delta=value-previous.mean;return {n:previous.n+1,mean:previous.mean+alpha*delta,variance:(1-alpha)*(previous.variance+alpha*delta*delta)};}
export function integrityState(e){
  if(e.identity_status==='FAILED'||e.serving_integrity_status==='FAILED')return 'QUARANTINED';
  if(e.identity_status==='SUSPECT'||e.serving_integrity_status==='SUSPECT'||e.provenance_status==='ANOMALOUS')return 'SUSPECT';
  if(e.verification_freshness==='STALE')return e.route_fingerprint?'PROBATIONARY':'UNKNOWN';
  if(e.identity_status==='VERIFIED'&&e.serving_integrity_status==='VERIFIED'&&e.provenance_status==='STABLE')return 'VERIFIED';
  return e.route_fingerprint?'PROBATIONARY':'UNKNOWN';
}
export class IntegrityGuard{
  // The controller shares this database: wait for its writes before migrations too.
  constructor(db,config){this.db=db;this.config=config;db.exec('PRAGMA busy_timeout=10000');db.exec(fs.readFileSync(new URL('../migrations/001-integrity.sql',import.meta.url),'utf8'));
    db.exec(fs.readFileSync(new URL('../migrations/002-integrity-checks.sql',import.meta.url),'utf8'));this.checks=new IntegrityChecks(this);
    for(const row of db.prepare('SELECT body FROM integrity_epochs').all()){
      const e=JSON.parse(row.body);if(e.integrity_dimensions_version===2)continue;
      e.integrity_dimensions_version=2;e.identity_status='UNKNOWN';e.serving_integrity_status='UNKNOWN';e.provenance_status=e.anomalies?.length?'ANOMALOUS':e.route_change?'CHANGED':'STABLE';
      if(e.integrity_state==='QUARANTINED')e.identity_status='FAILED';
      e.integrity_state=integrityState(e);this.save(e);
      db.prepare('UPDATE integrity_calls SET eligible_for_self_evolution=0 WHERE epoch_id=?').run(e.epoch_id);
      this.audit(e.epoch_id,'INDEPENDENT_DIMENSIONS_MIGRATION');
    }
  }
  inScope(model){const name=String(model||'').toLowerCase().replace(/^openai\//,'');return this.config.target_model_prefixes.some(p=>name===p||name.startsWith(p+'-')||name.startsWith(p+'.'));}
  audit(epoch_id,action,details={}){this.db.prepare('INSERT INTO integrity_audit(epoch_id,at,body) VALUES(?,?,?)').run(epoch_id,iso(),JSON.stringify({action,...details}));}
  epoch(id){const r=this.db.prepare('SELECT body FROM integrity_epochs WHERE id=?').get(id);return r?JSON.parse(r.body):null;}
  save(e){this.db.prepare('INSERT INTO integrity_epochs VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body').run(e.epoch_id,e.scope,e.signature,JSON.stringify(e));}
  ingest(events,metadata={}){
    this.db.exec('BEGIN IMMEDIATE');try{
      for(const e of [...events].filter(e=>e.type==='usage'&&e.payload?.request_purpose!=='integrity_probe').sort((a,b)=>String(a.occurred_at).localeCompare(String(b.occurred_at))||a.event_id.localeCompare(b.event_id))){
        if(e.source_id==='codex-supervisor'&&e.payload?.role==='outer_codex'||e.payload?.usage_basis==='session_cumulative_checkpoint'){this.db.prepare('INSERT OR IGNORE INTO integrity_excluded_observations VALUES(?,?)').run(e.event_id,'session_summary_not_provider_request');continue;}
        if(this.db.prepare('SELECT 1 FROM integrity_calls WHERE id=?').get(e.event_id))continue;
        const p=e.payload||{},m=metadata[p.request_id||e.event_id]||{};
        // Metadata omissions stay null, never substitute a source label for an endpoint/key.
        this.observe(e.event_id,{...p,...m,timestamp:e.occurred_at,experiment_id:e.run_id,run_id:e.attempt_id||p.session_id||e.run_id,agent_id:p.agent_id||p.role||null,provider:m.actual_provider||p.provider||null,requested_model:m.configured_model||e.model,returned_model:m.response_model||p.returned_model||null,response_id:p.response_id||null,provider_reported_total_tokens:p.total_tokens,http_status:m.http_status||m.request_status||p.http_status},[e.run_id,e.source_id,p.role,e.model].join('|'));
      }
      this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  registerRoute(raw,scope){
    const p=provenance(raw),signature=hash([p.route_fingerprint,p.returned_model,p.protocol,p.route_config_hash]);
    if(!p.route_fingerprint||!this.inScope(p.requested_model))throw new Error('INVALID_ROUTE_BINDING');
    const prior=this.db.prepare('SELECT body FROM integrity_epochs WHERE scope=?').all(scope).map(r=>JSON.parse(r.body)).find(e=>!e.end_time);
    if(prior?.signature===signature)return prior;
    const at=iso();if(prior){prior.end_time=at;this.save(prior);}
    const e={epoch_id:randomUUID(),scope,signature,route_fingerprint:p.route_fingerprint,start_time:at,end_time:null,integrity_dimensions_version:2,identity_status:'UNKNOWN',serving_integrity_status:'UNKNOWN',provenance_status:prior?'CHANGED':'STABLE',integrity_state:'PROBATIONARY',requested_model:p.requested_model,returned_model:p.returned_model,provider:p.provider,protocol:p.protocol,base_url_hash:p.base_url_hash,api_key_sha256:p.api_key_sha256,route_config_hash:p.route_config_hash,last_verified_at:null,verification_expiry:null,last_known_good_at:null,first_suspect_at:null,next_known_good_at:null,calls:0,successful_calls:0,anomalies:[],baseline:{},route_change:!!prior,binding_kind:'current_configured_route',not_historical_attestation:true};
    this.save(e);this.audit(e.epoch_id,'ROUTE_BOUND',{previous_epoch_id:prior?.epoch_id||null,source:'explicit_supervisor_profile'});return e;
  }
  observe(id,raw,scope){
    if(this.db.prepare('SELECT 1 FROM integrity_calls WHERE id=?').get(id))return;
    const p=provenance(raw),at=p.timestamp||iso(),signature=hash([p.route_fingerprint,p.returned_model,p.protocol,p.route_config_hash]);
    const rows=this.db.prepare('SELECT body FROM integrity_epochs WHERE scope=?').all(scope).map(r=>JSON.parse(r.body));
    let e=rows.find(x=>!x.end_time);
    if(!e||e.signature!==signature){
      if(e){e.end_time=at;this.save(e);}
      const previous=e;
      e={epoch_id:randomUUID(),scope,signature,route_fingerprint:p.route_fingerprint,start_time:at,end_time:null,integrity_dimensions_version:2,identity_status:'UNKNOWN',serving_integrity_status:'UNKNOWN',provenance_status:previous?'CHANGED':'STABLE',integrity_state:p.route_fingerprint?'PROBATIONARY':'UNKNOWN',requested_model:p.requested_model,returned_model:p.returned_model,provider:p.provider,protocol:p.protocol,base_url_hash:p.base_url_hash,api_key_sha256:p.api_key_sha256,last_verified_at:null,verification_expiry:null,last_known_good_at:null,first_suspect_at:null,next_known_good_at:null,calls:0,successful_calls:0,anomalies:[],baseline:{},route_change:!!previous};
      if(previous)e.anomalies.push('route_or_response_model_changed');
      this.save(e);this.audit(e.epoch_id,'EPOCH_CREATED',{previous_epoch_id:previous?.epoch_id||null});
    }
    if(e.integrity_state==='VERIFIED'&&at>=e.verification_expiry){e.verification_freshness='STALE';e.integrity_state=integrityState(e);this.audit(e.epoch_id,'TTL_EXPIRED');}
    const anomalies=[];
    if(p.input_tokens!=null&&p.output_tokens!=null&&p.provider_reported_total_tokens!=null&&p.input_tokens+p.output_tokens!==p.provider_reported_total_tokens)anomalies.push('token_accounting_inconsistent');
    if(raw.stream_integrity_error)anomalies.push('stream_integrity_error');
    if(p.http_status>=400)anomalies.push('http_response_error');
    const c=this.config.passive;
    for(const field of ['input_tokens','ttft_ms','latency_ms','tokens_per_second']){
      const value=p[field],b=e.baseline[field];
      // Input size varies with real prompts: only compare identical prompt hashes.
      if(field==='input_tokens'&&(!p.agent_prompt_hash||e.baseline_prompt!==p.agent_prompt_hash))continue;
      if(Number.isFinite(value)&&b?.n>=c.minimum_samples&&Math.abs(value-b.mean)>Math.max(c.sigma*Math.sqrt(b.variance),Math.abs(b.mean)*c.relative_shift))anomalies.push(field+'_regime_shift');
    }
    if(anomalies.length){e.anomalies=[...new Set([...e.anomalies,...anomalies])];e.first_suspect_at??=at;e.provenance_status='ANOMALOUS';if(e.integrity_state!=='QUARANTINED')e.integrity_state='SUSPECT';this.audit(e.epoch_id,'PASSIVE_ANOMALY',{call_id:id,anomalies});}
    if(e.integrity_state==='VERIFIED')for(const field of ['input_tokens','ttft_ms','latency_ms','tokens_per_second'])if(Number.isFinite(p[field])){e.baseline[field]=ewma(e.baseline[field],p[field],this.config.passive.ewma_alpha);if(field==='input_tokens')e.baseline_prompt=p.agent_prompt_hash;}
    e.calls++;if(p.http_status>=200&&p.http_status<300||raw.response_observed===true)e.successful_calls++;
    const state=e.integrity_state;
    this.db.prepare('INSERT INTO integrity_calls VALUES(?,?,?,?,?,?,?,?,?)').run(id,e.epoch_id,p.run_id,at,state,state,['VERIFIED','PROBATIONARY'].includes(state)?1:0,state==='VERIFIED'?1:0,JSON.stringify(p));this.save(e);
    return e;
  }
  expire(now=iso()){
    for(const row of this.db.prepare('SELECT body FROM integrity_epochs').all()){
      const e=JSON.parse(row.body);if(!e.verification_expiry||e.verification_expiry>now)continue;
      if(e.verification_freshness==='STALE')continue;
      // Recover the last positive identity lost by the old TTL implementation; never recover a mismatch.
      if(e.identity_status==='UNKNOWN'&&['FAST_PASS','MODELTRACE_PASS'].includes(e.last_verification?.verdict))e.identity_status='VERIFIED';
      e.verification_freshness='STALE';e.integrity_state=integrityState(e);this.save(e);this.audit(e.epoch_id,'VERIFICATION_STALE',{last_verified_at:e.last_verified_at});
    }
  }
  due(e,now=Date.now()){
    if(!this.inScope(e.requested_model)||e.end_time||!e.route_fingerprint)return false;
    const job=this.checks.recover(e.epoch_id,now);if(job?.status==='RUNNING')return false;
    if(job?.status==='INTERRUPTED')return true;
    if(e.next_retry_at)return now>=Date.parse(e.next_retry_at);
    if(e.anomalies.length&&e.anomaly_checked!==hash(e.anomalies))return true;
    if(!e.last_attempt_at)return true;
    // Old interrupted attempts have no durable completion; don't consume another 100 calls.
    if(!job&&e.last_attempt_at>(e.last_verification?.timestamp||''))return true;
    const interval=now-Date.parse(e.last_attempt_at)>=this.config.scheduler.min_interval_minutes*60000;
    const calls=e.successful_calls-(e.calls_at_completed??e.calls_at_verification??0);
    return interval&&(calls>=this.config.scheduler.max_calls_between_checks||calls>0&&now>=Date.parse(e.verification_expiry||e.last_verified_at||'1970-01-01'));
  }
  begin(id){const e=this.epoch(id);e.last_attempt_at=iso();this.save(e);return e;}
  aigProgress(id,progress){const e=this.epoch(id);e.aig_progress=progress;this.save(e);}
  verify(id,mode,result,aig=null,{check_token}={}){
    this.db.exec('BEGIN IMMEDIATE');try{
    if(check_token){const job=this.checks.get(id);if(job?.token!==check_token||job.status!=='RUNNING'||Date.parse(job.lease_until)<=Date.now())throw new Error('STALE_CHECK_RESULT');}
    const e=this.epoch(id);if(!e)throw new Error('Unknown epoch');
    const match=modeltraceMatch(result,e.requested_model,this.config.decision_policy?.modeltrace);
    const at=iso(),verdict=match?(match.status==='VERIFIED'?(mode==='FULL'?'MODELTRACE_PASS':'FAST_PASS'):match.status==='SUSPECT'?'FAST_SUSPECT':'MODELTRACE_INCONCLUSIVE'):classifyTrace(result,e.requested_model,mode,this.config.modeltrace),previous=e.integrity_state;
    if(verdict==='MODELTRACE_FAIL')e.identity_status='FAILED';
    else if(verdict==='MODELTRACE_PASS'||verdict==='FAST_PASS'){
      if(e.identity_status!=='FAILED'||mode==='FULL')e.identity_status='VERIFIED';e.verification_freshness='FRESH';
    }else if(e.identity_status!=='FAILED'){if(verdict==='FAST_SUSPECT')e.identity_status='SUSPECT';else {e.verification_freshness='STALE';if(e.identity_status!=='VERIFIED')e.identity_status='UNKNOWN';}}
    if(aig){
      e.last_aig=aig;e.last_aig_at=at;e.aig_policy=evaluateAIGPolicy(aig,this.config.decision_policy);
      if(e.serving_integrity_status!=='FAILED'||['VERIFIED','FAILED'].includes(e.aig_policy.serving_integrity_status))e.serving_integrity_status=e.aig_policy.serving_integrity_status;
    }
    if(e.identity_status==='VERIFIED'&&e.serving_integrity_status==='VERIFIED'){
      e.provenance_status='STABLE';e.anomalies=[];
    }
    e.integrity_state=integrityState(e);
    const record={mode,verdict,modeltrace_match:match,claimed_model:e.requested_model,result,aig,timestamp:at,identity_status:e.identity_status,serving_integrity_status:e.serving_integrity_status,provenance_status:e.provenance_status};
    this.db.prepare('INSERT INTO integrity_verifications(epoch_id,at,body) VALUES(?,?,?)').run(id,at,JSON.stringify(record));
    e.last_verification=record;
    if(e.integrity_state==='QUARANTINED'){
      if(e.next_known_good_at){e.first_suspect_at=at;e.quarantine_start=e.last_known_good_at||e.start_time;}e.first_suspect_at??=at;e.quarantine_start??=e.last_known_good_at||e.start_time;e.next_known_good_at=null;
      this.db.prepare("UPDATE integrity_calls SET state='QUARANTINED',eligible_for_science=0,eligible_for_self_evolution=0 WHERE epoch_id=? AND at>=?").run(id,e.quarantine_start);
    }else if(e.integrity_state==='VERIFIED'){
      if(previous==='QUARANTINED')e.next_known_good_at=at;
      e.last_verified_at=at;e.last_known_good_at=at;e.verification_expiry=new Date(Date.parse(at)+this.config.scheduler.verification_ttl_minutes*60000).toISOString();e.calls_at_verification=e.successful_calls;
      this.db.prepare("UPDATE integrity_calls SET state='VERIFIED',eligible_for_science=1,eligible_for_self_evolution=1 WHERE epoch_id=? AND (state='PROBATIONARY' OR (?='FULL' AND state='SUSPECT'))").run(id,mode);
    }else if(e.integrity_state==='SUSPECT'){
      e.first_suspect_at??=at;
      this.db.prepare("UPDATE integrity_calls SET state='SUSPECT',eligible_for_science=0,eligible_for_self_evolution=0 WHERE epoch_id=? AND at>=? AND state!='QUARANTINED'").run(id,e.last_known_good_at||e.start_time);
    }
    this.save(e);this.audit(id,'VERIFICATION',{mode,verdict,state:e.integrity_state,identity_status:e.identity_status,serving_integrity_status:e.serving_integrity_status,provenance_status:e.provenance_status});this.db.exec('COMMIT');return record;
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  reassessStoredPolicy(){
    const policy=this.config.decision_policy;if(!policy)return;
    for(const row of this.db.prepare('SELECT body FROM integrity_epochs').all()){
      const e=JSON.parse(row.body);if(!this.inScope(e.requested_model)||!e.last_aig||e.applied_policy_version===policy.version)continue;
      const previous=e.integrity_state,decision=evaluateAIGPolicy(e.last_aig,policy);
      this.db.exec('BEGIN IMMEDIATE');try{
        e.aig_policy=decision;e.applied_policy_version=policy.version;
        // Reclassify only the known counting heuristic; never clear a true model mismatch or other failures.
        if(decision.warnings.length&&decision.serving_integrity_status==='VERIFIED'){
          e.serving_integrity_status='VERIFIED';e.integrity_state=integrityState(e);
          if(e.integrity_state==='VERIFIED'){
            const verifiedAt=e.last_verification.timestamp;
            e.last_verified_at=verifiedAt;e.last_known_good_at=verifiedAt;e.next_known_good_at=verifiedAt;
            e.verification_expiry=new Date(Date.parse(verifiedAt)+this.config.scheduler.verification_ttl_minutes*60000).toISOString();
            e.quarantine_resolution={at:iso(),reason:'User policy: token estimate delta alone is advisory',previous_state:previous,policy_version:policy.version};
            // No historical opaque calls are promoted; only evidence-bound calls after this route was established.
            this.db.prepare("UPDATE integrity_calls SET state='VERIFIED',eligible_for_science=1,eligible_for_self_evolution=1 WHERE epoch_id=? AND state='QUARANTINED'").run(e.epoch_id);
          }
        }
        this.save(e);this.audit(e.epoch_id,'POLICY_REASSESSMENT',{previous_state:previous,state:e.integrity_state,policy_version:policy.version,reason:'User requested token-only warning and identity-match classification; upstream results retained'});this.db.exec('COMMIT');
      }catch(error){this.db.exec('ROLLBACK');throw error;}
    }
  }
  recordAIG(id,result){
    this.db.prepare('INSERT INTO integrity_probes(epoch_id,at,body) VALUES(?,?,?)').run(id,iso(),JSON.stringify({kind:'aig',request_purpose:'integrity_probe',...result}));
  }
  startProbe(id,kind,check_token){
    const body={request_purpose:'integrity_probe',kind,status:'IN_FLIGHT',check_token,input_tokens:null,output_tokens:null,cost_usd:null};
    return Number(this.db.prepare('INSERT INTO integrity_probes(epoch_id,at,body) VALUES(?,?,?)').run(id,iso(),JSON.stringify(body)).lastInsertRowid);
  }
  finishProbe(probeId,p){
    const row=this.db.prepare('SELECT body FROM integrity_probes WHERE id=?').get(probeId);if(!row)return;
    const body=JSON.parse(row.body);Object.assign(body,{status:p.status||'PASS',input_tokens:p.input_tokens??null,output_tokens:p.output_tokens??null,cost_usd:p.cost_usd??null});
    this.db.prepare('UPDATE integrity_probes SET body=? WHERE id=?').run(JSON.stringify(body),probeId);
  }
  probe(id,p){const safe={request_purpose:'integrity_probe',kind:p.kind,status:p.status,input_tokens:p.input_tokens??null,output_tokens:p.output_tokens??null,cost_usd:p.cost_usd??null};this.db.prepare('INSERT INTO integrity_probes(epoch_id,at,body) VALUES(?,?,?)').run(id,iso(),JSON.stringify(safe));}
  release(id,reviewer,reason){
    if(!reviewer?.trim()||!reason?.trim())throw new Error('Reviewer and reason required');
    if(!this.epoch(id))throw new Error('Unknown epoch');
    this.db.exec('BEGIN IMMEDIATE');try{
      const rows=this.db.prepare("SELECT id,state FROM integrity_calls WHERE epoch_id=? AND state='QUARANTINED'").all(id);
      this.db.prepare("UPDATE integrity_calls SET state='VERIFIED',eligible_for_science=1,eligible_for_self_evolution=1 WHERE epoch_id=? AND state='QUARANTINED'").run(id);
      this.audit(id,'MANUAL_RELEASE',{reviewer,reason,previous_state:'QUARANTINED',call_ids:rows.map(r=>r.id)});this.db.exec('COMMIT');
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  ignoredHistorical(row){
    const policy=this.config.decision_policy,p=JSON.parse(row.body);
    return policy?.ignore_unbound_historical===true&&!p.route_fingerprint&&Date.parse(row.at||p.timestamp)<Date.parse(policy.historical_ignore_before);
  }
  runIntegrity(runId,model=null){
    const all=this.db.prepare('SELECT id,epoch_id,at,state,state_at_execution,eligible_for_science,eligible_for_self_evolution,body FROM integrity_calls WHERE run_id=?').all(runId);
    const excluded=new Set(this.db.prepare('SELECT id FROM integrity_excluded_observations').all().map(r=>r.id));
    const targeted=all.filter(r=>!excluded.has(r.id)&&this.inScope(JSON.parse(r.body).requested_model));
    const rows=targeted.filter(r=>!this.ignoredHistorical(r));
    if(targeted.length&&!rows.length)return {integrity_required:false,integrity_exemption:'historical_provenance_unavailable_ignored',integrity_state:'UNKNOWN',integrity_state_at_execution:'UNKNOWN',integrity_epoch_ids:[],eligible_for_science:true,eligible_for_self_evolution:true};
    if(!rows.length&&(all.some(r=>!excluded.has(r.id))||model&&!this.inScope(model)))return {integrity_required:false,integrity_exemption:'outside_gpt6_scope',integrity_state:'UNKNOWN',integrity_state_at_execution:'UNKNOWN',integrity_epoch_ids:[],eligible_for_science:true,eligible_for_self_evolution:true};
    const order=['VERIFIED','PROBATIONARY','UNKNOWN','SUSPECT','QUARANTINED'];
    return {integrity_required:true,integrity_epoch_ids:[...new Set(rows.map(r=>r.epoch_id))],integrity_state_at_execution:rows.length?order[Math.max(...rows.map(r=>order.indexOf(r.state_at_execution)))]: 'UNKNOWN',integrity_state:rows.length?order[Math.max(...rows.map(r=>order.indexOf(r.state)))]: 'UNKNOWN',eligible_for_science:rows.length>0&&rows.every(r=>r.eligible_for_science===1),eligible_for_self_evolution:rows.length>0&&rows.every(r=>r.eligible_for_self_evolution===1)};
  }
  gate(candidateId,runIds,commit=false){
    if(!Array.isArray(runIds)||!runIds.length)throw new Error('Explicit evidence runs required');
    this.db.exec('BEGIN IMMEDIATE');try{
      const runs=runIds.map(id=>({id,...this.runIntegrity(id)}));
      const state=runs.some(r=>['SUSPECT','QUARANTINED'].includes(r.integrity_state))?'REJECT_CONTAMINATED':runs.every(r=>r.eligible_for_self_evolution)?(commit?'COMMIT':'ELIGIBLE'):'PENDING_INTEGRITY';
      const body={candidate_id:candidateId,state,run_ids:runIds,at:iso()};
      this.db.prepare('INSERT INTO integrity_candidates VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state,body=excluded.body').run(candidateId,state,JSON.stringify(body));this.audit(null,'EVOLUTION_GATE',body);this.db.exec('COMMIT');return body;
    }catch(e){this.db.exec('ROLLBACK');throw e;}
  }
  snapshot(){
    this.reassessStoredPolicy();this.expire();
    const allEpochs=this.db.prepare('SELECT body FROM integrity_epochs').all().map(r=>JSON.parse(r.body)).filter(e=>this.inScope(e.requested_model));
    const targetIds=new Set(allEpochs.map(e=>e.epoch_id));
    const excluded=new Set(this.db.prepare('SELECT id FROM integrity_excluded_observations').all().map(r=>r.id));
    const scopedCalls=this.db.prepare('SELECT id,epoch_id,run_id,at,state,body FROM integrity_calls').all().filter(r=>!excluded.has(r.id)&&targetIds.has(r.epoch_id)&&!this.ignoredHistorical(r));
    const visibleIds=new Set(scopedCalls.map(r=>r.epoch_id));
    const epochs=allEpochs.filter(e=>e.route_fingerprint||visibleIds.has(e.epoch_id));
    const epochIds=new Set(epochs.map(e=>e.epoch_id));
    const calls=Object.entries(scopedCalls.reduce((o,r)=>{o[r.state]=(o[r.state]||0)+1;return o;},{})).map(([state,count])=>({state,count}));
    const allProbes=this.db.prepare('SELECT epoch_id,body FROM integrity_probes').all().filter(r=>epochIds.has(r.epoch_id)).map(r=>JSON.parse(r.body));
    const probes=allProbes.filter(p=>!['aig','capability_canary'].includes(p.kind)),aigProbes=allProbes.filter(p=>p.kind==='aig'),canaryProbes=allProbes.filter(p=>p.kind==='capability_canary');
    const reported=(key)=>aigProbes.some(p=>p.cost?.[key]!=null)?aigProbes.reduce((n,p)=>n+(p.cost?.[key]||0),0):aigProbes.length?null:0;
    const aigCost={aig_checker_requests:aigProbes.length,aig_probe_requests:reported('aig_probe_requests'),aig_input_tokens:reported('aig_input_tokens'),aig_output_tokens:reported('aig_output_tokens'),aig_cost:aigProbes.length?null:0,coverage:'reported_audit_tokens_only',unpriced_checks:aigProbes.length};
    const costs=probes.filter(p=>p.cost_usd!==null),counts=Object.fromEntries(['UNKNOWN','PROBATIONARY','VERIFIED','SUSPECT','QUARANTINED'].map(k=>[k,calls.find(c=>c.state===k)?.count||0]));
    const check_history=integrityHistory(this.db.prepare('SELECT id,epoch_id,at,body FROM integrity_verifications ORDER BY id').all(),this.db.prepare('SELECT epoch_id,at,body FROM integrity_probes ORDER BY id').all(),epochs,this.config.decision_policy);
    return {schema_version:1,check_history,enabled:this.config.enabled,route_discovery:this.routeDiscovery??null,excluded_summary_observations:excluded.size,counts,epochs:epochs.map(({api_key_sha256,scope,baseline,...e})=>e).sort((a,b)=>b.start_time.localeCompare(a.start_time)),routes_configured:this.config.routes.filter(r=>this.inScope(r.model)).length,aig:{enabled:this.config.aig.enabled,runtime_algorithm:'quick',periodic_check:false,capabilities:{quick:true,full:this.config.aig.allow_manual_full,pamela:false,qtest:false},cost:aigCost},dimensions:Object.fromEntries(['identity_status','serving_integrity_status','provenance_status'].map(k=>[k,epochs.filter(e=>!e.end_time).reduce((out,e)=>{out[e[k]]=(out[e[k]]||0)+1;return out;},{})])),capability_cost:{requests:canaryProbes.length,input_tokens:canaryProbes.reduce((sum,p)=>sum+(p.input_tokens||0),0),output_tokens:canaryProbes.reduce((sum,p)=>sum+(p.output_tokens||0),0),cost_usd:canaryProbes.length?null:0},probe_cost:{integrity_probe_requests:probes.length,integrity_input_tokens:probes.reduce((s,p)=>s+(p.input_tokens||0),0),integrity_output_tokens:probes.reduce((s,p)=>s+(p.output_tokens||0),0),integrity_cost_usd:costs.length===probes.length?costs.reduce((s,p)=>s+p.cost_usd,0):null,unpriced_requests:probes.length-costs.length},quarantined_runs:new Set(scopedCalls.filter(r=>r.state==='QUARANTINED').map(r=>r.run_id)).size,audit:this.db.prepare('SELECT epoch_id,at,body FROM integrity_audit ORDER BY id DESC').all().filter(r=>!r.epoch_id||epochIds.has(r.epoch_id)).slice(0,30).map(r=>({at:r.at,...JSON.parse(r.body)})),policy:{target_model_prefixes:this.config.target_model_prefixes,scope_label:'GPT-6 only',ignore_unbound_historical:this.config.decision_policy?.ignore_unbound_historical===true,ttl_minutes:this.config.scheduler.verification_ttl_minutes,fast_min_confidence:this.config.modeltrace.fast_min_confidence,full_min_confidence:this.config.modeltrace.full_min_confidence},integration:{passive:'usage_ledger',active:this.config.routes.length?'configured':'awaiting_exact_route_binding',evolution_gate:'explicit_evidence_gate',historical_responses:'immutable'}};
  }
}
