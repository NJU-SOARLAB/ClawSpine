/** Version-pinned replacement prices. No external calls, invoices or implicit FX. */
import fs from 'node:fs';
import {createHash} from 'node:crypto';
const read=name=>JSON.parse(fs.readFileSync(new URL('../pricing/'+name,import.meta.url),'utf8'));
const bailian=read('bailian-2026-09-18.json');
const openai=read('openai-2026-09-18.json');
const solSnapshot=read('openai-sol-2026-09-27.json');
const sol61Snapshot=read('openai-sol61-2026-09-30.json');
const deepseekDirect=read('deepseek-direct-2026-09-29.json');
const deepseekCalendar=read('deepseek-peak-calendar-2026.json');
export const PRICING_VERSION='usage-pricing-2026-10-01.v6-deepseek-holidays';
const good=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const total=values=>values.some(good)?values.filter(good).reduce((a,b)=>a+b,0):null;
const plan=bailian.subscription.bailian_token_plan_pro;
const astraConfig=openai.models.find(m=>m.model==='gpt-6-astra'),rates=astraConfig.rates,multipliers=astraConfig.long_context.multipliers;
const tierRates=(m={input:1,cached_input:1,cache_write_input:1,output:1})=>({uncached_input_per_million:rates.input*m.input,cached_input_per_million:rates.cached_input*m.cached_input,cache_write_per_million:rates.cache_write_input*m.cache_write_input,output_per_million:rates.output*m.output});
const astra={id:'openai_astra_standard',provider:'openai_api',model:astraConfig.model,currency:'USD',region:astraConfig.region,source_ids:astraConfig.sources,tiers:[{id:'normal',input_max_inclusive:astraConfig.long_context.threshold_input_tokens,...tierRates()},{id:'long',input_min_exclusive:astraConfig.long_context.threshold_input_tokens,...tierRates(multipliers)}]};
const solConfig=solSnapshot.model;
function solCard(snapshot,id){
  const cfg=snapshot.model;
  const rates=(m={input:1,cached_input:1,cache_write_input:1,output:1})=>({uncached_input_per_million:cfg.rates.input*m.input,cached_input_per_million:cfg.rates.cached_input*m.cached_input,cache_write_per_million:cfg.rates.cache_write_input*m.cache_write_input,output_per_million:cfg.rates.output*m.output});
  return {id,provider:'openai_api',model:cfg.model,currency:cfg.currency,region:cfg.region,source_ids:cfg.sources,pricing_version:snapshot.pricing_version,as_of:snapshot.as_of,tiers:[{id:'normal',input_max_inclusive:cfg.long_context.threshold_input_tokens,...rates()},{id:'long',input_min_exclusive:cfg.long_context.threshold_input_tokens,...rates(cfg.long_context.multipliers)}]};
}
const sol=solCard(solSnapshot,'openai_sol_standard_20260927'),sol61=solCard(sol61Snapshot,'openai_sol61_standard_20260930');
const openaiModelConfigs=new Map([[astraConfig.model,astraConfig],[solConfig.model,solConfig],[sol61Snapshot.model.model,sol61Snapshot.model]]);
const cards=[astra,sol,sol61,...bailian.api_references];
export const catalog={version:PRICING_VERSION,as_of:deepseekCalendar.as_of,valuation_mode:'checked_date_replacement_reference',catalog_sha256:createHash('sha256').update(JSON.stringify({bailian,openai,astra,solSnapshot,sol61Snapshot,sol,sol61,deepseekDirect,deepseekCalendar})).digest('hex'),fx:{enabled:false,rates:null,source:null},sources:[...bailian.sources,...(openai.sources||[]),...solSnapshot.sources,...sol61Snapshot.sources,deepseekDirect.source,...deepseekCalendar.sources],api_references:cards,subscription:{bailian_pro:plan,chatgpt_pro:openai.chatgpt_pro||openai.subscription||null}};
const atShanghai=row=>{if(!/(?:Z|[+-]\d{2}:\d{2})$/.test(row.occurred_at||''))return null;const t=Date.parse(row.occurred_at);return Number.isFinite(t)?new Date(t+8*3600000):null;};
function nativeTimeTier(row){
  if(row.timestamp_kind==='ingestion')return null;
  const d=atShanghai(row);if(!d)return null;
  const h=d.getUTCHours()+d.getUTCMinutes()/60,weekday=d.getUTCDay();
  // DeepSeek says all weekends, even make-up working days, are off-peak.
  if(weekday===0||weekday===6||!((h>=9&&h<12)||(h>=14&&h<18)))return 'off_peak';
  if(!deepseekCalendar.covered_years.includes(d.getUTCFullYear()))return null;
  const date=d.toISOString().slice(0,10);
  return deepseekCalendar.holiday_ranges.some(([start,end])=>date>=start&&date<=end)?'off_peak':'peak';
}
function applicableTiers(row,card){
  let tiers=card.tiers;
  const input=row.request_count_known&&good(row.request_input_tokens)?row.request_input_tokens:null;
  if(input!==null)tiers=tiers.filter(t=>(t.input_min_exclusive==null||input>t.input_min_exclusive)&&(t.input_max_inclusive==null||input<=t.input_max_inclusive));
  if(card.provider==='deepseek_native'){
    const period=nativeTimeTier(row);if(period)tiers=tiers.filter(t=>t.id===period);
  }
  return tiers;
}
function charge(row,tier,{embedding=false}={}){
  const I=row.input_tokens,O=row.output_tokens;
  if(!good(I)||!good(tier.uncached_input_per_million)||(!embedding&&(!good(O)||!good(tier.output_per_million))))return null;
  if(embedding)return {lower:I*tier.uncached_input_per_million/1e6,base:I*tier.uncached_input_per_million/1e6,upper:I*tier.uncached_input_per_million/1e6,exact:true};
  const knownCache=good(row.cached_tokens),knownWrite=good(row.cache_write_tokens),hasWriteRate=good(tier.cache_write_per_million);
  // Reads/writes are disjoint input subsets. Contradictory evidence is not a price scenario.
  if((knownCache&&row.cached_tokens>I)||(knownWrite&&row.cache_write_tokens>I)||(knownCache&&knownWrite&&row.cached_tokens+row.cache_write_tokens>I))return null;
  if(knownWrite&&row.cache_write_tokens>0&&!hasWriteRate)return null;
  if(!good(tier.cached_input_per_million)&&(!knownCache||row.cached_tokens>0))return null;
  const cacheChoices=knownCache?[row.cached_tokens]:[0,I-(knownWrite?row.cache_write_tokens:0)];
  const values=[];let baseValue=null;
  for(const C of cacheChoices){
    const remaining=I-C,writes=hasWriteRate?(knownWrite?[row.cache_write_tokens]:[0,remaining]):[0];
    for(const W of writes){const v=((remaining-W)*tier.uncached_input_per_million+C*(tier.cached_input_per_million??0)+W*(tier.cache_write_per_million??0)+O*tier.output_per_million)/1e6;values.push(v);if((knownCache||C===0)&&(knownWrite||W===0))baseValue=v;}
  }
  return {lower:Math.min(...values),base:baseValue,upper:Math.max(...values),exact:knownCache&&(!hasWriteRate||knownWrite)};
}
export function priceReference(row,card){
  const tiers=applicableTiers(row,card),embedding=card.model.startsWith('tongyi-embedding-');
  const results=tiers.map(t=>({tier:t,...charge(row,t,{embedding})})).filter(x=>good(x.base));
  if(!results.length)return {reference_id:card.id,currency:card.currency,lower:null,base:null,upper:null,status:'unknown',reasons:['missing_or_inconsistent_usage_price_or_context'],source_ids:card.source_ids};
  const preferred=results.find(x=>x.tier.id==='normal'||x.tier.id==='peak'||x.tier.id==='standard')||results[0];
  const reasons=[];
  if(!embedding&&!good(row.cached_tokens))reasons.push('cache_unknown_bounds_zero_to_all_input');
  if(!embedding&&card.tiers.some(t=>good(t.cache_write_per_million))&&!good(row.cache_write_tokens))reasons.push('cache_writes_unknown_base_zero_upper_all_uncached');
  if(results.length>1)reasons.push(openaiModelConfigs.has(card.model)?'individual_context_unknown_normal_long_scenarios':card.provider==='deepseek_native'?'native_request_time_unknown_peak_scenarios':'hosted_peak_schedule_unknown');
  if(card.provider==='deepseek_native'&&results.length>1&&row.timestamp_kind!=='ingestion'&&atShanghai(row)&&!deepseekCalendar.covered_years.includes(atShanghai(row).getUTCFullYear()))reasons.push('native_holiday_calendar_year_unknown');
  const exact=results.length===1&&results[0].exact;
  const result={reference_id:card.id,currency:card.currency,lower:Math.min(...results.map(x=>x.lower)),base:preferred.base,upper:Math.max(...results.map(x=>x.upper)),status:exact?'priced':'bounded_scenario',reasons,context_basis:row.request_count_known?'individual_request':'aggregate_unknown',source_ids:card.source_ids};
  if(openaiModelConfigs.has(card.model)){
    result.reference_mode='standard_api';
    result.observed_service_tier=row.service_tier||'unknown';
    result.mode_scenarios=Object.entries(openaiModelConfigs.get(card.model).mode_multipliers).filter(([mode])=>['fast','batch','flex'].includes(mode)).map(([mode,multiplier])=>({mode,multiplier,lower:result.lower*multiplier,base:result.base*multiplier,upper:result.upper*multiplier,basis:'Official API mode counterfactual, not Codex product allowance or actual provider invoice'}));
  }
  return result;
}
export function priceUsageRows(rows){return rows.map(row=>{
  const native=['deepseek-direct','deepseek_native'].includes(row.provider);
  const matching=cards.filter(c=>c.model===row.model||(native&&c.provider==='deepseek_native'&&c.api_model_id===row.model));
  const main=native?matching.find(c=>c.id===deepseekDirect.reference_id):matching.find(c=>c.provider!=='deepseek_native');
  return {...row,price_reference:main?priceReference(row,main):{status:'unknown',reasons:['no_exact_model_price']},alternative_references:matching.filter(c=>c.provider==='deepseek_native'&&c!==main).map(c=>priceReference(row,c)),_main_card:main};
});}
const rollPrices=(rows,get=r=>r.price_reference)=>{
  const result={};for(const currency of ['USD','CNY']){const values=rows.map(get).filter(p=>p?.currency===currency),priced=values.filter(p=>good(p.base));if(values.length)result[currency]={lower:total(priced.map(p=>p.lower)),base:total(priced.map(p=>p.base)),upper:total(priced.map(p=>p.upper)),priced_units:priced.length,exact_units:priced.filter(p=>p.status==='priced').length,unknown_units:values.length-priced.length,scenario_units:priced.filter(p=>p.status!=='priced').length,coverage:values.length?priced.length/values.length:null};}return result;
};
function planEquivalent(rows){
  const applicable=rows.filter(r=>r.provider==='bailian_token_plan'&&plan.shared_models_in_experiment.includes(r.model));if(!applicable.length)return null;
  const values=applicable.map(r=>{const card=r._main_card;if(!card)return null;const tiers=applicableTiers(r,card);if(!tiers.length)return null;const peak=tiers.find(t=>t.id==='peak')||tiers[0],v=charge(r,peak),d=atShanghai(r),eligible=plan.night_discount.model_ids.includes(r.model),unknownTime=eligible&&(!d||r.timestamp_kind==='ingestion');let factor=1;if(eligible&&d&&!unknownTime&&(d.getUTCHours()>=22||d.getUTCHours()<8))factor=.5;return v?{base:v.base*factor,lower:v.lower*(unknownTime ? .5 : factor),upper:v.upper*(unknownTime ? 1 : factor),time_unknown:unknownTime}:null;});
  const base=total(values.map(v=>v?.base)),low=total(values.map(v=>v?.lower)),high=total(values.map(v=>v?.upper));
  return {kind:'editable_value_parity_sensitivity_NOT_official_credit_consumption',quota_unit:'credits',weekly_quota_credits:plan.quota,window:plan.window_type,actual_credits:null,actual_quota_remaining:null,actual_tier:null,shared_pool:true,qualified_units:applicable.length,priced_units:values.filter(Boolean).length,coverage:values.filter(Boolean).length/applicable.length,time_unknown_units:values.filter(v=>v?.time_unknown).length,scenarios:plan.equivalence_scenarios.map(s=>{const credits=base===null?null:base*s.credits_per_api_cny,share=credits===null?null:credits/plan.quota;return {id:s.id,credits_per_api_cny:s.credits_per_api_cny,credits,credits_lower:low===null?null:low*s.credits_per_api_cny,credits_upper:high===null?null:high*s.credits_per_api_cny,weekly_share:share,allocated_cost_cny:share===null?null:plan.regular_monthly_price*12/52*share,allocated_cost_lower_cny:low===null?null:plan.regular_monthly_price*12/52*low*s.credits_per_api_cny/plan.quota,allocated_cost_upper_cny:high===null?null:plan.regular_monthly_price*12/52*high*s.credits_per_api_cny/plan.quota,promotion_allocated_cost_cny:share===null?null:plan.promotional_monthly_price*12/52*share};}),basis:'Official top-up purchase value 200 Credits/CNY anchors unsupported API-value parity; low/high 0.5x/2x sensitivity are not official weights or confidence bounds. Night factor only once; embedding excluded.'};
}
// Frozen observed interval, assumptions kept editable alongside prices. No account backend probe.
function proEquivalent(rows){
  const relevant=rows.filter(r=>r.model==='gpt-6-astra');if(!relevant.length)return null;
  const priced=rollPrices(relevant).USD,amount=priced?.base??null;
  const pro=openai.chatgpt_pro,anchor=pro.calibration_anchor;
  const scenarios=[];for(const tierConfig of [...pro.tiers].sort((a,b)=>b.monthly_usd-a.monthly_usd))for(const scenario of pro.capacity_scenarios){
    const tier=tierConfig.monthly_usd,trackedFraction=scenario.tracked_share_assumption,capacity=scenario.weekly_api_equivalent_capacity_usd*tierConfig.capacity_factor_relative_to_pro200,share=amount===null?null:amount/capacity;
    scenarios.push({id:scenario.id,tier_monthly_usd:tier,capacity_api_usd:capacity,tracked_fraction_assumption:trackedFraction,weekly_share:share,weekly_share_lower:priced?.lower==null?null:priced.lower/(anchor.conditional_capacity_rounding_high_usd/trackedFraction*tierConfig.capacity_factor_relative_to_pro200),weekly_share_upper:priced?.upper==null?null:priced.upper/(anchor.conditional_capacity_rounding_low_usd/trackedFraction*tierConfig.capacity_factor_relative_to_pro200),allocated_cost_usd:share===null?null:tier*12/52*share,monthly_fee_value_equivalence:amount===null?null:amount/tier});
  }
  return {kind:'conditional_empirical_anchor_plus_editable_sensitivity_NOT_account_quota',default_tier_monthly_usd:200,actual_account_tier:null,actual_account_used_percent:null,actual_weekly_capacity:null,priced_units:priced?.priced_units??0,qualified_units:relevant.length,scenarios,calibration:{...anchor,clean_account_match:false,foreground_other_usage_confounded:true},basis:'Registered pre-Krill matched numerical interval; assuming 100%/75%/50% account usage tracked yields scenario capacities. $100 capacity quarter of $200 assumes official 5x/20x ratio scales weekly pool; account tier not observed. A 5h limit is not a weekly limit.'};
}
export function aggregatePricing(rows,{includeCatalog=false,subscriptionAccounts=null,aggregationScope='all'}={}){
  const api=rollPrices(rows),unknown=rows.filter(r=>!good(r.price_reference?.base));
  const out={version:PRICING_VERSION,as_of:catalog.as_of,catalog_sha256:catalog.catalog_sha256,valuation_mode:catalog.valuation_mode,api,unpriced_units:unknown.length,price_coverage:rows.length?(rows.length-unknown.length)/rows.length:null,actual_cash:{CNY:total(rows.map(r=>r.cost_cny)),USD:total(rows.map(r=>r.cost_usd)),basis:'Only explicitly reported numeric cost; current missing bills remain null; not invoice-verified'},bailian_pro:planEquivalent(rows),chatgpt_pro:proEquivalent(rows),alternative_deepseek_native:{CNY:rollPrices(rows,r=>r.alternative_references?.find(p=>p.currency==='CNY')).CNY??null,USD:rollPrices(rows,r=>r.alternative_references?.find(p=>p.currency==='USD')).USD??null},fx:catalog.fx};
  out.subscription_accounting_version=subscriptionAccounts?.version||null;
  out.subscription_selected_basis=subscriptionAccounts?.selected_basis||'account_observation_not_attached_to_this_aggregation';
  for(const [key,account,provider] of [['chatgpt_pro',subscriptionAccounts?.openai,'openai_codex_subscription'],['bailian_pro',subscriptionAccounts?.bailian,'bailian_token_plan']]){if(out[key]){out[key].selected=false;out[key].comparison_only=true;out[key].superseded_selected_basis='Unsupported API-value conversion; not observed quota or selected expense';out[key].account_observation=account&&rows.some(r=>r.provider===provider)&&!rows.some(r=>r.provider===provider&&r.account_pool_id&&r.account_pool_id!==account.account_pool_id)?account:null;out[key].apportionment='Unattributed shared account pool; model-level amounts are not inferred';}}
  if(includeCatalog)Object.assign(out,{source_catalog:catalog.sources,reference_catalog:catalog.api_references,doc_url:'/docs/token-cost-accounting',limits:['Reference prices are a checked-date counterfactual; historical bills are unknown.','Missing cache/writes/context produces bounds, never invented zero usage.','Standard API reference: API Fast is a separate 2x scenario; Codex product Fast2.5x is distinct.','USD and CNY remain separate. Direct DeepSeek uses its native CNY card; hosted-route native alternatives are never additive.','Legacy subscription API-value scenarios are unselected comparisons; account observations alone select subscription references.','Account window references are not experiment-exclusive spending; historical unknown boundaries stay separate.'],subscription_facts:catalog.subscription});
  return out;
}
