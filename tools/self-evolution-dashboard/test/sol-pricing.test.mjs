import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {catalog,priceUsageRows,priceReference} from '../src/pricing.mjs';
import {legacyCosts} from '../src/v2-legacy-costs.mjs';

const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-10,`${actual} != ${expected}`);
const sol=catalog.api_references.find(card=>card.model==='gpt-6-sol');
test('GPT-6.1 Sol has its own verified cache tariff and preserves the previous Sol reference',()=>{
 const card=catalog.api_references.find(card=>card.model==='gpt-6.1-sol');
 assert.equal(card.tiers[0].cached_input_per_million,.1);
 assert.equal(sol.tiers[0].cached_input_per_million,.2);
 const usage={provider:'krill',model:'gpt-6.1-sol',input_tokens:1000,cached_tokens:400,cache_write_tokens:200,output_tokens:100,request_count_known:true,request_input_tokens:1000};
 near(priceUsageRows([usage])[0].price_reference.base,.00234);
 assert.equal(catalog.sources.find(s=>s.id===card.source_ids[0]).url,'https://developers.openai.com/api/docs/models/gpt-6.1-sol');
});
const row={provider:'krill',model:'gpt-6-sol',input_tokens:1000,cached_tokens:400,cache_write_tokens:200,output_tokens:100,reasoning_tokens:40,request_count_known:true,request_input_tokens:1000};

test('Sol exact-model card has its own dated source and preserves the existing Astra card',()=>{
 assert.equal(sol.id,'openai_sol_standard_20260927');assert.equal(sol.pricing_version,'openai-sol-2026-09-27-v1');
 assert.deepEqual(sol.tiers[0],{id:'normal',input_max_inclusive:272000,uncached_input_per_million:2,cached_input_per_million:.2,cache_write_per_million:2.5,output_per_million:10});
 const source=catalog.sources.find(s=>s.id===sol.source_ids[0]);assert.equal(source.checked_at,'2026-09-27');assert.equal(source.url,'https://developers.openai.com/api/docs/models/gpt-6-sol');
 const frozen=JSON.parse(fs.readFileSync(new URL('../pricing/openai-2026-09-18.json',import.meta.url))).models.find(m=>m.model==='gpt-6-astra');
 const astra=catalog.api_references.find(c=>c.model===frozen.model);
 assert.equal(astra.id,'openai_astra_standard');assert.deepEqual(astra.source_ids,frozen.sources);
 assert.equal(astra.tiers[0].uncached_input_per_million,frozen.rates.input);assert.equal(astra.tiers[0].output_per_million,frozen.rates.output);
 near(priceUsageRows([{...row,model:'gpt-6-astra'}])[0].price_reference.base,.0119);
 near(priceUsageRows([row])[0].price_reference.base,.00238);
 assert.equal(priceUsageRows([{...row,model:'gpt-6-sol-unverified-alias'}])[0].price_reference.status,'unknown');
});
test('Sol cache subsets, long-context bounds and mode comparisons do not reuse Astra dollars',()=>{
 near(priceReference({...row,reasoning_tokens:100},sol).base,.00238);
 const missing=priceReference({...row,cached_tokens:undefined},sol);near(missing.lower,.00166);near(missing.base,.0031);assert.equal(missing.status,'bounded_scenario');
 assert.equal(priceReference({...row,cached_tokens:1001},sol).status,'unknown');
 const short=priceReference({...row,input_tokens:272000,request_input_tokens:272000,cached_tokens:0,cache_write_tokens:0,output_tokens:1000},sol);
 const long=priceReference({...row,input_tokens:272001,request_input_tokens:272001,cached_tokens:0,cache_write_tokens:0,output_tokens:1000},sol);
 near(short.base,.554);near(long.base,1.103004);
 const aggregate=priceReference({...row,input_tokens:1000000,request_input_tokens:null,request_count_known:false,cached_tokens:0,cache_write_tokens:0,output_tokens:1000},sol);
 near(aggregate.lower,2.01);near(aggregate.upper,4.015);assert.ok(aggregate.reasons.includes('individual_context_unknown_normal_long_scenarios'));
 const fast=priceReference({...row,service_tier:'fast'},sol);assert.equal(fast.reference_mode,'standard_api');near(fast.base,.00238);near(fast.mode_scenarios.find(s=>s.mode==='fast').base,.00476);
});
test('current mixed-model Krill projection retains Astra cost and adds only the Sol reference conversion',()=>{
 const snapshot={snapshot_id:'mixed-owner-switch',generated_at:'2026-09-27T10:00:00Z',run:{t0:'2026-09-27T09:00:00Z'},dashboard:{workers:[],usage_timeline:[
  {id:'astra-before',provider:'krill',model:'gpt-6-astra',at:'2026-09-27T09:10:00Z',input_tokens:1000,cached_input_tokens:0,cache_write_tokens:0,output_tokens:100,timestamp_kind:'request_response',request_count_known:true,actual_calls_known:1},
  {id:'sol-after',provider:'krill',model:'gpt-6-sol',at:'2026-09-27T09:20:00Z',input_tokens:1000,cached_input_tokens:0,cache_write_tokens:0,output_tokens:100,timestamp_kind:'request_response',request_count_known:true,actual_calls_known:1},
 ]}};
 const old=legacyCosts({...snapshot,dashboard:{...snapshot.dashboard,usage_timeline:snapshot.dashboard.usage_timeline.slice(0,1)}});
 const mixed=legacyCosts(snapshot),base=old.expenses.components.find(c=>c.id==='krill'),combined=mixed.expenses.components.find(c=>c.id==='krill');
 near(base.amount_cny,.015*190/840);near(combined.amount_cny,(.015+.003)*190/840);
 assert.equal(combined.details.cny_per_quota_usd,190/840);assert.equal(mixed.usage.pricing.unpriced_units,0);
 const astra=mixed.usage.by_model_provider.find(r=>r.model==='gpt-6-astra'),solRow=mixed.usage.by_model_provider.find(r=>r.model==='gpt-6-sol');
 near(astra.pricing.api.USD.base,.015);near(solRow.pricing.api.USD.base,.003);
 assert.match(mixed.expenses.exclusions.find(text=>text.startsWith('Krill ')),/不是 Krill 实际账单/);
});
