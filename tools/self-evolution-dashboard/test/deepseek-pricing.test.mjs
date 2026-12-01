import test from 'node:test';
import assert from 'node:assert/strict';
import {priceUsageRows} from '../src/pricing.mjs';
import {legacyCosts} from '../src/v2-legacy-costs.mjs';

const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-10,`${actual} != ${expected}`);
const usage={provider:'deepseek-direct',model:'deepseek-flash',input_tokens:1000000,cached_tokens:900000,output_tokens:1000,request_count_known:true,request_input_tokens:1000000,timestamp_kind:'request_response'};
const price=(occurred_at,extra={})=>priceUsageRows([{...usage,occurred_at,...extra}])[0].price_reference;
const off=.1+.9*.02+.001*4;

test('DeepSeek holiday calendar uses Beijing dates, peak boundaries, and off-peak make-up weekends',()=>{
  for(const at of ['2026-09-30T01:00:00Z','2026-10-08T06:00:00Z'])near(price(at).base,off*2);
  for(const at of ['2026-09-30T00:59:59Z','2026-09-30T04:00:00Z','2026-09-30T10:00:00Z','2026-10-01T01:00:00Z','2026-10-07T06:00:00Z','2026-10-01T09:00:00+08:00','2026-10-10T01:00:00Z','2026-02-23T01:00:00Z'])near(price(at).base,off);
  near(price('2026-10-01T01:00:00Z',{provider:'bailian_token_plan',model:'deepseek-v4.1-flash'}).base,.1*2+.9*.2+.001*8);
});

test('unknown DeepSeek request times and unverified calendar years retain bounds; missing usage is not free',()=>{
  for(const [at,extra] of [['2026-10-01T01:00:00Z',{timestamp_kind:'ingestion'}],['2026-10-01T09:00:00',{}],['2027-10-01T01:00:00Z',{}]]){
    const p=price(at,extra);assert.equal(p.status,'bounded_scenario');near(p.lower,off);near(p.upper,off*2);
  }
  assert.ok(price('2027-10-01T01:00:00Z').reasons.includes('native_holiday_calendar_year_unknown'));
  near(price('2027-10-01T11:00:00Z').base,off);
  assert.equal(price('2026-10-01T01:00:00Z',{input_tokens:null,output_tokens:null,cached_tokens:null}).status,'unknown');
});

test('dashboard DeepSeek model total and expense total both apply holiday rates without mutating receipts',()=>{
  const row={id:'holiday',provider:usage.provider,model:usage.model,task_kind:'evaluate',at:'2026-10-01T01:00:00Z',timestamp_kind:'request_response',request_count_known:true,actual_calls_known:1,input_tokens:usage.input_tokens,cached_input_tokens:usage.cached_tokens,output_tokens:usage.output_tokens};
  const snapshot={generated_at:'2026-10-01T02:00:00Z',run:{t0:'2026-09-30T20:00:00Z'},billing_config:{usd_cny:6.71,gpt_channel_multiplier:.2,bailian_multiplier:9/13,astra_channel_markup:1.8},dashboard:{workers:[],usage_timeline:[row,{...row,id:'missing',input_tokens:null,cached_input_tokens:null,output_tokens:null,request_count_known:false,actual_calls_known:null}]}};
  const before=structuredClone(snapshot),result=legacyCosts(snapshot),model=result.usage.model_billing.models.find(r=>r.model===usage.model);
  near(model.actual_cny,off);near(result.expenses.components.find(r=>r.id==='model:deepseek-flash').amount_cny,off);
  assert.equal(model.unknown_units,1);assert.deepEqual(snapshot,before);
});
