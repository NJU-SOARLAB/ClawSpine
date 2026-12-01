import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeQuotaObservations,summarizeQuotaWindows,cumulativeWindowIncrements,buildSubscriptionAccounts,subscriptionObservationConfig as cfg} from '../src/quota-observations.mjs';
import {buildExpenses,expensesCsv} from '../src/expenses.mjs';
import {projectUsage} from '../src/usage.mjs';
const sid=cfg.openai.source_session_id,near=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,`${a} != ${b}`),t0=cfg.experiment_t0;
const gauge=(used,at='2026-09-18T07:02:10.113Z',extra={})=>({session_id:sid,occurred_at:at,actual_provider_id:'openai',plan_type:'pro',limit_id:'codex',origin:'authorized_foreground_token_count',primary:{used_percent:used,window_minutes:10080,resets_at:1790296244},...extra});
const facts=rows=>({experiment_t0:t0,subscription_observation_config:cfg,foreground_quota_snapshots:rows});
const accounts=rows=>buildSubscriptionAccounts(facts(rows));
const normalized=rows=>normalizeQuotaObservations(rows).observations;
test('weekly PRIMARY vs SECONDARY selects duration10080, never5h pressure',()=>{
 for(const position of ['primary','secondary']){const q=gauge(52);q[position]={used_percent:52,window_minutes:10080,resets_at:1790296244};q[position==='primary'?'secondary':'primary']={used_percent:99,window_minutes:300,resets_at:1790000000};const a=accounts([q]);assert.equal(a.openai.current_window.used_percent,52);assert.equal(a.openai.current_window.position,position);near(a.openai.selected_reference.allocated_cost_cny,162.0504);}
});
test('Krill upstream and unknown provider gauges never become user OpenAI account quota',()=>{
 const a=accounts([gauge(99,undefined,{actual_provider_id:'krill'}),gauge(98,undefined,{actual_provider_id:'unknown'})]);assert.equal(a.openai,null);assert.equal(a.excluded_quota_reports,2);
});
test('unproven other session/account gauges remain separate and cannot replace current observation',()=>{
 const a=accounts([gauge(52),gauge(99,'2026-09-18T07:03:00Z',{session_id:'unrelated-known-metadata',origin:'registered_rollout_token_count'})]);assert.equal(a.openai.current_window.used_percent,52);assert.equal(a.openai.unattributed_observed_windows[0].latest_observation.used_percent,99);
});
test('same account root/subagent repeated gauges dedup by observation and never sum percentages',()=>{
 const first=gauge(51,'2026-09-18T06:45:48.964Z',{account_pool_id:'known-shared'}),other={...first,session_id:'child'},repeated={...first,occurred_at:'2026-09-18T06:46:00Z'},latest={...first,occurred_at:'2026-09-18T06:47:00Z',primary:{...first.primary,used_percent:52}};
 const rows=normalized([first,other,repeated,latest]);assert.equal(rows.length,3);assert.equal(rows[0].duplicate_reports,1);const w=summarizeQuotaWindows(rows,{t0:'2026-09-18T06:45:00Z'})[0];assert.equal(w.known_increase_percentage_points,1);assert.equal(w.distinct_gauge_values,2);
});
test('nearest T0 before/after67, not earlier65 or all78; exact history remains11pp',()=>{
 const old=(p,t)=>gauge(p,t,{primary:{used_percent:p,window_minutes:10080,resets_at:1789970241}});
 const rows=[old(65,'2026-09-17T18:20:00Z'),old(67,'2026-09-17T18:29:38.640Z'),old(67,'2026-09-17T18:30:02.242Z'),old(78,'2026-09-17T19:39:57.293Z'),gauge(0,'2026-09-18T00:31:05.028Z'),gauge(52)];
 const a=accounts(rows),w=a.openai.historical_windows.find(w=>w.resets_at===1789970241);assert.equal(w.baseline.used_percent,67);assert.equal(w.known_increase_percentage_points,11);assert.equal(a.openai.history.cross_boundary_cumulative_percentage_points,null);assert.equal(a.openai.current_window.known_increase_percentage_points,52);near(a.openai.selected_reference.weekly_share,.52);
});
test('same current window jitter reset IDs are preserved and nonadditive',()=>{
 const rows=[gauge(0,'2026-09-18T00:30:44.082Z',{primary:{used_percent:0,window_minutes:10080,resets_at:1790296222}}),gauge(16,'2026-09-18T02:13:21.283Z',{primary:{used_percent:16,window_minutes:10080,resets_at:1790296245}}),gauge(52)];
 const a=accounts(rows);assert.deepEqual(a.openai.current_window.exact_reset_epochs,[1790296222,1790296245,1790296244]);assert.equal(a.openai.current_window.known_increase_percentage_points,52);assert.equal(a.openai.current_window.baseline.resets_at,1790296222);assert.equal(a.openai.historical_windows.length,3);assert.equal(a.openai.history.confirmed_current_pool_history.known_increase_percentage_points,52);
});
test('genuine later reset selects its own current use and sums only distinct known pool increments',()=>{
 const nextReset=1790901045,rows=[gauge(0,'2026-09-18T00:31:05Z'),gauge(52),gauge(0,'2026-09-25T00:31:00Z',{primary:{used_percent:0,window_minutes:10080,resets_at:nextReset}}),gauge(10,'2026-09-25T01:00:00Z',{primary:{used_percent:10,window_minutes:10080,resets_at:nextReset}})];
 const a=accounts(rows);assert.equal(a.openai.current_window.used_percent,10);assert.equal(a.openai.current_window.known_increase_percentage_points,10);near(a.openai.selected_reference.weekly_share,.1);assert.equal(a.openai.history.confirmed_current_pool_history.known_increase_percentage_points,62);
});
test('cross-reset sum refuses overlapping reset epochs and unknown account boundary',()=>{
 const rows=normalized([gauge(0,'2026-09-18T00:31:05Z',{account_pool_id:'same'}),gauge(52,undefined,{account_pool_id:'same'}),gauge(10,'2026-09-18T07:03:00Z',{account_pool_id:'same',primary:{used_percent:10,window_minutes:10080,resets_at:1790296245}})]),windows=summarizeQuotaWindows(rows,{t0});assert.equal(cumulativeWindowIncrements(windows).known_increase_percentage_points,null);windows[1].account_pool_id='other';assert.equal(cumulativeWindowIncrements(windows).reason,'account_pool_boundary_unresolved');
});
test('missing T0 baseline subtracts first observation rather than all current account use; drops nonmonotonicity',()=>{
 const ws=summarizeQuotaWindows(normalized([gauge(30,'2026-09-18T01:00:00Z'),gauge(52)]),{t0});assert.equal(ws[0].known_increase_percentage_points,22);assert.equal(ws[0].unobserved_initial_consumption_percentage_points,30);const bad=summarizeQuotaWindows(normalized([gauge(60,'2026-09-18T01:00:00Z'),gauge(52)]),{t0});assert.equal(bad[0].known_increase_percentage_points,null);
});
test('Bailian just over70 is dated approximation with exact use unknown; regular/promo separate',()=>{
 const a=accounts([]),b=a.bailian;assert.equal(b.current_window.used_percent,null);assert.equal(b.current_window.reference_percent,70);assert.match(b.current_window.precision,/approximate_lower/);assert.equal(b.actual_monthly_payment_cny,null);assert.equal(b.current_window.weekly_quota_credits,40000);near(b.selected_reference.allocated_cost_cny,96.92307692307692);near(b.selected_reference.promotion_allocated_cost_cny,80.60769230769231);assert.match(b.project_attribution,/no T0 baseline/);assert.match(b.projection_policy,/No live quota extrapolation/);
});
test('dated cutoff never backfills future tier confirmation/Bailian observation',()=>{
 const a=buildSubscriptionAccounts(facts([gauge(51,'2026-09-18T06:45:48.964Z')]),{cutoff:'2026-09-18T06:46:00Z'});assert.equal(a.bailian,null);assert.equal(a.openai.actual_account_tier,null);assert.equal(a.openai.selected_reference.allocated_cost_usd,null);
});
test('below100 current gauge cannot become169% selected cost; legacy API scenario unselected; no raw token mutation',()=>{
 const a=accounts([gauge(51)]),input={type:'usage',event_id:'api-big',source_id:'fixture',model:'gpt-6-astra',occurred_at:'2026-09-18T07:00:00Z',payload:{role:'outer_codex',provider:'openai_codex_subscription',input_tokens:200000000,output_tokens:10000000,total_tokens:210000000,cached_tokens:0,cache_write_tokens:0}},before=JSON.stringify(input),u=projectUsage([input],[],facts([gauge(51)]));assert.equal(JSON.stringify(input),before);assert.equal(u.known_total_tokens,210000000);
 const snapshot={snapshot_id:'quota',usage:{...u,subscription_accounts:a},workers:[],run:{}},e=buildExpenses(snapshot);snapshot.expenses=e;const c=e.components.find(c=>c.id==='openai_subscription');near(c.amount_cny,200*12/52*.51*6.7521);assert.equal(c.details.selected_scenario,null);assert.equal(c.details.legacy_scenarios_selected,false);assert.equal(c.details.account_observation.current_window.used_percent,51);assert.equal(e.selected_lower_cny,null);assert.equal(e.selected_upper_cny,null);assert.ok(expensesCsv(snapshot).includes(a.version));assert.ok(expensesCsv(snapshot).includes(c.observation_as_of));
});
test('provider model rows cannot apportion a shared observed subscription pool by token/API value',()=>{
 const e={type:'usage',event_id:'q',source_id:'native-dsh',model:'qwen3.8-flash',occurred_at:'2026-09-18T07:00:00Z',payload:{role:'agent',provider:'bailian_token_plan',input_tokens:100,output_tokens:5,total_tokens:105}},u=projectUsage([e],[],facts([gauge(52)]));for(const r of u.by_model_provider)if(r.pricing.bailian_pro)assert.equal(r.pricing.bailian_pro.account_observation,null);assert.equal(u.subscription_accounts.bailian.selected_reference.weekly_share,.7);
});

test('another weekly model bucket or plan cannot overwrite codex Pro current account limit',()=>{
 const a=accounts([gauge(52),gauge(99,'2026-09-18T07:03:00Z',{limit_id:'codex_review'}),gauge(98,'2026-09-18T07:04:00Z',{plan_type:'unknown'})]);assert.equal(a.openai.current_window.used_percent,52);assert.equal(a.openai.current_window.limit_id,'codex');
});
test('registered root and descendant gauges group without inventing verified account identity',()=>{
 const root='root-known',child='child-known',f=facts([gauge(52)]);f.descendant_sessions=[{session_id:child,root_session_id:root}];f.quota_snapshots=[gauge(30,'2026-09-18T05:00:00Z',{session_id:root,origin:'registered_rollout_token_count'}),gauge(30,'2026-09-18T05:00:00Z',{session_id:child,origin:'registered_rollout_token_count'}),gauge(32,'2026-09-18T05:01:00Z',{session_id:child,origin:'registered_rollout_token_count'})];const a=buildSubscriptionAccounts(f),w=a.openai.unattributed_observed_windows;assert.equal(w.length,1);assert.equal(w[0].duplicate_reports,1);assert.equal(w[0].known_increase_percentage_points,2);assert.equal(w[0].account_pool_id,'unattributed:'+root);assert.equal(a.openai.current_window.used_percent,52);
});

test('declared alternate Bailian pool cannot inherit primary user70% anchor or token-based debit',()=>{
 const e={type:'usage',event_id:'different-pool',source_id:'native',model:'qwen3.8-flash',occurred_at:'2026-09-18T07:00:00Z',payload:{role:'native_generate',actual_provider:'bailian_token_plan',account_pool_alias:'different-authorized-pool',input_tokens:100,output_tokens:5,total_tokens:105}},u=projectUsage([e],[],facts([gauge(52)]));assert.deepEqual(u.subscription_accounts.bailian.declared_other_usage_pools,['different-authorized-pool']);assert.equal(u.by_provider[0].pricing.bailian_pro.account_observation,null);const e2=buildExpenses({usage:u,run:{},workers:[]});assert.equal(e2.components.find(c=>c.id==='bailian_unattributed_pools').amount_cny,null);near(e2.components.find(c=>c.id==='bailian_generation').amount_cny,96.92307692307692);assert.equal(e2.components.find(c=>c.id==='bailian_generation').account_scope,cfg.bailian.account_pool_id);
});

test('live TokenPlan product label does not invent account switch or additional quota pool',()=>{
 const e={type:'usage',event_id:'live-tokenplan-product-label',source_id:'native',model:'qwen3.8-flash',occurred_at:'2026-09-18T07:00:00Z',payload:{role:'native_generate',actual_provider:'bailian_token_plan',billing_account:'TokenPlan',input_tokens:100,output_tokens:5,total_tokens:105}},u=projectUsage([e],[],facts([gauge(52)]));assert.deepEqual(u.subscription_accounts.bailian.declared_other_usage_pools,[]);assert.equal(u.by_provider[0].pricing.bailian_pro.account_observation.account_pool_id,cfg.bailian.account_pool_id);const ex=buildExpenses({usage:u,run:{},workers:[]});assert.ok(!ex.components.some(c=>c.id==='bailian_unattributed_pools'));near(ex.components.find(c=>c.id==='bailian_generation').amount_cny,96.92307692307692);
});
test('billing labels need separate identity provenance; explicit pool declarations retain provenance',async()=>{
 const {usageIdentity}=await import('../src/usage-identity.mjs');
 const id=payload=>usageIdentity({event_id:'billing-evidence',payload});
 assert.equal(id({billing_account:'other-account-looking-label'}).account_pool_id,null);
 assert.equal(id({billing_account:'TokenPlan',billing_account_identity_verified:true,billing_account_provenance:'producer_identity_receipt'}).account_pool_id,null);
 assert.equal(id({account_pool_alias:'TokenPlan'}).account_pool_id,null);
 const declared=id({account_pool_alias:'separate-pool'});assert.equal(declared.account_pool_id,'separate-pool');assert.equal(declared.account_pool_provenance,'explicit_request_account_pool_alias');
 const proven=id({billing_account:'separate-pool',billing_account_identity_verified:true,billing_account_provenance:'producer_identity_receipt'});assert.equal(proven.account_pool_id,'separate-pool');assert.equal(proven.account_pool_provenance,'explicitly_verified_billing_account_identity');
});
