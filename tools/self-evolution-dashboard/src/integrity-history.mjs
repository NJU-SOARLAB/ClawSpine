import {modeltraceMatch} from './modeltrace-policy.mjs';
import {evaluateAIGPolicy} from './integrity-policy.mjs';
/** Only saved verification and probe receipts; never fill gaps with synthetic samples. */
export function integrityHistory(verifications,probes,epochs,policy={}){
 const known=new Map(epochs.map(e=>[e.epoch_id,e])),previous=new Map();
 const records=verifications.filter(v=>known.has(v.epoch_id)).sort((a,b)=>a.id-b.id).map(v=>{
  const e=known.get(v.epoch_id),value=typeof v.body==='string'?JSON.parse(v.body):v.body;
  const prior=previous.get(v.epoch_id),start=prior||e.start_time;previous.set(v.epoch_id,v.at);
  const usage=probes.filter(p=>p.epoch_id===v.epoch_id&&(prior?Date.parse(p.at)>Date.parse(start):Date.parse(p.at)>=Date.parse(start))&&Date.parse(p.at)<=Date.parse(v.at)).map(p=>typeof p.body==='string'?JSON.parse(p.body):p.body);
  const counts=usage.flatMap(p=>p.kind==='aig'?[p.cost?.aig_input_tokens,p.cost?.aig_output_tokens]:[p.input_tokens,p.output_tokens]).filter(Number.isFinite);
  const aig=value.aig,decision=aig?evaluateAIGPolicy(aig,policy):null;
  const match=modeltraceMatch(value.result,e.requested_model,policy.modeltrace);
  return {match,match_scores:(value.result?.results||[]).map(r=>({model:r.model,probability:r.probability})),id:v.id,at:v.at,model:e.requested_model,provider:e.provider,mode:value.mode,verdict:value.verdict,
   prediction:value.result?.prediction||null,confidence:value.result?.probability??null,samples:value.result?.used_outputs??0,
   identity:match?(match.status==='VERIFIED'?'匹配':match.status==='SUSPECT'?'待复核':'证据不足'):({'FAST_PASS':'匹配','MODELTRACE_PASS':'匹配','FAST_SUSPECT':'待复核','MODELTRACE_FAIL':'不匹配','MODELTRACE_INCONCLUSIVE':'证据不足'})[value.verdict]||'未完成',
   service:!aig?'本次未测':!aig.complete?'未完成':decision?.coverage?.tested_checks_passed?'已测项通过':decision?.serving_integrity_status==='VERIFIED'?(decision.warnings?.length?'通过 · 计量提示':'通过'):decision?.serving_integrity_status==='FAILED'?'异常':'待复核',
   tokens:counts.length?counts.reduce((a,b)=>a+b,0):null};
 });
 return {total:records.length,review_count:records.filter(r=>['待复核','不匹配','证据不足'].includes(r.identity)||['异常','待复核','未完成'].includes(r.service)).length,records:records.slice(-12).reverse()};
}
