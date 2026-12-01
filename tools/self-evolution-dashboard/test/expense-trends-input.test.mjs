import test from 'node:test';
import assert from 'node:assert/strict';
import {bindExpenseChartRows} from '../src/expense-trends-input.mjs';
const row={session_id:'s',checkpoint_id:'c',request_id:'r',role:'outer_codex',attribution:'request_usage_matches_cumulative_delta',accounting_basis:'session_incremental_delta',occurred_at:'2026-09-18T00:15:03Z',input_tokens:10,output_tokens:2,total_tokens:12};
test('exact canonical request uses response time across bucket boundary, not late checkpoint timestamp',()=>{
 const facts={checkpoints:[{session_id:'s',checkpoint_id:'c',request:{request_id:'r',occurred_at:'2026-09-18T00:14:58Z',raw_request:'must not be copied'}}]};
 const original=structuredClone(row),actual=bindExpenseChartRows([row],facts)[0];
 assert.equal(actual.occurred_at,'2026-09-18T00:14:58Z');assert.equal(actual.checkpoint_observed_at,row.occurred_at);
 assert.equal(actual.total_tokens,12);assert.deepEqual(row,original);assert.ok(!JSON.stringify(actual).includes('must not be copied'));
});
test('checkpoint from another session or wrong request cannot relabel a time',()=>{
 const facts={checkpoints:[{session_id:'another',checkpoint_id:'c',request:{request_id:'r',occurred_at:'2026-09-18T00:00:00Z'}}]};
 assert.equal(bindExpenseChartRows([row],facts)[0].occurred_at,row.occurred_at);
 assert.equal(bindExpenseChartRows([row],facts)[0].chart_time_status,'unlocated');
});
test('untimed cumulative first values and subset recovery stay distinct from timed activity',()=>{
 const rows=bindExpenseChartRows([{...row,attribution:'stable_settings_interval'},{...row,attribution:'stable_settings_interval',interval_start:'2026-09-18T00:10:00Z'},{...row,accounting_basis:'unallocated_subset_recovery'}]);
 assert.deepEqual(rows.map(x=>x.chart_time_status),['unlocated','interval_observation','unlocated']);
 assert.equal(rows[2].timestamp_kind,'historical_subset_recovery');
});
test('ordinary request timestamps and ingestion-only marks are retained',()=>{
 const native={role:'native_navigation',occurred_at:'2026-09-18T00:00:00Z',timestamp_kind:'ingestion',total_tokens:10};
 assert.equal(bindExpenseChartRows([native])[0],native);
});
