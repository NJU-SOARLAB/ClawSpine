import {parseInstant} from './time.mjs';
export function collectorHealth(collector,lastError=null,now=Date.now()) {
  const last=parseInstant(collector.lastOk||''),age=Number.isFinite(last)?Math.max(0,now-last):null;
  const stale=age===null||age>90000;
  const ingest=collector.snapshot?.health?.collector_status;
  return {status:lastError||stale||ingest==='degraded'?'degraded':'healthy',
    collector_last_ok:collector.lastOk||null,collector_age_seconds:age===null?null:Math.floor(age/1000),
    stale,error:lastError||null,snapshot_id:collector.snapshot?.snapshot_id||null,
    facts_updated_at:collector.snapshot?.generated_at||null,
    ingest_status:ingest||'unavailable'};
}
