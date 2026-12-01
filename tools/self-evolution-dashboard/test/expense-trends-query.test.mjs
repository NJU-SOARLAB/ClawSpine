import test from 'node:test';
import assert from 'node:assert/strict';
import {parseExpenseTrendQuery} from '../src/expense-trends-query.mjs';
const snapshot={snapshot_id:'pinned',usage:{by_model_provider:[{model:'gpt-6-astra',provider:'krill'},{model:'qwen3.8-flash',provider:'bailian_token_plan'}]}};
test('bounded time and model/provider filters preserve the selected snapshot',()=>{
 assert.deepEqual(parseExpenseTrendQuery('?snapshot_id=pinned&window=all&bucket_minutes=5&model=gpt-6-astra&provider=krill',snapshot),{bucketMinutes:5,window:'all',model:'gpt-6-astra',provider:'krill'});
 assert.equal(parseExpenseTrendQuery('bucket_minutes=adaptive&window=24h',snapshot).bucketMinutes,'adaptive');
 assert.equal(parseExpenseTrendQuery('',snapshot).bucketMinutes,15);
});
test('stale snapshot cannot be presented as a current matching header',()=>{
 assert.throws(()=>parseExpenseTrendQuery('snapshot_id=old',snapshot),error=>error.status===409);
});
test('unbounded queries, arbitrary files and duplicate filters rejected',()=>{
 for(const query of ['bucket_minutes=0','bucket_minutes=1','window=100000h','provider=secret','model=private','file=/etc/passwd','window=1h&window=all','provider=%00']){
  assert.throws(()=>parseExpenseTrendQuery(query,snapshot),error=>error.status===400,query);
 }
});
