import test from 'node:test';
import assert from 'node:assert/strict';
import {aggregatePricing, catalog, priceReference, priceUsageRows, PRICING_VERSION} from '../src/pricing.mjs';
import {usageIdentity} from '../src/usage-identity.mjs';
import {projectUsage} from '../src/usage.mjs';

const astra=catalog.api_references.find(c=>c.model==='gpt-6-astra');
const qwen=catalog.api_references.find(c=>c.model==='qwen3.8-flash');
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-10,`${actual} != ${expected}`);
const row=(model='gpt-6-astra',extra={})=>({model,provider:'krill',role:'outer_codex',input_tokens:1000,cached_tokens:400,cache_write_tokens:200,output_tokens:100,reasoning_tokens:40,request_count_known:true,request_input_tokens:1000,occurred_at:'2026-09-18T06:00:00Z',timestamp_kind:'provider_observation',...extra});
const priced=(rows)=>aggregatePricing(priceUsageRows(rows));

test('actual embedding snapshot, provider and account scope differ from owning agent model; price exact snapshot',()=>{
  const e={type:'usage',event_id:'emb',source_id:'memory-provider-qwen',model:'qwen3.8-flash',occurred_at:'2026-09-18T06:00:00Z',payload:{role:'embedding',provider_model:'tongyi-embedding-vision-flash-2026-03-06',input_tokens:1000000,output_tokens:0,total_tokens:1000000}};
  const identity=usageIdentity(e);
  assert.equal(identity.model,'tongyi-embedding-vision-flash-2026-03-06');
  assert.equal(identity.agent_model,'qwen3.8-flash');
  assert.equal(identity.provider,'bailian_embedding_workspace');
  assert.equal(identity.account_scope,'bailian_embedding_workspace');
  assert.equal(identity.billing_account,'unknown');
  const usage=projectUsage([e]);
  near(usage.pricing.api.CNY.base,.15);
  assert.equal(usage.embedding_tokens,1000000);
  assert.equal(usage.by_model_provider[0].model,identity.model);
  assert.equal(usage.pricing.bailian_pro,null);
});

test('embedding without actual model is unknown; billing labels cannot assign provider',()=>{
  const identity=usageIdentity({source_id:'unregistered',model:'qwen3.8-flash',payload:{role:'embedding',billing_account:'bailian_token_plan'}});
  assert.equal(identity.model,'unknown');
  assert.equal(identity.agent_model,'qwen3.8-flash');
  assert.equal(identity.provider,'unknown');
  assert.equal(priceUsageRows([row(identity.model)])[0].price_reference.status,'unknown');
});

test('cached reads and writes are disjoint inclusive input; reasoning is already output',()=>{
  const result=priceReference(row(),astra);
  near(result.base,.0119);
  assert.equal(result.status,'priced');
  near(priceReference(row('gpt-6-astra',{reasoning_tokens:100}),astra).base,result.base);
  near(priceReference(row('gpt-6-astra',{cache_write_tokens:0}),astra).base,.0114);
});

test('missing cache stays bounded and known writes constrain possible cache; invalid subsets unknown',()=>{
  const r=row('gpt-6-astra',{cached_tokens:undefined});
  const result=priceReference(r,astra);
  assert.equal(result.status,'bounded_scenario');
  near(result.lower,.0083);
  near(result.base,.0155);
  assert.ok(result.reasons.includes('cache_unknown_bounds_zero_to_all_input'));
  assert.equal(priceReference(row('gpt-6-astra',{cache_write_tokens:700}),astra).status,'unknown');
  assert.equal(priceReference(row('gpt-6-astra',{cached_tokens:1001}),astra).status,'unknown');
  const writesUnknown=priceReference(row('gpt-6-astra',{cache_write_tokens:undefined}),astra);
  near(writesUnknown.lower,.0114);
  near(writesUnknown.upper,.0129);
  assert.equal(writesUnknown.status,'bounded_scenario');
});

test('missing required usage or required price never becomes zero-priced coverage',()=>{
  assert.equal(priceReference(row('gpt-6-astra',{output_tokens:undefined}),astra).status,'unknown');
  assert.equal(priceReference(row('gpt-6-astra',{input_tokens:undefined}),astra).status,'unknown');
  const noOutputPrice={...astra,tiers:astra.tiers.map(t=>({...t,output_per_million:null}))};
  assert.equal(priceReference(row(),noOutputPrice).status,'unknown');
  const noCachePrice={...astra,tiers:astra.tiers.map(t=>({...t,cached_input_per_million:null}))};
  assert.equal(priceReference(row(),noCachePrice).status,'unknown');
  const result=priced([row(),row('future-model'),row('gpt-6-astra',{output_tokens:undefined})]);
  assert.equal(result.unpriced_units,2);
  near(result.price_coverage,1/3);
  assert.equal(result.actual_cash.USD,null);
  assert.equal(result.actual_cash.CNY,null);
});

test('Astra long context applies strictly per individual request; aggregate context produces range',()=>{
  const short=priceReference(row('gpt-6-astra',{input_tokens:272000,request_input_tokens:272000,cached_tokens:0,cache_write_tokens:0,output_tokens:1000}),astra);
  const long=priceReference(row('gpt-6-astra',{input_tokens:272001,request_input_tokens:272001,cached_tokens:0,cache_write_tokens:0,output_tokens:1000}),astra);
  near(short.base,2.77);near(long.base,5.51502);
  const aggregate=priceReference(row('gpt-6-astra',{input_tokens:1000000,request_input_tokens:null,request_count_known:false,cached_tokens:0,cache_write_tokens:0,output_tokens:1000}),astra);
  near(aggregate.lower,10.05);near(aggregate.upper,20.075);
  assert.equal(aggregate.context_basis,'aggregate_unknown');
  assert.equal(aggregate.status,'bounded_scenario');
  const smallRequest=priceReference(row('gpt-6-astra',{input_tokens:1000000,request_input_tokens:100000,cached_tokens:0,cache_write_tokens:0,output_tokens:1000}),astra);
  near(smallRequest.upper,10.05);
  assert.equal(priceReference(row('qwen3.8-flash',{request_input_tokens:1000001}),qwen).status,'unknown');
});

test('Standard API value stays explicit, Fast2x and Batch/Flex0.5x are separate counterfactuals',()=>{
  const result=priceReference(row('gpt-6-astra',{service_tier:'fast'}),astra);
  assert.equal(result.reference_mode,'standard_api');assert.equal(result.observed_service_tier,'fast');
  near(result.mode_scenarios.find(s=>s.mode==='fast').base,result.base*2);
  near(result.mode_scenarios.find(s=>s.mode==='batch').base,result.base*.5);
  near(result.mode_scenarios.find(s=>s.mode==='flex').base,result.base*.5);
  assert.ok(!result.mode_scenarios.some(s=>s.multiplier===2.5));
});

test('Plan uses one shared Credits pool, applies night discount once, and excludes embedding workspace',()=>{
  const q=row('qwen3.8-flash',{provider:'bailian_token_plan',input_tokens:100000,request_input_tokens:100000,cached_tokens:0,cache_write_tokens:0,output_tokens:1000,occurred_at:'2026-09-17T17:00:00Z'});
  const d={...q,model:'deepseek-v4.1-flash'};
  const e=row('tongyi-embedding-vision-flash-2026-03-06',{provider:'bailian_embedding_workspace',input_tokens:1000000,output_tokens:0});
  const combined=priced([q,d,e]),plan=combined.bailian_pro,base=plan.scenarios.find(s=>s.id==='base');
  near(base.credits,(.0827+.208*.5)*200);
  near(base.weekly_share,base.credits/40000);
  near(base.allocated_cost_cny,600*12/52*base.weekly_share);
  near(base.promotion_allocated_cost_cny,499*12/52*base.weekly_share);
  const separate=[priced([q]),priced([d])].map(p=>p.bailian_pro.scenarios.find(s=>s.id==='base'));
  near(base.weekly_share,separate[0].weekly_share+separate[1].weekly_share);
  assert.equal(plan.qualified_units,2);assert.equal(plan.shared_pool,true);
  assert.equal(plan.actual_credits,null);assert.equal(plan.actual_tier,null);assert.equal(plan.actual_quota_remaining,null);
  assert.match(plan.kind,/NOT_official/);
});

test('Plan unknown ingestion time cannot assert night discount; no cap at100%; partial usage coverage honest',()=>{
  const d=row('deepseek-v4.1-flash',{provider:'bailian_token_plan',input_tokens:1000000000,request_input_tokens:null,request_count_known:false,cached_tokens:0,cache_write_tokens:0,output_tokens:1000000,occurred_at:'2026-09-17T17:00:00Z',timestamp_kind:'ingestion'});
  const plan=priced([d]).bailian_pro,base=plan.scenarios.find(s=>s.id==='base');
  near(base.credits,2008*200);near(base.credits_lower,1004*200);near(base.credits_upper,2008*200);
  assert.ok(base.weekly_share>1);assert.equal(plan.time_unknown_units,1);
  const partial=priced([d,{...d,output_tokens:undefined}]).bailian_pro;
  near(partial.coverage,.5);assert.equal(partial.priced_units,1);
  const outside=priced([{...d,input_tokens:1000001,request_input_tokens:1000001,request_count_known:true}]).bailian_pro;
  assert.equal(outside.priced_units,0);assert.equal(outside.scenarios[0].weekly_share,null);
});

test('DeepSeek native alternatives use their own cache and schedule; not added to hosted totals',()=>{
  const d=row('deepseek-v4.1-flash',{provider:'bailian_token_plan',input_tokens:100000,request_input_tokens:100000,cached_tokens:90000,cache_write_tokens:0,output_tokens:1000,occurred_at:'2026-09-18T01:00:00Z'});
  const result=priced([d]);
  near(result.api.CNY.base,.01*2+.09*.2+.001*8);
  near(result.alternative_deepseek_native.CNY.base,.01*2+.09*.04+.001*8);
  near(result.alternative_deepseek_native.USD.base,.01*.3+.09*.006+.001*1.2);
  assert.equal(result.api.USD,undefined);
  assert.equal(result.fx.enabled,false);
  const weekend=priced([{...d,occurred_at:'2026-09-19T01:00:00Z'}]);
  near(weekend.alternative_deepseek_native.CNY.base,result.alternative_deepseek_native.CNY.base*.5);
  const unknown=priceUsageRows([{...d,timestamp_kind:'ingestion'}])[0].alternative_references[0];
  assert.equal(unknown.status,'bounded_scenario');
  assert.ok(unknown.reasons.includes('native_request_time_unknown_peak_scenarios'));
  const naive=priceUsageRows([{...d,occurred_at:'2026-09-18T01:00:00'}])[0].alternative_references[0];
  assert.equal(naive.status,'bounded_scenario');
});

test('Pro equivalent is empirical-sensitivity counterfactual, uses weekly allocation convention and separate provider contributions',()=>{
  const a=row('gpt-6-astra',{input_tokens:100000,request_input_tokens:100000,cached_tokens:90000,cache_write_tokens:0,output_tokens:1000});
  const b={...a,provider:'openai_codex_subscription'};
  const result=priced([a,b]),pro=result.chatgpt_pro,s=pro.scenarios.find(x=>x.id==='base_capacity'&&x.tier_monthly_usd===200);
  near(s.weekly_share,.48/s.capacity_api_usd);
  near(s.allocated_cost_usd,200*12/52*s.weekly_share);
  near(s.monthly_fee_value_equivalence,.48/200);
  assert.notEqual(s.weekly_share,s.monthly_fee_value_equivalence);
  assert.equal(pro.actual_account_used_percent,null);assert.equal(pro.actual_weekly_capacity,null);assert.equal(pro.actual_account_tier,null);
  assert.equal(pro.default_tier_monthly_usd,200);assert.match(pro.kind,/NOT_account_quota/);
  assert.equal(pro.calibration.clean_account_match,false);
  const small=pro.scenarios.find(x=>x.id==='base_capacity'&&x.tier_monthly_usd===100);
  near(small.capacity_api_usd,s.capacity_api_usd*.25);
  near(small.weekly_share,s.weekly_share*4);
  const parts=[priced([a]),priced([b])].map(x=>x.chatgpt_pro.scenarios.find(s=>s.id==='base_capacity'&&s.tier_monthly_usd===200));
  near(s.weekly_share,parts[0].weekly_share+parts[1].weekly_share);
});

test('exportable pricing snapshot pins catalog version and currencies, with exact-source provenance',()=>{
  const snapshot=aggregatePricing(priceUsageRows([row()]),{includeCatalog:true});
  const roundtrip=JSON.parse(JSON.stringify(snapshot));
  assert.equal(roundtrip.version,PRICING_VERSION);
  assert.equal(roundtrip.catalog_sha256,catalog.catalog_sha256);
  assert.equal(roundtrip.as_of,'2026-09-29');
  assert.equal(roundtrip.subscription_facts.bailian_pro.model_weights,null);
  assert.ok(roundtrip.source_catalog.some(s=>s.id==='embedding_exact_model'&&s.url.endsWith('/tongyi-embedding-vision-flash')));
  assert.equal(roundtrip.doc_url,'/docs/token-cost-accounting');
});
