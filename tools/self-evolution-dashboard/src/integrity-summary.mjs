/** A past route/model cannot attest the current controller. Read-only presentation. */
export function currentIntegrityEpoch(integrity){
 const i=integrity||{},config=i.configuration||{},route=i.route_discovery||{};
 const model=config.model||i.periodic_monitor?.model||route.model;
 return (i.epochs||[]).find(e=>!e.end_time&&e.requested_model===model&&
   (config.route_fingerprint?e.route_fingerprint===config.route_fingerprint:e.epoch_id===route.epoch_id))||null;
}
export function integritySummary(integrity,now=Date.now()){
 const i=integrity||{},e=currentIntegrityEpoch(i),trace=e?.last_verification,aig=e?.last_aig,m=i.periodic_monitor||{};
 const at=trace?.timestamp||e?.last_verified_at;
 const stale=!!at&&now-Date.parse(at)>(m.interval_seconds||1800)*2000;
 const match=e?.modeltrace_match;
 const identity=match?.status==='VERIFIED'&&!stale?'匹配':match?.status==='SUSPECT'&&!stale?'待复核':!e?'尚无本模型记录':trace?.result?.reason==='MODEL_NOT_IN_BANK'?'缺少参考指纹':stale?'结果待更新':
  ({VERIFIED:'匹配',FAILED:'不匹配',SUSPECT:'待复核',UNKNOWN:'证据不足'})[e.identity_status]||'待检测';
 const serving=e?.display_policy||e?.aig_policy;
 const warnings=serving?.warnings?.length||0;
 const service=!aig?'尚未检测':stale?'结果待更新':aig.complete!==true?'检测未完成':serving?.coverage?.tested_checks_passed?'已测项通过':
  ({VERIFIED:warnings?'通过 · 计量提示':'通过',FAILED:'异常',SUSPECT:'待复核',UNKNOWN:'证据不足'})[serving?.serving_integrity_status||e.serving_integrity_status]||'待检测';
 const cost=i.probe_cost||{},a=i.aig?.cost||{},c=i.capability_cost||{};
 const tokens=[cost.integrity_input_tokens,cost.integrity_output_tokens,a.aig_input_tokens,a.aig_output_tokens,c.input_tokens,c.output_tokens].reduce((n,x)=>n+(Number.isFinite(x)?x:0),0);
 return {model:i.configuration?.model||m.model||i.route_discovery?.model||'读取中',identity,service,stale,
  matched:identity==='匹配',service_passed:service.startsWith('通过')||service==='已测项通过',
  match_probability:match?.probability??null,threshold:match?.threshold??i.matching_policy?.min_probability??null,accepted_models:match?.accepted_models||i.matching_policy?.accepted_models||[],
  confidence:e?.identity_status==='VERIFIED'&&Number.isFinite(trace?.result?.probability)?trace.result.probability:null,
  at:at||null,next_at:m.next_due_at||null,interval_minutes:(m.interval_seconds||1800)/60,tokens,
  schedule:({RUNNING:'检测中',QUEUED:'已排队',SCHEDULED:'自动检测',WAITING_ACTIVITY:'等待模型活动',PAUSED_DEPLOYMENT:'等待部署',STOPPED:'已停止',DISABLED:'未启用',ERROR:'调度异常',STALE:'调度待更新'})[m.status]||'读取中'};
}
