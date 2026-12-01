import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ExpenseTrendStore} from '../src/expense-trends-store.mjs';

function snap(i=0){return {snapshot_id:'s-'+i,generated_at:new Date(Date.UTC(2026,8,18,0,i)).toISOString(),run:{t0:'2026-09-18T00:00:00Z'},usage:{by_model_provider:[]},workers:[],expenses:{version:'exclusive-resource-cost-2026-09-18.v2',catalog_sha256:'fixture',selected_subtotal_cny:i+2,components:[{id:'krill',provider:'krill',amount_cny:i+2,known_units:1,unknown_units:0,basis:'selected fixture',details:{cny_per_quota_usd:190/840}}],gpu:{rows:[]}}};}
test('compact state persists bounded anchors rather than full snapshots or clock samples',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'expense-store-'));
 try{
  const file=path.join(dir,'anchors.json'),store=new ExpenseTrendStore(file,{maxAnchors:5});
  const first=snap();first.private_blob='PRIVATE-SNAPSHOT-NOT-RETAINED';
  assert.equal(store.update(first).written,true);
  const clock={...first,snapshot_id:'same-values',generated_at:'2026-09-18T00:00:30Z'};
  assert.equal(store.update(clock).written,false);assert.equal(store.history.length,1);
  for(let i=1;i<30;i++)store.update(snap(i));
  assert.ok(store.history.length<=5);assert.equal(store.history[0].snapshot_id,'s-0');assert.equal(store.history.at(-1).snapshot_id,'s-29');
  assert.ok(!fs.readFileSync(file,'utf8').includes('PRIVATE-SNAPSHOT-NOT-RETAINED'));
  assert.ok(fs.statSync(file).size<16000);
  assert.equal(new ExpenseTrendStore(file).history.length,store.history.length);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('bounded cached queries are invalidated on each collector snapshot update',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'expense-store-'));
 try{
  const store=new ExpenseTrendStore(path.join(dir,'anchors.json'),{maxQueries:2});store.update(snap());
  const first=store.query({window:'all',bucketMinutes:15});assert.equal(store.query({window:'all',bucketMinutes:15}),first);
  store.query({window:'1h',bucketMinutes:15});store.query({window:'6h',bucketMinutes:15});assert.equal(store.cache.size,2);
  store.update(snap(1));assert.equal(store.cache.size,0);
  assert.equal(store.query({window:'all',bucketMinutes:5}).pin.snapshot_id,'s-1');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
