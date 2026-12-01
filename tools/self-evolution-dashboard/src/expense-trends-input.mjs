/** Bind chart time to existing canonical accounting, without changing any amount or counter. */
import {parseInstant} from './time.mjs';
const validTime=value=>Number.isFinite(parseInstant(value||''));
export function bindExpenseChartRows(rows=[],facts={}){
  const checkpoints=new Map((facts.checkpoints||[]).map(c=>[JSON.stringify([c.session_id,c.checkpoint_id]),c]));
  return rows.map(row=>{
    if(row.role!=='outer_codex')return row;
    const request=checkpoints.get(JSON.stringify([row.session_id,row.checkpoint_id]))?.request;
    if(row.attribution==='request_usage_matches_cumulative_delta'&&row.request_id&&request?.request_id===row.request_id&&validTime(request.occurred_at)){
      return {...row,occurred_at:request.occurred_at,checkpoint_observed_at:row.occurred_at,timestamp_kind:'request_response',chart_time_status:'observed'};
    }
    if(row.service==='foreground_codex'||row.attribution==='verified_foreground_request')return row;
    if(row.accounting_basis==='unallocated_subset_recovery')return {...row,timestamp_kind:'historical_subset_recovery',chart_time_status:'unlocated'};
    if(row.accounting_basis==='session_incremental_delta')return {...row,timestamp_kind:'cumulative_interval',chart_time_status:validTime(row.interval_start)?'interval_observation':'unlocated'};
    return row;
  });
}
