import test from 'node:test';
import assert from 'node:assert/strict';
import {collectorHealth} from '../src/health.mjs';
test('health distinguishes unchanged facts, stale collector, ingest failure and exceptions',()=>{
  const now=Date.parse('2026-09-18T03:00:00Z'),collector={lastOk:'2026-09-18T03:00:00Z',snapshot:{snapshot_id:'same',generated_at:'2026-09-17T18:30:00Z',health:{collector_status:'healthy'}}};
  assert.equal(collectorHealth(collector,null,now).status,'healthy');
  assert.equal(collectorHealth(collector,null,now+91000).stale,true);
  assert.equal(collectorHealth(collector,'parse error',now).status,'degraded');
  collector.snapshot.health.collector_status='degraded';
  assert.equal(collectorHealth(collector,null,now).status,'degraded');
});
