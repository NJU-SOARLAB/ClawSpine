/** Account gauges are observations, never token-derived spend or additive request usage. */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
export const subscriptionObservationConfig=JSON.parse(fs.readFileSync(new URL('../pricing/subscription-observations-2026-09-18.v2.json',import.meta.url),'utf8'));
export const SUBSCRIPTION_ACCOUNTING_VERSION=subscriptionObservationConfig.version;
const pinnedFx=JSON.parse(fs.readFileSync(new URL('../pricing/resources-2026-09-18.json',import.meta.url),'utf8')).fx;
const valid=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const time=v=>typeof v==='string'&&/(?:Z|[+-]\d{2}:\d{2})$/.test(v)?Date.parse(v):NaN;
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0,20);
const point=r=>r?{observed_at:r.occurred_at,used_percent:r.used_percent,resets_at:r.resets_at,position:r.position,source_ids:r.source_ids,session_ids:r.session_ids}:null;
/** Exact account+limit+window+reset identity; position is NOT the window duration. */
export function normalizeQuotaObservations(snapshots=[],{cutoff=Infinity}={}){
  const out=new Map(),excluded=[];
  for(const q of snapshots){
    if(!q||!Number.isFinite(time(q.occurred_at))||time(q.occurred_at)>cutoff)continue;
    if(q.actual_provider_id!=='openai'){excluded.push({reason:q.actual_provider_id==='krill'?'krill_upstream_not_user_account':'provider_unverified',session_id:q.session_id||null,actual_provider_id:q.actual_provider_id||'unknown'});continue;}
    for(const position of ['primary','secondary']){
      const w=q[position];if(!w||!valid(w.used_percent)||w.used_percent>100||!valid(w.window_minutes)||!valid(w.resets_at))continue;
      const pool=q.account_pool_id||'unattributed:'+String(q.root_session_id||q.session_id||'unknown'),r={account_pool_id:pool,account_identity:q.account_identity||'unknown',account_provenance:q.account_provenance||'unknown',session_id:q.session_id||null,actual_provider_id:'openai',plan_type:q.plan_type||null,limit_id:q.limit_id||'unknown',position,window_minutes:w.window_minutes,resets_at:w.resets_at,used_percent:w.used_percent,occurred_at:q.occurred_at,source_ids:q.source_ids||[q.origin||'unknown']};
      const key=JSON.stringify([pool,r.limit_id,r.window_minutes,r.resets_at,r.used_percent,r.occurred_at]);
      const prior=out.get(key);if(prior){prior.duplicate_reports++;prior.session_ids=[...new Set([...prior.session_ids,r.session_id])];prior.source_ids=[...new Set([...prior.source_ids,...r.source_ids])];}
      else out.set(key,{...r,session_ids:[r.session_id],duplicate_reports:0});
    }
  }
  return {observations:[...out.values()].sort((a,b)=>time(a.occurred_at)-time(b.occurred_at)),excluded};
}
export function summarizeQuotaWindows(observations=[],{t0}={}){
  const groups=new Map(),start=time(t0);
  for(const r of observations){const k=JSON.stringify([r.account_pool_id,r.limit_id,r.window_minutes,r.resets_at]);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
  return [...groups.values()].map(rows=>{
    rows.sort((a,b)=>time(a.occurred_at)-time(b.occurred_at));const first=rows[0],last=rows.at(-1),before=rows.filter(r=>time(r.occurred_at)<start).at(-1),after=rows.find(r=>time(r.occurred_at)>=start),baseline=before||after;
    const relevant=rows.filter(r=>time(r.occurred_at)>=time(baseline?.occurred_at));let decreases=0;for(let i=1;i<relevant.length;i++)if(relevant[i].used_percent<relevant[i-1].used_percent)decreases++;
    const increment=after&&!decreases?last.used_percent-baseline.used_percent:null;
    return {window_id:hash([first.account_pool_id,first.limit_id,first.window_minutes,first.resets_at]),account_pool_id:first.account_pool_id,limit_id:first.limit_id,window_minutes:first.window_minutes,resets_at:first.resets_at,first_observation:point(first),latest_observation:point(last),nearest_before_t0:point(before),nearest_after_t0:point(after),baseline:point(baseline),baseline_kind:before?'nearest_observation_before_t0':after?'first_observation_after_t0':'no_post_t0_observation',known_increase_percentage_points:increment,unobserved_initial_consumption_percentage_points:before||!after?null:after.used_percent,project_attribution:'unknown_account_activity_may_include_other_projects',observation_count:rows.length,distinct_gauge_values:[...new Set(rows.map(r=>r.used_percent))].length,duplicate_reports:rows.reduce((n,r)=>n+r.duplicate_reports,0),nonmonotone_steps:decreases};
  }).sort((a,b)=>time(a.first_observation.observed_at)-time(b.first_observation.observed_at));
}
/** Sum only a proven same pool's sequential, nonoverlapping windows. */
export function cumulativeWindowIncrements(windows=[]){
  const sorted=[...windows].sort((a,b)=>a.resets_at-b.resets_at);let reason=null;
  if(new Set(sorted.map(w=>w.account_pool_id)).size>1)reason='account_pool_boundary_unresolved';
  for(let i=0;i<sorted.length;i++){const w=sorted[i];if(!valid(w.known_increase_percentage_points))reason||='baseline_or_monotonicity_unknown';if(i&&time(w.first_observation.observed_at)<sorted[i-1].resets_at*1000)reason||='reset_epochs_overlap_not_distinct_allowances';}
  return {known_increase_percentage_points:reason||!sorted.length?null:sorted.reduce((n,w)=>n+w.known_increase_percentage_points,0),status:reason?'unresolved':sorted.length?'observed_distinct_window_increments':'unobserved',reason,project_attribution:'unknown_account_level_only'};
}
export function buildSubscriptionAccounts(facts={},options={}){
  const cfg=options.config||facts.subscription_observation_config||subscriptionObservationConfig,t0=options.t0||facts.experiment_t0||cfg.experiment_t0,cutoff=options.cutoff?time(options.cutoff):Infinity;
  const raw=[...(facts.foreground_quota_snapshots||[]),...(facts.quota_snapshots||[])];
  const relatedRoots=new Map((facts.descendant_sessions||[]).map(s=>[s.session_id,s.root_session_id]));
  const authorized=raw.map(source=>{const q={...source,root_session_id:relatedRoots.get(source.session_id)||source.session_id};return q.session_id===cfg.openai.source_session_id&&q.origin==='authorized_foreground_token_count'?{...q,account_pool_id:(cfg.openai.same_window_reset_aliases.some(reset=>[q.primary?.resets_at,q.secondary?.resets_at].includes(reset))||time(q.occurred_at)>=Math.max(...cfg.openai.same_window_reset_aliases)*1000)?cfg.openai.account_pool_id:'foreground-legacy-account-boundary-unresolved',account_identity:cfg.openai.account_identity,account_provenance:'user_confirmed_current_foreground_provider_and_exact_logical_sid',source_ids:cfg.openai.source_ids}:q;});
  const normalized=normalizeQuotaObservations(authorized,{cutoff}),weekly=normalized.observations.filter(r=>r.window_minutes===10080),known=weekly.filter(r=>r.account_provenance==='user_confirmed_current_foreground_provider_and_exact_logical_sid'),windows=summarizeQuotaWindows(known,{t0}),currentRows=known.filter(r=>r.account_pool_id===cfg.openai.account_pool_id&&r.limit_id==='codex'&&r.plan_type==='pro'),latest=currentRows.at(-1),currentWindows=windows.filter(w=>w.account_pool_id===cfg.openai.account_pool_id),legacy=windows.filter(w=>w.account_pool_id!==cfg.openai.account_pool_id);
  let openai=null;
  if(latest){
    const activeRows=currentRows.filter(r=>r.limit_id===latest.limit_id&&r.plan_type===latest.plan_type&&(cfg.openai.same_window_reset_aliases.includes(latest.resets_at)?cfg.openai.same_window_reset_aliases.includes(r.resets_at):r.resets_at===latest.resets_at));
    const current=summarizeQuotaWindows(activeRows.map(r=>({...r,resets_at:latest.resets_at})),{t0})[0];
    current.baseline=point(activeRows.find(r=>r.occurred_at===current.baseline?.observed_at));
    const current_window={...point(latest),reference_percent:latest.used_percent,window_minutes:10080,limit_id:latest.limit_id,plan_type:latest.plan_type,precision:'reported_integer_percent_rounding_rule_unknown',rounding_granularity_percentage_points:1,rounding_interval_assumed:false,account_pool_id:cfg.openai.account_pool_id,exact_reset_epochs:[...new Set(activeRows.map(r=>r.resets_at))],stale_after_minutes:cfg.stale_after_minutes,refresh_policy:'Read fresh authorized foreground numeric metadata; no model or quota probe',known_increase_percentage_points:current.known_increase_percentage_points,baseline:current.baseline,project_attribution:'unknown_account_level_reference_current_window_only'};
    const weeklyShare=latest.used_percent/100,confirmed=time(cfg.openai.tier_confirmed_at)<=cutoff;
    const distinctCurrentWindows=[...windows.filter(w=>w.account_pool_id===cfg.openai.account_pool_id&&w.limit_id===latest.limit_id&&!cfg.openai.same_window_reset_aliases.includes(w.resets_at))];
    const aliasRows=currentRows.filter(r=>cfg.openai.same_window_reset_aliases.includes(r.resets_at));
    if(aliasRows.length)distinctCurrentWindows.push(summarizeQuotaWindows(aliasRows.map(r=>({...r,resets_at:Math.max(...cfg.openai.same_window_reset_aliases)})),{t0})[0]);
    openai={account_pool_id:cfg.openai.account_pool_id,account_identity:cfg.openai.account_identity,provider:'openai_codex_subscription',tier:confirmed?cfg.openai.tier:null,tier_status:confirmed?'user_confirmed_current_tier':'not_confirmed_as_of_cutoff',tier_confirmed_at:confirmed?cfg.openai.tier_confirmed_at:null,actual_account_tier:confirmed?200:null,current_window,historical_windows:windows,unattributed_observed_windows:summarizeQuotaWindows(weekly.filter(r=>r.account_provenance!== 'user_confirmed_current_foreground_provider_and_exact_logical_sid'),{t0}),reset_alias_basis:cfg.openai.reset_alias_basis,historical_boundary_note:cfg.openai.prior_pool_boundary,history:{current_window_known_increase_percentage_points:current.known_increase_percentage_points,legacy_window_known_increase_percentage_points:legacy.reduce((n,w)=>n+(w.known_increase_percentage_points||0),0),cross_boundary_cumulative_percentage_points:null,status:'unresolved_account_or_entitlement_transition',raw_reset_window_count:windows.length,current_window_alias_count:currentWindows.length,confirmed_current_pool_history:cumulativeWindowIncrements(distinctCurrentWindows)},project_attribution:'unknown; account reference is not experiment-exclusive spend',selected_reference:{monthly_fee:confirmed?200:null,currency:'USD',weekly_share:weeklyShare,allocated_cost_usd:confirmed?200*12/52*weeklyShare:null,allocated_cost_cny:confirmed?200*12/52*weeklyShare*pinnedFx.USD_CNY:null,fx:pinnedFx,basis:'current_observed_account_weekly_membership_allocation',selected:true,scope:'current_account_window_only',actual_paid_expense:false},source_ids:cfg.openai.source_ids};
  }
  const b=cfg.bailian,available=time(b.observed_at)<=cutoff;
  const bailian=available?{account_pool_id:b.account_pool_id,account_identity:b.account_identity,provider:b.provider,tier:'Personal Pro',tier_status:'user_reported',actual_monthly_payment_cny:null,current_window:{used_percent:null,reference_percent:b.reference_percent,observed_at:b.observed_at,observation_time_precision:b.observation_time_precision,resets_at:null,window_minutes:10080,weekly_quota_credits:40000,precision:b.precision,reported_text:b.reported_text,stale_after_minutes:cfg.stale_after_minutes,refresh_policy:b.projection_policy,source_ids:b.source_ids},historical_windows:[],project_attribution:'unknown; no T0 baseline; account use includes possible pre-T0/other activity',selected_reference:{monthly_fee:b.regular_monthly_cny,currency:'CNY',weekly_share:b.reference_percent/100,allocated_cost_cny:b.regular_monthly_cny*12/52*b.reference_percent/100,promotion_allocated_cost_cny:b.promotional_monthly_cny*12/52*b.reference_percent/100,promotional_monthly_fee:b.promotional_monthly_cny,basis:'dated_user_approximate_lower_anchor_regular_fee_reference',selected:true,scope:'user_reported_current_account_window_only',actual_paid_expense:false,precision:b.precision},source_ids:b.source_ids,read_only_account_api_status:b.read_only_account_api_status,projection_policy:b.projection_policy}:null;
  if(bailian){bailian.declared_other_usage_pools=[...new Set((options.usageRows||[]).filter(r=>r.provider==='bailian_token_plan'&&r.account_pool_id&&r.account_pool_id!==bailian.account_pool_id).map(r=>r.account_pool_id))];bailian.usage_pool_attribution=bailian.declared_other_usage_pools.length?'other_declared_pools_not_covered_by_this_observation':'usage_pool_identity_unverified';}
  const timestamps=[openai?.current_window.observed_at,bailian?.current_window.observed_at].filter(Boolean).sort();
  return {version:cfg.version,as_of:timestamps.at(-1)||null,experiment_t0:t0,openai,bailian,source_catalog:cfg.sources,selected_basis:'one_current_account_window_reference_per_known_pool; no_token_to_quota_conversion',project_cost_status:'unknown_account_attribution',excluded_quota_reports:normalized.excluded.length,provider_exclusion_policy:'Krill upstream quota never proves user OpenAI subscription consumption',supersedes:cfg.supersedes};
}
