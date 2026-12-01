/** Numeric usage projection. Source observations are immutable; corrections are explicit. */
import {usageSemantics,attributionAudit} from './usage-semantics.mjs';
import {parseInstant} from './time.mjs';
import {usageIdentity} from './usage-identity.mjs';
import {partitionSessionUsage} from './codex-usage-allocation.mjs';
import {priceUsageRows,aggregatePricing} from './pricing.mjs';
import {buildSubscriptionAccounts} from './quota-observations.mjs';
export const USAGE_VERSION='model-provider-deltas-v4-account-quota';
const number=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const fields=['input_tokens','output_tokens','total_tokens','cached_tokens','reasoning_tokens','cache_write_tokens'];
export function numericUsage(value={}){
  if(!value||typeof value!=='object')return {};
  const out={};for(const k of fields){const v=number(value[k]??value[k==='cached_tokens'?'cached_input_tokens':k==='reasoning_tokens'?'reasoning_output_tokens':k==='cache_write_tokens'?'cache_write_input_tokens':k]);if(v!==null)out[k]=v;}
  if(out.total_tokens===undefined&&out.input_tokens!==undefined&&out.output_tokens!==undefined)out.total_tokens=out.input_tokens+out.output_tokens;
  return out;
}
const at=x=>parseInstant(x.occurred_at||x.usage_observed_at||x.ended_at||x.started_at||'');
const sum=rows=>{
  const out={};for(const field of fields){const known=rows.map(r=>number(r[field])).filter(v=>v!==null);out[field==='total_tokens'?'known_total_tokens':field]=known.length?known.reduce((a,b)=>a+b,0):null;out[field+'_coverage']=rows.length?known.length/rows.length:null;}
  const known=rows.filter(r=>number(r.total_tokens)!==null).length,cost=rows.filter(r=>Number.isFinite(r.cost_cny)&&r.cost_cny>=0),embedding=rows.filter(r=>r.role==='embedding'&&number(r.total_tokens)!==null);
  const uncached=rows.filter(r=>number(r.input_tokens)!==null&&number(r.cached_tokens)!==null);
  return {...out,accounting_units:rows.length,actual_calls_known:rows.some(r=>r.request_count_known)?rows.filter(r=>r.request_count_known).reduce((n,r)=>n+(r.actual_calls_known??1),0):null,calls_coverage:rows.length?rows.filter(r=>r.request_count_known).length/rows.length:null,uncached_input_tokens:uncached.length?uncached.reduce((n,r)=>n+r.input_tokens-r.cached_tokens,0):null,uncached_input_tokens_coverage:rows.length?uncached.length/rows.length:null,embedding_tokens:embedding.length?embedding.reduce((n,r)=>n+r.total_tokens,0):null,requests:rows.length,requests_with_usage:known,coverage:rows.length?known/rows.length:null,cost_known_cny:cost.length?cost.reduce((n,r)=>n+r.cost_cny,0):null,cost_coverage:rows.length?cost.length/rows.length:null};
};

export function projectUsage(events,models=[],facts={},options={}){
  const cutoff=options.cutoff?parseInstant(options.cutoff):Infinity;
  if(Number.isNaN(cutoff))throw new Error('Usage cutoff must include an explicit timezone');
  const registry=new Map((facts.registry||[]).map(r=>[r.review_id,r]));
  const raw=new Map(),ordinary=new Map(),groups=new Map(),diagnostics=[];
  for(const e of events)if(e.type==='usage'&&!Number.isFinite(at(e)))diagnostics.push({event_id:e.event_id,kind:'invalid_usage_timestamp',policy:'Missing or naive timestamps are excluded; timezone is never inferred.'});
  const checkpoint=(sid,epoch,observation,context={})=>{
    const key=sid+'|'+(epoch||'default');if(!groups.has(key))groups.set(key,{session_id:sid,counter_epoch:epoch||'default',observations:[],...context});groups.get(key).observations.push(observation);
  };
  for(const e of events.filter(e=>e.type==='usage'&&e.payload?.request_purpose!=='integrity_probe'&&at(e)<=cutoff).sort((a,b)=>at(a)-at(b)||String(a.event_id).localeCompare(String(b.event_id)))){
    const p=e.payload||{},id=p.request_id||e.event_id;
    const row={...usageIdentity(e,facts.request_metadata?.[id]),role:p.role||'unknown',phase:p.phase||e.split||'unknown',cost_cny:p.cost_cny,...numericUsage(p)};
    if(!raw.has(id))raw.set(id,row);
    const registered=registry.get(id),sid=p.session_id||registered?.session_id;
    // Incremental audit events mirror registered checkpoints; count either source, never both.
    if(p.usage_basis==='session_checkpoint_delta'&&sid&&(facts.registry||[]).some(r=>r.session_id===sid&&r.usage&&at(r)>=at(e)&&at(r)<=cutoff))continue;
    // Only the experiment's outer CLI has a verified cumulative contract. Native DSH and memory remain per request.
    const cumulative=row.role==='outer_codex'&&sid&&(p.usage_basis==='session_cumulative_checkpoint'||(!p.usage_basis&&e.source_id==='codex-supervisor'&&registered));
    if(cumulative){checkpoint(sid,p.counter_epoch,{...row,occurred_at:e.occurred_at,checkpoint_id:e.event_id,origin:'usage_ledger'},row);}
    else if(!ordinary.has(id)){
      for(const [subset,parent] of [['cached_tokens','input_tokens'],['reasoning_tokens','output_tokens']])if(row[subset]>row[parent]){diagnostics.push({request_id:id,kind:'invalid_subset',field:subset});delete row[subset];}
      ordinary.set(id,row);
    }
  }
  for(const r of facts.registry||[]){
    if(!r.session_id||!r.usage||!Number.isFinite(at(r))||at(r)>cutoff)continue;
    if(!/persistent|maintenance/.test(r.execution_mode||'')&&!r.usage_basis?.startsWith('session_cumulative'))continue;
    checkpoint(r.session_id,r.counter_epoch,{...numericUsage(r.usage),occurred_at:r.usage_observed_at||r.ended_at||r.started_at,checkpoint_id:r.review_id,origin:'registered_review'},{model:r.model||'unknown',role:'outer_codex',billing_account:'codex'});
  }
  const allowed=new Set([...registry.values()].map(r=>r.session_id).filter(Boolean));
  for(const c of facts.checkpoints||[]){
    if(!allowed.has(c.session_id)||!Number.isFinite(at(c))||at(c)>cutoff)continue;
    const r=[...registry.values()].find(r=>r.session_id===c.session_id);
    checkpoint(c.session_id,c.counter_epoch,{...numericUsage(c.usage),occurred_at:c.occurred_at,checkpoint_id:c.checkpoint_id,origin:'registered_rollout_numeric_metadata'},{model:r?.model||'unknown',role:'outer_codex',billing_account:'codex'});
  }
  const sessionRows=[],allocatedRows=[];
  for(const group of groups.values()){
    const sorted=group.observations.sort((a,b)=>at(a)-at(b)||String(a.checkpoint_id).localeCompare(String(b.checkpoint_id))),seen=new Set(),maximum={},nonmonotone=[];let duplicate=0,lastAt=null,latestId=null;
    for(const o of sorted){const u=numericUsage(o),identity=JSON.stringify(u);if(seen.has(identity)){duplicate++;continue;}seen.add(identity);
      if(number(u.total_tokens)!==null&&number(maximum.total_tokens)!==null&&u.total_tokens<maximum.total_tokens){nonmonotone.push(o.checkpoint_id);continue;}
      for(const [k,v] of Object.entries(u)){if(maximum[k]!==undefined&&v<maximum[k])diagnostics.push({session_id:group.session_id,kind:'nonmonotone_subset',field:k,checkpoint_id:o.checkpoint_id});maximum[k]=Math.max(maximum[k]??0,v);}
      lastAt=o.occurred_at;latestId=o.checkpoint_id;
    }
    if(nonmonotone.length)diagnostics.push({session_id:group.session_id,kind:'nonmonotone_checkpoint',checkpoint_ids:nonmonotone,policy:'Retain high watermark; an unmarked decrease is not evidence of a counter reset.'});
    for(const [subset,parent] of [['cached_tokens','input_tokens'],['reasoning_tokens','output_tokens']])if(maximum[subset]>maximum[parent]){diagnostics.push({session_id:group.session_id,kind:'invalid_subset',field:subset});delete maximum[subset];}
    const allocated=partitionSessionUsage(group,facts,{cutoff:options.cutoff});
    allocatedRows.push(...allocated.allocations);diagnostics.push(...allocated.diagnostics);
    sessionRows.push({model:group.model||'unknown',role:'outer_codex',billing_account:'codex',...maximum,session_id:group.session_id,counter_epoch:group.counter_epoch,checkpoint_at:lastAt,checkpoint_id:latestId,observations:sorted.length,duplicate_observations:duplicate,nonmonotone_observations:nonmonotone.length,accounting_basis:'session_cumulative_high_watermark'});
  }
  const foregroundRows=(facts.foreground_allocations||[]).filter(r=>Number.isFinite(at(r))&&at(r)<=cutoff);
  const foregroundCoverage=options.cutoff?{status:foregroundRows.length?'partial':'unobserved_before_cutoff',post_t0_request_count:foregroundRows.length,first_request_at:foregroundRows[0]?.occurred_at||null,last_request_at:foregroundRows.at(-1)?.occurred_at||null,global_account_activity:'unknown',cutoff:options.cutoff}:facts.foreground_coverage||null;
  const rows=priceUsageRows([...ordinary.values(),...allocatedRows,...foregroundRows]),rawSummary=sum([...raw.values()]),summary=sum(rows);
  options.onAccountingRows?.(rows);
  const subscriptionAccounts=facts.subscription_observation_config?buildSubscriptionAccounts(facts,{cutoff:options.cutoff,usageRows:rows}):null;
  const rollup=(keys)=>{const buckets=new Map();for(const r of rows){const id=JSON.stringify(keys.map(k=>r[k]||'unknown'));if(!buckets.has(id))buckets.set(id,[]);buckets.get(id).push(r);}return [...buckets.values()].map(rs=>({...Object.fromEntries(keys.map(k=>[k,rs[0][k]||'unknown'])),...sum(rs),agent_models:[...new Set(rs.map(r=>r.agent_model||'unknown'))],services:[...new Set(rs.map(r=>r.service||'unknown'))],account_scopes:[...new Set(rs.map(r=>r.account_scope||'unknown'))],billing_account_ids:[...new Set(rs.map(r=>r.billing_account||'unknown'))],credential_aliases:[...new Set(rs.map(r=>r.credential_alias).filter(Boolean))],account_aliases:[...new Set(rs.map(r=>r.account_alias).filter(Boolean))],account_identity_reason:rs.every(r=>r.account_identity==='unknown'||!r.account_identity)?'paid_account_identity_unreported':'partial',field_semantics:usageSemantics(rs),pricing:aggregatePricing(rs,{subscriptionAccounts:keys.length===1&&keys[0]==='provider'?subscriptionAccounts:null,aggregationScope:keys.join('_')})}));};
  const reconciliation={allocated_total_tokens:sum(allocatedRows).known_total_tokens,session_high_watermark_total_tokens:sum(sessionRows).known_total_tokens};
  // Compact audit groups; request pricing above still uses every original incremental row.
  const allocationBuckets=new Map();
  for(const r of allocatedRows){const id=JSON.stringify([r.session_id,r.counter_epoch,r.provider,r.model]);if(!allocationBuckets.has(id))allocationBuckets.set(id,[]);allocationBuckets.get(id).push(r);}
  const allocationGroups=[...allocationBuckets.values()].map(rs=>{
    const ordered=[...rs].sort((a,b)=>at(a)-at(b)),first=ordered[0],last=ordered.at(-1),attributions={};
    for(const r of rs)attributions[r.attribution||'unknown']=(attributions[r.attribution||'unknown']||0)+1;
    return {session_id:first.session_id,counter_epoch:first.counter_epoch,model:first.model,provider:first.provider,account_scope:first.account_scope||first.provider||'unknown',billing_account:'unknown',agent_models:[...new Set(rs.map(r=>r.agent_model||'unknown'))],service:'codex',service_tiers:[...new Set(rs.map(r=>r.service_tier||'unknown'))],...sum(rs),first_observed_at:first.occurred_at,last_observed_at:last.occurred_at,interval_start:first.interval_start,first_checkpoint_id:first.checkpoint_id,last_checkpoint_id:last.checkpoint_id,attribution_counts:attributions,accounting_basis:'sum_of_disjoint_session_incremental_deltas',request_evidence:'Registered numerical source; per-request pricing precedes this compact grouping'};
  });
  const quotaObservations=(facts.quota_snapshots||[]).filter(q=>Number.isFinite(at(q))&&at(q)<=cutoff);

  return {...summary,attribution_audit:attributionAudit(rows),descendant_accounting:{related_sessions:(facts.descendant_sessions||[]).length,provenance:facts.descendant_sessions||[],unregistered_unrelated_sessions:'unknown',foreground:foregroundCoverage||'unknown',in_flight:'unknown',global_spend_completeness:'unknown'},subscription_accounts:subscriptionAccounts,pricing:aggregatePricing(rows,{includeCatalog:true,subscriptionAccounts}),by_model_provider:rollup(['model','provider']),by_provider:rollup(['provider']),by_agent_model:rollup(['agent_model']),codex_allocation_reconciliation:reconciliation,codex_allocation_groups:allocationGroups,quota_observations:quotaObservations,accounting_version:USAGE_VERSION,accounting_unit:'provider request or disjoint Codex cumulative delta; actual_calls_known is separate',provider_requests:[...ordinary.values()].filter(r=>r.role!=='outer_codex').length,legacy_codex_reviews:[...ordinary.values()].filter(r=>r.role==='outer_codex').length,codex_sessions:new Set(sessionRows.map(r=>r.session_id)).size,outer_codex_usage:rows.some(r=>r.role==='outer_codex')?'partial':'unavailable',foreground_codex_usage:foregroundRows.length?'partial':'unknown',foreground_coverage:foregroundCoverage,coverage_scope:'Recorded provider requests, registered background sessions and related descendants, plus explicitly verified foreground requests after T0 where available. Other activity and unreported in-flight requests remain unknown.',by_model:rollup(['model']),by_role:rollup(['role']),by_billing_account:rollup(['account_scope']),session_checkpoints:sessionRows,correction:{raw_ledger_known_total_tokens:rawSummary.known_total_tokens,corrected_known_total_tokens:summary.known_total_tokens,net_correction_tokens:summary.known_total_tokens===null||rawSummary.known_total_tokens===null?null:summary.known_total_tokens-rawSummary.known_total_tokens,raw_ledger_requests:raw.size,policy:'Do not sum cumulative CLI reviews. A later checkpoint includes interrupted and missing turns. Explicit counter_epoch distinguishes verified resets; stage labels never reset a session. Native DSH/memory are per request. Cache/reasoning are subsets, never added to total.',source_errors:facts.errors||[],diagnostics},facts_id:facts.facts_id||null};
}
