import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {legacyCosts} from '../src/v2-legacy-costs.mjs';
import {parseExpenseTrendQuery} from '../src/expense-trends-query.mjs';
import {expenseTrendsCsv} from '../src/expense-trends.mjs';
const fixture=()=>({snapshot_id:'v2-current',generated_at:'2026-09-22T02:00:00.000Z',run:{t0:'2026-09-22T00:00:00.000Z'},dashboard:{
  usage_timeline:[
    {id:'u1',attempt_id:'a1',at:'2026-09-22T00:30:00.000Z',provider:'krill',model:'gpt-6-astra',input_tokens:1000000,cached_input_tokens:200000,output_tokens:10000},
    {id:'u2',attempt_id:'a1',at:'2026-09-22T00:30:00.000Z',provider:'bailian-token-plan',model:'qwen3.8-flash',input_tokens:1000,cached_input_tokens:null,output_tokens:50},
    {id:'u3',attempt_id:'a2',at:'2026-09-22T01:10:00.000Z',provider:'krill',model:'gpt-6-astra',input_tokens:100,cached_input_tokens:0,output_tokens:10},
    {id:'u4',attempt_id:'a2',at:'2026-09-22T01:10:00.000Z',provider:'bailian-native',model:'tongyi-embedding-vision-flash-2026-03-06',input_tokens:100,output_tokens:1},
    {id:'u5',attempt_id:'a2',at:'2026-09-22T01:10:00.000Z',provider:'krill',model:'gpt-6-astra',input_tokens:null,output_tokens:null},
  ],workers:[{id:'a1',job_id:1,hardware:'NVIDIA L20Z',hardware_basis:'bootstrap_nvidia_smi',started_at:'2026-09-22T00:00:00.000Z',ended_at:'2026-09-22T01:00:00.000Z',gpu_hours:null,gpus:1,gpu_hours_lifecycle_upper:1,reserved_gpu_hours:1}]}});
test('current receipt matrix uses original prices, confirmed hardware mapping and no historical quota',()=>{
  const source=fixture(),before=JSON.stringify(source),c=legacyCosts(source);
  assert.equal(JSON.stringify(source),before);
  assert.equal(c.usage.by_model_provider.length,3);
  assert.equal(c.usage.known_total_tokens,1011261);
  assert.equal(c.usage.actual_calls_known,null);
  assert.equal(c.usage.subscription_accounts.bailian,null);
  assert.equal(c.usage.subscription_accounts.openai,null);
  assert.equal(c.usage.pricing.chatgpt_pro,null);
  assert.equal(c.usage.pricing.bailian_pro,null);
  const card=c.usage.pricing.reference_catalog.find(r=>r.model==='gpt-6-astra');
  assert.equal(card.tiers[0].uncached_input_per_million,10);
  assert.equal(card.tiers[0].output_per_million,50);
  const krill=c.expenses.components.find(r=>r.id==='krill');
  assert.equal(krill.details.cny_per_quota_usd,190/840);
  assert.equal(krill.details.market_channel_multiplier_applied,false);
  for(const id of ['openai_subscription','bailian_generation','gpu'])assert.equal(c.expenses.components.find(r=>r.id===id).amount_cny,null);
  assert.equal(c.expenses.gpu.rows[0].reported_gpu_model,'NVIDIA L20Z');
  assert.equal(c.expenses.gpu.rows[0].effective_gpu_model,'NVIDIA H100');
  assert.equal(c.expenses.gpu.rows[0].override_provenance.basis,'user_confirmation');
  assert.equal(c.expenses.gpu.rows[0].observed_gpu_hours,null);
  assert.equal(c.expenses.gpu.rows[0].estimated_gpu_hours,1);
  assert.equal(c.expenses.gpu.rows[0].amount_cny,null);
  const group=c.expenses.gpu.by_hardware[0];
  assert.equal(group.reference_gpu_model,'NVIDIA H800');
  assert.equal(group.rate_per_gpu_hour_cny,10.5);
  assert.match(c.expenses.exclusions.find(x=>x.startsWith('GPU ')),/排队与收集/);
});
test('normalized resource receipt takes precedence without duplicating a detail worker and charges only measured RTX 4090 hours',()=>{
  const source=fixture(),before=JSON.stringify(source);
  source.workers=[{
    job_id:1,scheduler_task_id:'scheduler-1',gpu_model:'NVIDIA GeForce RTX 4090',hardware_basis:'scheduler_runtime_receipt',
    cluster:'baidu_bj_4090',status:'SUCCEEDED',terminal:true,gpus:1,gpu_hours:.5,gpu_hours_basis:'scheduler_running_interval',
    gpu_hours_as_of:'2026-09-22T01:00:00.000Z',started_at:'2026-09-22T00:00:00.000Z',ended_at:'2026-09-22T01:00:00.000Z',
  }];
  const c=legacyCosts(source),gpu=c.expenses.components.find(r=>r.id==='gpu'),row=c.expenses.gpu.rows[0];
  assert.equal(c.workers.length,1);
  assert.equal(row.reported_gpu_model,'NVIDIA GeForce RTX 4090');
  assert.equal(row.effective_gpu_model,'NVIDIA GeForce RTX 4090');
  assert.equal(row.observed_gpu_hours,.5);
  assert.equal(row.estimated_gpu_hours,1);
  assert.equal(row.amount_cny,.99);
  assert.equal(gpu.amount_cny,.99);
  assert.equal(gpu.details.observed_gpu_hours,.5);
  // The source snapshot stays a read-only controller projection.
  assert.equal(JSON.stringify({...source,workers:undefined}),before);
});
test('receipt mapping retains actual model and raw provider evidence while using the priced provider namespace',()=>{
  const source=fixture();
  source.dashboard.usage_timeline=[{
    id:'actual-model',attempt_id:'a1',at:'2026-09-22T00:30:00.000Z',provider:'bailian-native',actual_provider_id:'bailian',
    model:'configured-parent-model',actual_model:'tongyi-embedding-vision-flash-2026-03-06',input_tokens:100,output_tokens:7,
  }];
  const c=legacyCosts(source),row=c.usage.by_model_provider[0];
  assert.equal(row.provider,'bailian_embedding_workspace');
  assert.equal(row.model,'tongyi-embedding-vision-flash-2026-03-06');
  assert.equal(row.input_tokens,100);
  assert.equal(row.output_tokens,7);
  assert.equal(row.embedding_tokens,107);
  assert.equal(c.expenses.components.find(r=>r.id==='embedding').amount_cny,.000015);
});
test('persisted integrity aggregates retain their separate role, exact calls and cache evidence',()=>{
  const source=fixture();source.dashboard.usage_timeline=[
    {id:'integrity:run:1',attempt_id:'integrity-a',at:'2026-09-22T01:10:00.000Z',provider:'krill',actual_provider_id:'krill',model:'gpt-6-astra',actual_model:'gpt-6-astra',role:'integrity_probe',request_purpose:'integrity_probe',input_tokens:10,output_tokens:2,cached_input_tokens:null,request_count_known:true,actual_calls_known:1},
    {id:'integrity:run:2',attempt_id:'integrity-a',at:'2026-09-22T01:11:00.000Z',provider:'krill',actual_provider_id:'krill',model:'gpt-6-astra',actual_model:'gpt-6-astra',role:'integrity_probe',request_purpose:'integrity_probe',input_tokens:100,output_tokens:3,cached_input_tokens:90,request_count_known:true,actual_calls_known:10},
  ];
  const c=legacyCosts(source),role=c.usage.by_role.find(r=>r.role==='integrity_probe');
  assert.equal(role.input_tokens,110);assert.equal(role.output_tokens,5);assert.equal(role.cached_tokens,90);assert.equal(role.actual_calls_known,11);
  assert.equal(c.usage.actual_calls_known,11);assert.equal(c.expenseTrends({window:'all'}).tokens.composition[0].total_tokens,115);
});
test('original query contract supports windows, bucket widths and actual provider/model filters',()=>{
  const source=fixture(),c=legacyCosts(source),snapshot={...source,usage:c.usage,expenses:c.expenses};
  for(const bucket of ['5','15','60','adaptive'])for(const window of ['1h','6h','24h','all']){
    const query=parseExpenseTrendQuery(new URLSearchParams({snapshot_id:source.snapshot_id,bucket_minutes:bucket,window,provider:'krill',model:'gpt-6-astra'}),snapshot);
    const t=c.expenseTrends(query);
    assert.equal(t.pin.snapshot_id,source.snapshot_id);
    assert.equal(t.composition.subtotal_cny,c.expenses.selected_subtotal_cny);
    assert.equal(t.cost.header_matches_latest,true);
    assert.ok(t.tokens.composition.every(r=>r.provider==='krill'&&r.model==='gpt-6-astra'));
    assert.equal(t.tokens.coverage.request_count,null);
    assert.equal(t.quota.pools.length,0);
  }
  const all=c.expenseTrends({window:'all'});
  assert.equal(all.tokens.coverage.total_tokens,c.usage.known_total_tokens);
  assert.equal(all.tokens.coverage.unknown_usage_units,1);
  assert.equal(all.gpu.intervals.length,0);
  assert.ok(all.cost.anchors.length>2);
  assert.ok(all.cost.intervals.some(b=>b.increment_cny>0&&b.rate_cny_per_hour>0));
  assert.match(all.tokens.notice,/尝试完成/);
  assert.match(expenseTrendsCsv(all),/usage_bucket/);
  assert.throws(()=>parseExpenseTrendQuery('snapshot_id=old',snapshot),e=>e.status===409);
  assert.throws(()=>parseExpenseTrendQuery('provider=does-not-exist',snapshot),e=>e.status===400);
});
test('unmodified original expense, usage and full chart components render the v2 contracts',async()=>{
  const require=createRequire(import.meta.url),components={};
  for(const name of ['expenses-pane','usage-pane','expense-charts']){
    const compiled=await build({entryPoints:[new URL(`../src/${name}.jsx`,import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',loader:{'.css':'empty'},plugins:[{name:'shared-react',setup(builder){builder.onResolve({filter:/^react$/},()=>({path:pathToFileURL(require.resolve('react')).href,external:true}));}}]});
    components[name]=(await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`)).default;
  }
  const source=fixture(),c=legacyCosts(source),snapshot={...source,usage:c.usage,expenses:c.expenses};
  const expense=renderToStaticMarkup(React.createElement(components['expenses-pane'],{snapshot,onToken:()=>{}}));
  const usage=renderToStaticMarkup(React.createElement(components['usage-pane'],{snapshot,usage:c.usage,snapshotId:source.snapshot_id}));
  const charts=renderToStaticMarkup(React.createElement(components['expense-charts'],{snapshot,trends:c.expenseTrends({window:'all'})}));
  for(const label of ['GPU 资源时长、硬件与市场参考','市场参考卡 / 单价','费用 JSON','费用 CSV'])assert.ok(expense.includes(label));
  for(const label of ['模型 × Provider 用量矩阵','官方 API 替代价值比较','尚无可归属到该账户池'])assert.ok(usage.includes(label));
  for(const label of ['资源等效累计参考','可归因资源增量','Token 用量趋势','已知费用组成','M Token / 分钟','趋势 Provider','趋势模型'])assert.ok(charts.includes(label),label);
  assert.ok(!usage.includes('用户报告略高于 70%'));
});
