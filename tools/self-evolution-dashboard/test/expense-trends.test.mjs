import test from 'node:test';
import assert from 'node:assert/strict';
import {appendExpenseAnchor,buildExpenseTrends,compactExpenseAnchor,expenseTrendsCsv} from '../src/expense-trends.mjs';
import {projectUsage} from '../src/usage.mjs';
const stamp='2026-09-18T08:00:00.000Z';
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-8,`${a} != ${b}`);
function snapshot(at=stamp,amounts={openai_subscription:52,bailian_generation:70,krill:19,embedding:2,gpu:10}){
 const components=Object.entries(amounts).map(([id,amount_cny])=>({id,label:id,provider:({openai_subscription:'openai_codex_subscription',bailian_generation:'bailian_token_plan',krill:'krill',embedding:'bailian_embedding_workspace',gpu:'cloud_market_reference'})[id]||'unknown',amount_cny,status:amount_cny===null?'unpriced':'reference',known_units:amount_cny===null?0:1,unknown_units:amount_cny===null?1:0,basis:'selected-test-basis',source_ids:['fixture'],...(['openai_subscription','bailian_generation'].includes(id)?{account_scope:'pool-'+id,observation_as_of:'2026-09-18T07:00:00.000Z'}:{}),details:id==='krill'?{cny_per_quota_usd:190/840}:{}}));
 return {snapshot_id:'s-'+at,generated_at:at,run:{t0:'2026-09-18T06:00:00.000Z'},workers:[],usage:{facts_id:'f',subscription_accounts:{}},expenses:{version:'exclusive-resource-cost-2026-09-18.v2',catalog_sha256:'price-a',subscription_accounting_version:'quota-v2',as_of:'2026-09-18T07:00:00.000Z',selected_subtotal_cny:components.some(c=>c.amount_cny!==null)?components.reduce((n,c)=>n+(c.amount_cny??0),0):null,components,gpu:{rows:[]}}};
}
const row=(id,at,extra={})=>({request_id:id,occurred_at:at,model:'model-a',provider:'krill',request_count_known:true,actual_calls_known:1,input_tokens:100,cached_tokens:20,cache_write_tokens:10,output_tokens:40,reasoning_tokens:30,total_tokens:140,price_reference:{base:1,currency:'USD',source_ids:['fixture']},...extra});
const nonempty=t=>t.tokens.buckets.filter(b=>b.accounting_units>0);

test('UTC half-open bucket boundaries are independent of timezone offsets and input order',()=>{
 const s=snapshot(),rows=[row('after','2026-09-18T15:15:00+08:00'),row('before','2026-09-18T07:14:59.999Z')];
 const t=buildExpenseTrends(s,{accountingRows:rows,bucketMinutes:15});const bs=nonempty(t);
 assert.deepEqual(bs.map(b=>b.start_at),['2026-09-18T07:00:00.000Z','2026-09-18T07:15:00.000Z']);assert.equal(bs[0].total_tokens,140);assert.equal(bs[1].total_tokens,140);
 assert.deepEqual(t,buildExpenseTrends(s,{accountingRows:[...rows].reverse(),bucketMinutes:15}));
});
test('source event time handles late arrivals, duplicate responses, future and naive times',()=>{
 const s=snapshot(),a=row('a','2026-09-18T07:03:00Z');const t=buildExpenseTrends(s,{accountingRows:[a,{...a,mtime:'2026-09-18T07:59:00Z'},row('future','2026-09-18T09:00:00Z'),row('naive','2026-09-18T07:20:00')]});
 assert.equal(nonempty(t).length,1);assert.equal(nonempty(t)[0].total_tokens,140);assert.equal(t.tokens.coverage.diagnostics.duplicate_rows,1);assert.equal(t.tokens.coverage.diagnostics.future_rows,1);assert.equal(t.tokens.coverage.diagnostics.invalid_timestamps,1);
});
test('unknown usage and unknown cache writes stay null, explicit unclassified input reconciles',()=>{
 const a=row('a','2026-09-18T07:01:00Z',{cache_write_tokens:undefined}),b=row('b','2026-09-18T07:16:00Z',{input_tokens:undefined,output_tokens:undefined,total_tokens:undefined});
 const t=buildExpenseTrends(snapshot(),{accountingRows:[a,b]});const bs=nonempty(t);
 assert.equal(bs[0].ordinary_input_tokens,null);assert.equal(bs[0].cache_write_tokens,null);assert.equal(bs[0].cached_read_tokens,20);assert.equal(bs[0].unclassified_input_tokens,80);assert.equal(bs[1].total_tokens,null);assert.equal(bs[1].unknown_usage_units,1);assert.equal(t.tokens.buckets[0].total_tokens,null);assert.equal(t.tokens.buckets[0].status,'unobserved');
});
test('cache/reasoning are subsets; complete stack equals input+output, embedding once',()=>{
 const t=buildExpenseTrends(snapshot(),{accountingRows:[row('a','2026-09-18T07:00:00Z'),row('emb','2026-09-18T07:02:00Z',{provider:'bailian_embedding_workspace',role:'embedding',input_tokens:10,cached_tokens:0,cache_write_tokens:0,output_tokens:0,reasoning_tokens:0,total_tokens:10})]});const b=nonempty(t)[0];
 assert.equal(b.total_tokens,150);assert.equal(b.ordinary_input_tokens+b.cached_read_tokens+b.cache_write_tokens+b.unclassified_input_tokens+b.output_tokens,150);assert.equal(b.reasoning_tokens,30);assert.equal(t.tokens.composition.find(x=>x.embedding).total_tokens,10);
 const invalid=nonempty(buildExpenseTrends(snapshot(),{accountingRows:[row('x','2026-09-18T07:00:00Z',{cached_tokens:90,cache_write_tokens:90})]}))[0];assert.equal(invalid.ordinary_input_tokens,null);assert.equal(invalid.cached_read_tokens,null);assert.equal(invalid.cache_write_tokens,null);assert.equal(invalid.unclassified_input_tokens,100);
});
test('ingestion, lifetime initial checkpoint and unknown checkpoint interval do not create time spikes',()=>{
 const rows=[row('ingest','2026-09-18T07:00:00Z',{timestamp_kind:'ingestion'}),row(null,'2026-09-18T07:10:00Z',{session_id:'s',checkpoint_id:'c',accounting_basis:'session_incremental_delta',request_count_known:false,total_tokens:9999}),row(null,'2026-09-18T07:15:00Z',{session_id:'s',checkpoint_id:'d',accounting_basis:'unallocated_subset_recovery',total_tokens:0,input_tokens:50000}),row('bound','2026-09-18T07:30:00Z',{session_id:'s',checkpoint_id:'e',accounting_basis:'session_incremental_delta',timestamp_kind:'request_response'})];
 const t=buildExpenseTrends(snapshot(),{accountingRows:rows});assert.equal(nonempty(t).length,1);assert.equal(t.tokens.coverage.total_tokens,140);assert.equal(t.tokens.coverage.untimed_known_tokens,10139);assert.equal(t.tokens.coverage.diagnostics.unallocated_subset_rows,1);
});
test('v1 is rejected; first v2 point has selected amount and no artificial initial spend bucket',()=>{
 const old=snapshot('2026-09-18T07:00:00.000Z',{openai_subscription:526,bailian_generation:191});old.expenses.version='exclusive-resource-cost-2026-09-18.v1';assert.equal(compactExpenseAnchor(old),null);
 const s=snapshot(),t=buildExpenseTrends(s,{history:[{...compactExpenseAnchor(s),expense_version:old.expenses.version,at:old.generated_at,anchor_id:'old'}]});assert.equal(t.cost.anchors.length,1);assert.equal(t.cost.anchors[0].total_cny,153);assert.equal(t.cost.latest_anchor.at,s.generated_at);assert.equal(t.cost.intervals.every(b=>b.increment_cny===null),true);assert.equal(t.cost.header_matches_latest,true);assert.equal(t.cost.adjustments.filter(a=>a.kind==='first_quota_observation').length,2);
});
test('quota observation backfill and account window changes are adjustments, never period spend',()=>{
 const first=snapshot('2026-09-18T07:30:00.000Z',{openai_subscription:50,bailian_generation:null,krill:19}),second=snapshot(stamp,{openai_subscription:52,bailian_generation:70,krill:19});const history=appendExpenseAnchor([],first),t=buildExpenseTrends(second,{history});
 assert.equal(t.cost.anchors.length,2);assert.ok(t.cost.latest_anchor.break_reasons.includes('coverage_or_account_window_change'));assert.ok(t.cost.adjustments.some(a=>a.component_id==='bailian_generation'&&a.kind==='first_quota_observation'&&a.amount_cny===70));assert.ok(t.cost.intervals.every(b=>b.increment_cny===null));
});
test('known timestamped requests after activation drive selected increments at occurrence, not ingestion',()=>{
 const first=snapshot('2026-09-18T07:00:00.000Z'),latest=snapshot();const history=appendExpenseAnchor([],first),rows=[row('before','2026-09-18T06:45:00Z'),row('new','2026-09-18T07:15:00Z'),row('bailian','2026-09-18T07:16:00Z',{provider:'bailian_token_plan',price_reference:{base:999,currency:'CNY'}}),row('emb','2026-09-18T07:17:00Z',{provider:'bailian_embedding_workspace',price_reference:{base:2,currency:'CNY'}})];
 const t=buildExpenseTrends(latest,{history,accountingRows:rows});const b=t.cost.intervals.find(b=>b.increment_cny!==null);near(b.increment_cny,190/840+2);assert.equal(b.start_at,'2026-09-18T07:15:00.000Z');near(b.rate_cny_per_hour,(190/840+2)*4);assert.equal(t.cost.intervals.filter(b=>b.increment_cny!==null).length,1);
});
test('price changes break comparability, previous selected prices never become a negative drop',()=>{
 const first=snapshot('2026-09-18T07:00:00.000Z'),latest=snapshot(stamp,{openai_subscription:52,krill:1});latest.expenses.catalog_sha256='price-b';const t=buildExpenseTrends(latest,{history:appendExpenseAnchor([],first),accountingRows:[row('old','2026-09-18T07:30:00Z')]});assert.equal(t.cost.anchors.length,1);assert.equal(t.cost.rejected_history_anchors,1);assert.ok(t.annotations.some(a=>a.kind==='price_basis_change'));assert.equal(t.cost.intervals.every(b=>b.increment_cny===null),true);
});
test('donut and selected stack reconcile known subtotal; missing component never a wedge',()=>{
 const s=snapshot(stamp,{openai_subscription:52,bailian_generation:null,krill:19,embedding:0,gpu:10});const t=buildExpenseTrends(s);assert.equal(t.composition.reconciles,true);assert.equal(t.composition.segments.length,3);near(t.composition.segments.reduce((n,c)=>n+c.share,0),1);assert.equal(t.composition.excluded[0].id,'bailian_generation');assert.equal(t.composition.excluded[0].partially_included,false);assert.equal(t.cost.anchors[0].components.reduce((n,c)=>n+(c.amount_cny??0),0),t.composition.subtotal_cny);
});
test('compact history skips clock churn, keeps activation, bounds memory and labels dropped spans',()=>{
 const first=snapshot('2026-09-18T07:00:00.000Z');let h=appendExpenseAnchor([],first);h=appendExpenseAnchor(h,snapshot('2026-09-18T07:00:30.000Z'));assert.equal(h.length,1);
 for(let i=1;i<20;i++)h=appendExpenseAnchor(h,snapshot(new Date(Date.parse(first.generated_at)+i*300000).toISOString(),{krill:i}),{maxAnchors:5});assert.equal(h.length,5);assert.equal(h[0].at,first.generated_at);assert.equal(h[1].retention_gap_before,true);assert.ok(JSON.stringify(h).length<20000);
});
test('provider/model/time filters affect token facts, not shared selected gauges; exports pinned and private-safe',()=>{
 const rows=[row('a','2026-09-18T07:10:00Z',{secret:'NEVER_EXPOSE',prompt:'NEVER_EXPOSE',api_key:'NEVER_EXPOSE'}),row('b','2026-09-18T07:20:00Z',{provider:'bailian_token_plan',model:'model-b'}),row('old','2026-09-18T06:00:00Z')],s=snapshot(),t=buildExpenseTrends(s,{accountingRows:rows,window:'1h',provider:'krill',model:'model-a',bucketMinutes:'adaptive'});assert.equal(t.tokens.coverage.total_tokens,140);assert.equal(t.range.bucket_minutes,5);assert.equal(t.composition.subtotal_cny,s.expenses.selected_subtotal_cny);const csv=expenseTrendsCsv(t);assert.ok(csv.includes(s.snapshot_id));assert.ok(csv.includes(s.expenses.catalog_sha256));assert.ok(!csv.includes('NEVER_EXPOSE'));assert.ok(!JSON.stringify(t).includes('NEVER_EXPOSE'));assert.equal(csv.includes('model-b'),false);
});
test('GPU groups keep actual/reference identity, queue excluded and terminal intervals freeze',()=>{
 const s=snapshot();s.workers=[{job_id:1,gpus:2,status:'SUCCEEDED',terminal:true,started_at:'2026-09-18T06:00:00Z',ended_at:'2026-09-18T07:00:00Z'},{job_id:2,gpus:2,status:'PENDING',started_at:'2026-09-18T06:00:00Z'}];const gpu={reported_gpu_model:'NVIDIA L20Z',effective_gpu_model:'NVIDIA H100',reference_gpu_model:'NVIDIA H800',reference_vendor:'AutoDL',gpus:2,observed_gpu_hours:2,estimated_gpu_hours:2,amount_cny:21,status:'reference',scheduler_status:'SUCCEEDED'};s.expenses.gpu.rows=[{job_id:1,...gpu},{job_id:1,...gpu},{job_id:2,...gpu,status:'not_running',scheduler_status:'PENDING'}];const a=buildExpenseTrends(s).gpu;s.generated_at='2026-09-18T12:00:00Z';const b=buildExpenseTrends(s).gpu;assert.equal(a.groups.length,1);assert.equal(a.groups[0].observed_gpu_hours,2);assert.equal(a.groups[0].amount_cny,21);assert.equal(a.groups[0].queued_jobs,1);assert.equal(a.groups[0].effective_gpu_model,'NVIDIA H100');assert.equal(a.groups[0].reference_gpu_model,'NVIDIA H800');assert.deepEqual(a.intervals,b.intervals);assert.equal(a.intervals[0].end_at,'2026-09-18T07:00:00.000Z');
});
test('quota windows follow authoritative jitter aliases, dedup shared points and preserve approximate Bailian point',()=>{
 const s=snapshot();const point=(at,used_percent,resets_at)=>({observed_at:at,used_percent,resets_at,source_ids:['verified']});s.usage.subscription_accounts={version:'quota-v2',openai:{provider:'openai_codex_subscription',account_pool_id:'current',source_ids:['verified'],current_window:{...point('2026-09-18T07:00:00Z',52,1790296244),exact_reset_epochs:[1790296244,1790296245],window_minutes:10080,limit_id:'codex'},historical_windows:[{window_id:'raw-1',account_pool_id:'current',resets_at:1790296244,limit_id:'codex',first_observation:point('2026-09-18T06:00:00Z',50,1790296244),latest_observation:point('2026-09-18T07:00:00Z',52,1790296244)},{window_id:'raw-2',account_pool_id:'current',resets_at:1790296245,limit_id:'codex',first_observation:point('2026-09-18T06:30:00Z',51,1790296245),latest_observation:point('2026-09-18T07:00:00Z',52,1790296245)}]},bailian:{provider:'bailian_token_plan',account_pool_id:'bailian',current_window:{observed_at:'2026-09-18T07:01:00Z',used_percent:null,reference_percent:70,precision:'approximate_lower_anchor'}}};const q=buildExpenseTrends(s).quota;assert.equal(q.pools.length,2);const open=q.pools.find(p=>p.provider==='openai_codex_subscription');assert.equal(open.points.length,3);assert.deepEqual(open.points.map(p=>p.used_percent),[50,51,52]);const b=q.pools.find(p=>p.provider==='bailian_token_plan').points[0];assert.equal(b.used_percent,null);assert.equal(b.reference_percent,70);assert.equal(b.status,'approximate');
});
test('current accounting projector hook can provide disjoint counter rows without replay or reprice',()=>{
 // The canonical projector remains responsible for cumulative/session/fork rules.
 // This test also works before its optional Phase B hook is integrated.
 const events=[10,20,20,30].map((total,i)=>({type:'usage',event_id:'r'+i,source_id:'codex-supervisor',occurred_at:`2026-09-18T07:${String(i*5).padStart(2,'0')}:00Z`,model:'fixture',payload:{request_id:'r'+i,role:'outer_codex',session_id:'same',usage_basis:'session_cumulative_checkpoint',total_tokens:total}}));
 const u=projectUsage(events,[],{});assert.equal(u.known_total_tokens,30);
 const t=buildExpenseTrends(snapshot(),{accountingRows:[row('one','2026-09-18T07:00:00Z',{total_tokens:10}),row('two','2026-09-18T07:10:00Z',{total_tokens:20}),row('two','2026-09-18T07:10:00Z',{total_tokens:20})]});assert.equal(t.tokens.coverage.total_tokens,30);
});
test('realtime rebuild is deterministic, clock alone does not simulate more requests or GPU hours',()=>{
 const s=snapshot(),rows=[row('a','2026-09-18T07:00:00Z')],a=buildExpenseTrends(s,{accountingRows:rows}),b=buildExpenseTrends(structuredClone(s),{accountingRows:structuredClone(rows)});assert.deepEqual(a,b);assert.equal(a.tokens.coverage.total_tokens,140);assert.equal(a.cost.anchors.length,1);assert.throws(()=>buildExpenseTrends(s,{bucketMinutes:7}),/bucketMinutes/);assert.throws(()=>buildExpenseTrends(s,{window:'7d'}),/window/);
});
test('request identifiers are deduplicated within their canonical provider/session namespace',()=>{
 const a=row('local-1','2026-09-18T07:00:00Z',{session_id:'a',total_tokens:11}),b=row('local-1','2026-09-18T07:01:00Z',{session_id:'b',provider:'bailian_token_plan',total_tokens:22});const t=buildExpenseTrends(snapshot(),{accountingRows:[a,b,a]});assert.equal(t.tokens.coverage.total_tokens,33);assert.equal(t.tokens.coverage.diagnostics.duplicate_rows,1);
});
test('a catalogue P to Q to P transition never connects across rejected basis or charges Q-era events',()=>{
 const a=snapshot('2026-09-18T07:00:00.000Z'),b=snapshot('2026-09-18T07:20:00.000Z');b.expenses.catalog_sha256='price-b';const c=snapshot('2026-09-18T07:40:00.000Z');const h=[compactExpenseAnchor(a),compactExpenseAnchor(b)];const t=buildExpenseTrends(c,{history:h,accountingRows:[row('q-period','2026-09-18T07:30:00Z')]});assert.notEqual(t.cost.anchors[0].segment_id,t.cost.anchors[1].segment_id);assert.ok(t.cost.anchors[1].break_reasons.includes('price_basis_gap'));assert.equal(t.cost.activation_at,c.generated_at);assert.ok(t.cost.intervals.every(b=>b.increment_cny===null));
});
test('numeric total without composition is explicitly partial, retains unclassified total',()=>{
 const t=buildExpenseTrends(snapshot(),{accountingRows:[row('total','2026-09-18T07:00:00Z',{total_tokens:100,input_tokens:undefined,output_tokens:undefined,cached_tokens:undefined,cache_write_tokens:undefined})]});const b=nonempty(t)[0];assert.equal(b.status,'partial_observed');assert.equal(b.total_tokens,100);assert.equal(b.unclassified_total_tokens,100);assert.equal(b.ordinary_input_tokens,null);
});
test('running GPU with no receipt endpoint does not create observed occupancy',()=>{
 const s=snapshot();s.workers=[{job_id:1,status:'RUNNING',started_at:'2026-09-18T06:00:00Z',gpus:1}];s.expenses.gpu.rows=[{job_id:1,gpus:1,scheduler_status:'RUNNING',status:'reference',observed_gpu_hours:2,estimated_gpu_hours:4,amount_cny:20}];const t=buildExpenseTrends(s);assert.equal(t.gpu.groups[0].observed_gpu_hours,2);assert.equal(t.gpu.groups[0].estimated_gpu_hours,4);assert.equal(t.gpu.intervals.length,0);
});
test('current quota reference duplicate of historical observed endpoint merges with source union',()=>{
 const s=snapshot();s.usage.subscription_accounts={openai:{provider:'openai_codex_subscription',account_pool_id:'p',current_window:{observed_at:'2026-09-18T07:00:00Z',used_percent:52,reference_percent:52,resets_at:1,exact_reset_epochs:[1,2],limit_id:'codex',source_ids:['current']},historical_windows:[{account_pool_id:'p',window_id:'old',resets_at:2,limit_id:'codex',latest_observation:{observed_at:'2026-09-18T07:00:00Z',used_percent:52,source_ids:['historic']}}]}};const pools=buildExpenseTrends(s).quota.pools;assert.equal(pools.length,1);assert.equal(pools[0].points.length,1);assert.deepEqual(pools[0].points[0].source_ids,['current','historic']);
});
test('late source correction is annotated and never converted to a negative spend increment',()=>{
 const first=snapshot('2026-09-18T07:00:00.000Z',{krill:30}),last=snapshot(stamp,{krill:20}),h=appendExpenseAnchor([],first);const t=buildExpenseTrends(last,{history:h,accountingRows:[row('historic','2026-09-18T06:59:00Z')]});assert.ok(t.cost.adjustments.some(a=>a.kind==='source_backfill_or_revaluation'&&a.amount_cny===-10));assert.ok(t.cost.latest_anchor.break_reasons.includes('source_correction'));assert.ok(t.cost.intervals.every(b=>b.increment_cny===null));
});
