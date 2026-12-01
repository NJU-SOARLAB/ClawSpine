import test from 'node:test';
import assert from 'node:assert/strict';
import {project} from '../src/projection.mjs';
import {projectUsage} from '../src/usage.mjs';
import {bindExpenseChartRows} from '../src/expense-trends-input.mjs';
import {buildExpenseTrends} from '../src/expense-trends.mjs';
const event={run_id:'test',type:'usage',event_id:'safe-chart-event',source_id:'local-baseline',source_seq:1,occurred_at:'2026-09-18T01:10:00Z',model:'qwen3.8-flash',payload:{role:'native_navigation',request_id:'canonical-request',input_tokens:100,cached_tokens:20,output_tokens:10,total_tokens:110,prompt:'SECRET-PROMPT',private_holdout_answer:'SECRET-SCORING'}};
test('canonical callback reuses dedup and pricing, stays outside snapshot and preserves holdout masking',()=>{
 const run={run_id:'test',models:['qwen3.8-flash'],t0:'2026-09-18T00:00:00Z',deadline:'2026-09-21T00:00:00Z',holdout_revealed:false};let rows;
 const snapshot=project(run,[event,{...event,event_id:'duplicate-source'}],[],{},{},null,{},null,null,{onAccountingRows:value=>{rows=value;}});
 assert.equal(rows.length,1);assert.equal(rows[0].price_reference.currency,'CNY');
 assert.equal(snapshot.usage.known_total_tokens,110);assert.equal(snapshot.health.holdout_masked,true);
 assert.ok(!('accounting_rows' in snapshot.usage));assert.ok(!JSON.stringify(snapshot).includes('SECRET-'));
 const chart=buildExpenseTrends(snapshot,{accountingRows:bindExpenseChartRows(rows),window:'all'});
 assert.equal(chart.tokens.coverage.total_tokens,110);assert.equal(chart.composition.subtotal_cny,snapshot.expenses.selected_subtotal_cny);
 assert.ok(!JSON.stringify(chart).includes('SECRET-'));assert.ok(!JSON.stringify(chart).includes('canonical-request'));
});
test('adding chart callback does not change authoritative usage projection',()=>{
 const plain=projectUsage([event]);let captured;
 const withCallback=projectUsage([event],[],{},{onAccountingRows:rows=>{captured=rows;}});
 assert.deepEqual(withCallback,plain);assert.equal(captured.length,1);
});
