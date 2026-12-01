/** Partition one immutable cumulative counter. Never charge its history to its latest provider. */
import {parseInstant} from './time.mjs';
const fields=['input_tokens','output_tokens','total_tokens','cached_tokens','reasoning_tokens','cache_write_tokens'];
const known=v=>Number.isSafeInteger(v)&&v>=0;
const at=v=>parseInstant(v.occurred_at||'');
function numeric(value={}){const out={};for(const k of fields){const v=value[k]??value[k==='cached_tokens'?'cached_input_tokens':k==='reasoning_tokens'?'reasoning_output_tokens':k==='cache_write_tokens'?'cache_write_input_tokens':k];if(known(v))out[k]=v;}return out;}
const same=(a,b)=>known(a.total_tokens)&&a.total_tokens===b.total_tokens&&fields.every(k=>!known(a[k])||!known(b[k])||a[k]===b[k]);
const identity=s=>[s?.model||'unknown',s?.actual_provider_id||'unknown',s?.service_tier||'unknown'].join('|');
const emptySetting={model:'unknown',actual_provider_id:'unknown',service_tier:'unknown'};
export function partitionSessionUsage(group,facts={},options={}){
  const cutoff=options.cutoff?parseInstant(options.cutoff):Infinity;
  if(Number.isNaN(cutoff))throw Error('Usage cutoff must include an explicit timezone');
  const sid=group.session_id,timeline=(facts.settings||[]).filter(s=>s.session_id===sid&&Number.isFinite(at(s))&&at(s)<=cutoff).sort((a,b)=>at(a)-at(b));
  const source=new Map((facts.checkpoints||[]).filter(c=>c.session_id===sid).map(c=>[c.checkpoint_id,c]));
  const observations=(group.observations||[]).filter(o=>Number.isFinite(at(o))&&at(o)<=cutoff).map(o=>({...o,source:source.get(o.checkpoint_id)})).sort((a,b)=>at(a)-at(b)||(a.source?-1:0)-(b.source?-1:0)||String(a.checkpoint_id).localeCompare(String(b.checkpoint_id)));
  const allocations=[],diagnostics=[],maximum={},seen=new Set();let priorAt=-Infinity;
  const settingAt=time=>timeline.filter(s=>at(s)<=time).at(-1)||emptySetting;
  for(const o of observations){
    const u=numeric(o.usage||o),key=JSON.stringify(u);if(seen.has(key))continue;seen.add(key);
    if(known(u.total_tokens)&&known(maximum.total_tokens)&&u.total_tokens<maximum.total_tokens)continue;
    const delta={};for(const [k,v] of Object.entries(u)){if(!known(maximum[k]))delta[k]=v;else if(v>=maximum[k])delta[k]=v-maximum[k];}
    const before={...maximum};for(const [k,v] of Object.entries(u))maximum[k]=Math.max(maximum[k]??0,v);
    if(!Object.values(delta).some(v=>v>0)){priorAt=at(o);continue;}
    const c=o.source||o,request=c.request,requestUsage=numeric(request?.usage||{}),last=numeric(c.last_token_usage||{});
    let requestExact=Boolean(request&&same(requestUsage,delta)),lastExact=same(last,delta),setting=settingAt(at(o)),basis='stable_settings_interval';
    if(requestExact){
      // Binding the response's turn prevents a settings change after request start from relabeling it.
      const turn=timeline.filter(s=>s.origin==='turn_context'&&s.turn_id===request.turn_id&&at(s)<=parseInstant(request.occurred_at)).at(-1);
      setting=turn||request.settings_at_request||setting;basis='request_usage_matches_cumulative_delta';
    }else{
      const changes=timeline.filter(s=>at(s)>priorAt&&at(s)<=at(o));
      const states=priorAt===-Infinity?changes.filter(s=>s.model&&s.actual_provider_id):[settingAt(priorAt),...changes];
      if(new Set(states.map(identity)).size>1){
        const models=new Set(states.map(s=>s.model||'unknown')),providers=new Set(states.map(s=>s.actual_provider_id||'unknown'));
        setting={model:models.size===1?[...models][0]:'unknown',actual_provider_id:providers.size===1?[...providers][0]:'unknown',service_tier:'unknown'};
        basis='unallocated_switch_interval';diagnostics.push({kind:'ambiguous_provider_or_model_interval',session_id:sid,checkpoint_id:o.checkpoint_id,interval_start:Number.isFinite(priorAt)?new Date(priorAt).toISOString():null,interval_end:o.occurred_at,policy:'No request-bound delta proves which side of a settings switch owns this increment.'});
        // Last usage may prove one request but does not prove its start-side provider across a switch.
        lastExact=false;
      }
    }
    const nativeProvider=setting.actual_provider_id||'unknown';
    const plan=c.quota_plan_type||(facts.quota_snapshots||[]).filter(q=>q.session_id===sid&&q.actual_provider_id===nativeProvider&&at(q)<=at(o)).at(-1)?.plan_type;
    const subscription=nativeProvider==='openai'&&['pro','plus','team','business','enterprise','edu','free'].includes(plan);
    const provider=nativeProvider==='krill'?'krill':subscription?'openai_codex_subscription':nativeProvider;
    const model=setting.model&&setting.model!=='unknown'?setting.model:timeline.length?'unknown':group.model||'unknown';
    const row={...delta,model,actual_model:model,agent_model:group.model||model,provider,model_provider:nativeProvider,actual_provider_id:nativeProvider,billing_account:'unknown',account_identity:'unknown',account_type:subscription?'chatgpt_'+plan:'unknown',provider_mode:provider,account_scope:provider,service:'codex',service_tier:setting.service_tier||'unknown',role:'outer_codex',phase:group.phase||'unknown',session_id:sid,counter_epoch:group.counter_epoch||'default',occurred_at:o.occurred_at,interval_start:Number.isFinite(priorAt)?new Date(priorAt).toISOString():null,checkpoint_id:o.checkpoint_id,request_id:requestExact?request.request_id:null,request_count_known:requestExact||lastExact,actual_calls_known:requestExact||lastExact?1:null,request_input_tokens:requestExact||lastExact?delta.input_tokens??null:null,accounting_basis:'session_incremental_delta',attribution:basis,provenance:{source:requestExact?'registered_rollout_token_usage_record':o.origin||'registered_cumulative_checkpoint',checkpoint_id:o.checkpoint_id,setting_id:setting.setting_id||null,account_identity:'not_observed'}};
    // Late discovery of a previously missing subset cannot be assigned to the latest interval/provider.
    if(allocations.length)for(const k of fields.filter(f=>f!=='total_tokens'))if(known(u[k])&&!known(before[k])){
      delete row[k];allocations.push({[k]:u[k],total_tokens:0,model:'unknown',actual_model:'unknown',agent_model:group.model||'unknown',provider:'unknown',model_provider:'unknown',billing_account:'unknown',account_scope:'unknown',service:'codex',role:'outer_codex',session_id:sid,counter_epoch:group.counter_epoch||'default',occurred_at:o.occurred_at,checkpoint_id:o.checkpoint_id,request_count_known:false,actual_calls_known:null,request_input_tokens:null,accounting_basis:'unallocated_subset_recovery',attribution:'historical_subset_coverage_unknown'});
    }
    for(const [subset,parent] of [['cached_tokens','input_tokens'],['reasoning_tokens','output_tokens'],['cache_write_tokens','input_tokens']])if(known(row[subset])&&known(row[parent])&&row[subset]>row[parent]){diagnostics.push({kind:'invalid_delta_subset',session_id:sid,checkpoint_id:o.checkpoint_id,field:subset});delete row[subset];}
    allocations.push(row);priorAt=at(o);
  }
  return {allocations,diagnostics};
}
