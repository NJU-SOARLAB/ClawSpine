import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {build} from 'esbuild';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {finite, instant, dateLabel, timeDomain, lineSegments, knownDonutSegments, tokenPlotValue, tokenDisplayBucket, trendsQuery, pinnedToSnapshot, matchesTrendQuery, axisNumber, gpuDisplayLabel, quotaPoolPresentation, readableBasis} from '../src/expense-chart-view.mjs';

const require=createRequire(import.meta.url);
const compiled=await build({entryPoints:[new URL('../src/expense-charts.jsx',import.meta.url).pathname],bundle:true,write:false,format:'esm',platform:'node',loader:{'.css':'empty'},plugins:[{name:'shared-react',setup(builder){builder.onResolve({filter:/^react$/},()=>({path:pathToFileURL(require.resolve('react')).href,external:true}));}}]});
const {default:ExpenseCharts}=await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString('base64')}`);

const fixture=()=>({
  schema_version:'expense-trends.v1',pin:{snapshot_id:'snapshot-fixed',valuation_at:'2026-09-18T07:00:00Z',expense_version:'expense-v2',catalog_sha256:'catalog-fixed',history_basis:'v2_activation_no_legacy_backfill',scope_note:'Known partial scope'},
  range:{start_at:'2026-09-18T06:45:00Z',end_at:'2026-09-18T07:00:00Z',bucket_minutes:15,window:'all'},
  cost:{anchors:[{anchor_id:'a',at:'2026-09-18T07:00:00Z',snapshot_id:'snapshot-fixed',total_cny:30,segment_id:'v2',components:[{id:'krill',label:'Krill',provider:'krill',amount_cny:10,status:'reference',basis:'package190/840',source_ids:['fixture']},{id:'gpu',label:'GPU',provider:'gpu',amount_cny:20,status:'reference',basis:'per-card hour reference',source_ids:['fixture']}]}],intervals:[{start_at:'2026-09-18T06:45:00Z',end_at:'2026-09-18T07:00:00Z',increment_cny:null,rate_cny_per_hour:null,status:'unknown',adjustments:[{kind:'first_observation',amount_cny:30,note:'not interval spending'}]}],header_matches_latest:true},
  composition:{subtotal_cny:30,segments:[{id:'krill',label:'Krill',amount_cny:10,share:1/3,basis:'package190/840',source_ids:['fixture']},{id:'gpu',label:'GPU',amount_cny:20,share:2/3,basis:'observed hours',source_ids:['fixture']}],excluded:[{id:'unknown',label:'Unknown resource',unknown_units:2,reason:'No source price'}],known_components:2,total_components:3},
  tokens:{buckets:[{start_at:'2026-09-18T06:45:00Z',end_at:'2026-09-18T07:00:00Z',ordinary_input_tokens:60,cached_read_tokens:30,cache_write_tokens:10,output_tokens:20,input_tokens:100,total_tokens:120,tokens_per_minute:8,request_count:1,cache_hit_ratio:.3,unknown_usage_units:0,status:'observed'}],dimensions:{providers:['krill'],models:['gpt-6-astra']},coverage:{known_usage_units:1,unknown_usage_units:0},composition:[{model:'gpt-6-astra',provider:'krill',total_tokens:120}]},
  gpu:{groups:[{id:'gpu1',label:'H100',reported_gpu_model:'L20Z',effective_gpu_model:'H100',reference_gpu_model:'H800',observed_gpu_hours:2,estimated_gpu_hours:3,amount_cny:20,jobs:1,status:'reference'}]},
  quota:{pools:[{id:'pool',provider:'bailian_token_plan',account_pool_id:'bailian-personal',window_id:'user-dated-window',label:'百炼用户日期锚点',project_attribution:'未知',points:[{at:'2026-09-18T06:00:00Z',used_percent:null,reference_percent:70,precision:'approximate_user_anchor',status:'approximate',source_ids:['user-confirmation']}]}]},annotations:[]
});
const render=(trends,props={})=>renderToStaticMarkup(React.createElement(ExpenseCharts,{snapshot:{snapshot_id:'snapshot-fixed'},trends,...props}));

test('presentation helpers preserve missing versus genuine zero and use explicit UTC+8 labels',()=>{
  assert.equal(finite(null),false);assert.equal(finite(undefined),false);assert.equal(finite(''),false);assert.equal(finite(0),true);
  assert.equal(instant('invalid'),null);assert.match(dateLabel('2026-09-18T00:00:00Z'),/08:00/);
  assert.equal(axisNumber(8309654),'8.31M');assert.equal(axisNumber(15440),'15.4k');assert.equal(axisNumber(619.19),'619.19');
});

test('cost lines break at unknown amounts and version boundaries, single anchor remains one point',()=>{
  const segments=lineSegments([{at:'2026-09-18T00:00Z',value:10,segment:'v2'},{at:'2026-09-18T00:01Z',value:null,segment:'v2'},{at:'2026-09-18T00:02Z',value:11,segment:'v2'},{at:'2026-09-18T00:03Z',value:12,segment:'v3'}]);
  assert.deepEqual(segments.map(row=>row.length),[1,1,1]);
  const [low,high]=timeDomain(['2026-09-18T00:00Z']);assert.equal(high-low,60000);assert.equal(low+30000,instant('2026-09-18T00:00Z'));
});

test('donut excludes missing/zero values and uses supplied known subtotal without renormalizing',()=>{
  const rows=knownDonutSegments([{id:'a',amount_cny:10},{id:'b',amount_cny:20},{id:'missing',amount_cny:null},{id:'zero',amount_cny:0}],30);
  assert.equal(rows.length,2);assert.equal(rows.reduce((sum,row)=>sum+row.fraction,0),1);
  assert.equal(knownDonutSegments([{id:'a',amount_cny:10}],30)[0].fraction,1/3);
});

test('token rate uses actual interval duration and never fills unknown cache split with zero',()=>{
  const bucket={start_at:'2026-09-18T00:00Z',end_at:'2026-09-18T00:05Z',ordinary_input_tokens:100,cache_write_tokens:null};
  assert.equal(tokenPlotValue(bucket,'ordinary_input_tokens','rate',15),20);
  assert.equal(tokenPlotValue(bucket,'ordinary_input_tokens','interval',15),100);
  assert.equal(tokenPlotValue(bucket,'cache_write_tokens','rate',15),null);
  assert.equal(tokenPlotValue({...bucket,effective_end_at:'2026-09-18T00:02Z'},'ordinary_input_tokens','rate',15),50);
  assert.equal(tokenPlotValue({...bucket,effective_end_at:bucket.start_at},'ordinary_input_tokens','rate',15),null);
});

test('unknown cache decomposition preserves full known input without adding overlapping subsets',()=>{
  const legacy=tokenDisplayBucket({input_tokens:100,ordinary_input_tokens:null,cached_read_tokens:30,cache_write_tokens:null,output_tokens:20});
  assert.equal(legacy.unsplit_input_tokens,100);assert.equal(legacy.cached_read_tokens,null);
  const authoritative=tokenDisplayBucket({input_tokens:100,ordinary_input_tokens:null,cached_read_tokens:30,cache_write_tokens:null,unclassified_input_tokens:70,output_tokens:20});
  assert.equal(authoritative.unsplit_input_tokens,70);assert.equal(authoritative.cached_read_tokens,30);
  assert.equal(['ordinary_input_tokens','cached_read_tokens','cache_write_tokens','unsplit_input_tokens','output_tokens'].reduce((sum,key)=>sum+(authoritative[key]||0),0),120);
});

test('query filter encoding is deterministic and snapshot mismatches are rejected',()=>{
  assert.equal(trendsQuery({bucketMinutes:5,window:'6h',provider:'all',model:'all'}),'bucket_minutes=5&window=6h');
  assert.equal(new URLSearchParams(trendsQuery({provider:'provider/one',model:'model two'})).get('model'),'model two');
  assert.equal(pinnedToSnapshot({pin:{snapshot_id:'a'}},{snapshot_id:'b'}),false);
  assert.equal(pinnedToSnapshot({pin:{snapshot_id:'a'}},{snapshot_id:'a'}),true);
});

test('old filtered response cannot display under changed window/provider/model controls',()=>{
  const trends=fixture(),query={bucketMinutes:15,window:'all',provider:'all',model:'all'};
  assert.equal(matchesTrendQuery(trends,query),true);
  for(const changed of [{window:'6h'},{provider:'krill'},{model:'gpt-6-astra'},{bucketMinutes:5}])assert.equal(matchesTrendQuery(trends,{...query,...changed}),false);
  trends.filters={provider:'krill',model:'gpt-6-astra'};assert.equal(matchesTrendQuery(trends,{...query,provider:'krill',model:'gpt-6-astra'}),true);
});

test('six chart groups render real initial point and preserve mixed-scope warning',()=>{
  const markup=render(fixture());
  for(const title of ['资源等效累计参考','可归因资源增量','已知费用组成','Token 用量趋势','GPU 时长与参考费用','周配额真实观察'])assert.ok(markup.includes(`aria-label="${title}"`),title);
  assert.ok(markup.includes('当前有 1 个可比初始点'));assert.ok(markup.includes('账户累计读数与实验累计资源'));
  assert.ok(markup.includes('not interval spending'));assert.ok(!markup.includes('NaN'));assert.ok(!markup.includes('Infinity'));
});

test('donut exposes exclusions and source basis, does not generate unknown wedge',()=>{
  const markup=render(fixture());
  assert.ok(markup.includes('No source price'));assert.ok(markup.includes('2 个未定价单元'));
  assert.ok(markup.includes('33.3%'));assert.ok(markup.includes('66.7%'));assert.ok(markup.includes('package190/840'));
  assert.ok(!markup.includes('aria-label="Unknown resource；'));
});

test('quota renders dated approximate point with no interpolating path and GPU proxy stays distinct',()=>{
  const markup=render(fixture());
  const quota=markup.slice(markup.indexOf('aria-label="周配额真实观察"'));
  assert.ok(quota.includes('70 %'));assert.ok(quota.includes('近似用户参考点'));assert.ok(quota.includes('user-confirmation'));assert.ok(!quota.includes('<path'));
  assert.ok(markup.includes('实际硬件：H100；原始标签：L20Z'));assert.ok(markup.includes('价格参考硬件：H800'));assert.ok(markup.includes('代理卡型'));
});

test('prior quota anchor and GPU cumulative scope remain explicit under short time window',()=>{
  const data=fixture();data.quota.pools[0].points[0].outside_selected_window=true;
  const markup=render(data);
  assert.ok(markup.includes('此为所选时间窗之前最近的真实观察'));
  assert.ok(markup.includes('包含所选时间窗之前最近的真实观察'));
  assert.ok(markup.includes('不受上方时间窗口影响'));
  assert.ok(!markup.includes('估算上界'));
  assert.ok(markup.includes('aria-label="区间估算 GPU 小时"'));
});

test('stale pins hide charts, export query remains pinned to selected snapshot',()=>{
  const data=fixture();data.pin.snapshot_id='old';const markup=render(data);
  assert.ok(markup.includes('暂不展示旧图'));assert.ok(markup.includes('<div hidden="" class="expense-charts-data">'));
  assert.ok(markup.includes('snapshot_id=snapshot-fixed'));assert.ok(markup.includes('/api/expense-trends.csv?'));
});

test('loading and empty render accessible state without sample data or monetary guesses',()=>{
  const loading=render(null,{loading:true});assert.ok(loading.includes('aria-busy="true"'));assert.ok(loading.includes('正在对齐'));
  const empty=render(null);assert.ok(empty.includes('等待首个同版本趋势快照'));assert.ok(!empty.includes('¥'));
});

test('readability polish collapses identifiers, prioritizes current quota and distinguishes unknown GPU regions',()=>{
  const data=fixture();data.quota.pools.unshift({id:'old',provider:'openai_codex_subscription',account_pool_id:'legacy',window_id:'old-hash',points:[]},{id:'now',provider:'openai_codex_subscription',account_pool_id:'user-confirmed-current-pro',window_id:'current-reset',points:[]});
  const markup=render(data),visibleHeader=markup.slice(markup.indexOf('<p class="expense-charts-pin">'),markup.indexOf('<details class="expense-chart-provenance expense-charts-metadata">'));
  assert.ok(visibleHeader.includes('数据截至'));assert.ok(!visibleHeader.includes('catalog-fixed'));assert.ok(!visibleHeader.includes('snapshot-fixed'));
  assert.ok(markup.indexOf('<h4>OpenAI Pro · 当前周（20x）')<markup.indexOf('<h4>百炼个人 Pro · 最近观测'));
  assert.ok(markup.includes('<details class="expense-chart-history"><summary>历史窗口'));
  assert.equal(gpuDisplayLabel({effective_gpu_model:'unknown',region:'cn-shanghai'}),'上海 · 硬件待确认');
  assert.equal(gpuDisplayLabel({effective_gpu_model:'unknown',region:'cn-beijing'}),'北京 · 硬件待确认');
  assert.equal(gpuDisplayLabel({effective_gpu_model:'unknown',region:'cn-beijing',jobs:2,running_jobs:2}),'北京 · 2 个运行中作业尚未回传硬件');
  assert.equal(quotaPoolPresentation({provider:'bailian_token_plan'}).legacy,false);
  assert.equal(readableBasis('provider_account_attribution_missing'),'尚未确认计入哪个服务商或账户');
});
