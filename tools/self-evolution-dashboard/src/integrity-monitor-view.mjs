import fs from 'node:fs';
import path from 'node:path';

const statuses = new Set(['DISABLED','IDLE','SCHEDULED','WAITING_ACTIVITY','QUEUED','RUNNING','WAITING_EXTERNAL','ERROR','STOPPED','PAUSED_DEPLOYMENT']);
const taskStates = new Set(['queued','running','waiting_external','completed','done','failed','unavailable','cancelled']);
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value) ? value : null;

/** Read the controller's public projection only; never schedule or open its database. */
export function readIntegrityMonitor(root, {now=Date.now(), staleAfterSeconds=120}={}) {
  let source;
  try { source=JSON.parse(fs.readFileSync(path.join(root,'reports/integrity-monitor.json'),'utf8')); }
  catch (error) { return {enabled:false,status:'UNAVAILABLE',error:error.code === 'ENOENT' ? 'INTEGRITY_MONITOR_NOT_PUBLISHED' : 'INTEGRITY_MONITOR_UNREADABLE'}; }
  if (!source || source.schema !== 'integrity-monitor.v1' || typeof source.enabled !== 'boolean') return {enabled:false,status:'UNAVAILABLE',error:'INTEGRITY_MONITOR_UNREADABLE'};
  const checkedAt=timestamp(source.checked_at);
  const age=checkedAt ? Math.max(0,(now-Date.parse(checkedAt))/1000) : null;
  const stale=source.enabled && (age === null || age > staleAfterSeconds);
  return {
    enabled:source.enabled,
    status:!source.enabled ? 'DISABLED' : stale ? 'STALE' : statuses.has(source.status) ? source.status : 'UNAVAILABLE',
    algorithm:'quick',
    interval_seconds:Number.isFinite(source.interval_seconds) && source.interval_seconds > 0 ? source.interval_seconds : null,
    profile:identifier(source.profile),model:identifier(source.model),require_activity:source.require_activity!==false,
    last_task_id:identifier(source.last_task_id),
    last_task_state:taskStates.has(source.last_task_state) ? source.last_task_state : null,
    last_check_at:timestamp(source.last_check_at),
    next_due_at:timestamp(source.next_due_at),
    last_activity_at:timestamp(source.last_activity_at),
    checked_at:checkedAt,
    age_seconds:age === null ? null : Math.floor(age),
    error:typeof source.error?.code === 'string' && /^[A-Z_]{1,100}$/.test(source.error.code) ? source.error.code : null,
  };
}
