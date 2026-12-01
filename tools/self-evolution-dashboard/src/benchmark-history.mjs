import {METRICS} from './evolution-chart.mjs';
const time=x=>Date.parse(x),finite=Number.isFinite;
const measured=p=>p.eligible===true&&p.planned>0&&p.valid===p.planned&&p.terminal===p.planned&&p.invalid===0;
export function buildBenchmarkHistory(snapshot,{metric='sr',split=snapshot.evolution?.default_split||'selection',asOf=snapshot.generated_at}={}) {
 const spec=METRICS[metric];if(!spec)throw Error('Unknown benchmark metric');
 const end=time(asOf),start=time(snapshot.run.t0),e=snapshot.evolution||{},points=e.points||[];
 const cards=[],models=snapshot.run.models||[],seen=new Set();
 for(const group of e.groups||[]) {
  if(group.split!==split||!['selection_comparison','dev_comparison'].includes(group.kind)||split==='holdout'&&!snapshot.progress?.holdout?.revealed)continue;
  const all=points.filter(p=>p.group_id===group.id),series=[];seen.add(group.suite);
  for(const model of [...new Set([...models,...all.map(p=>p.model)])]) {
   const candidates=all.filter(p=>p.model===model&&measured(p)&&finite(p.metrics?.[metric])&&finite(time(p.at))&&time(p.at)>=start&&time(p.at)<=end).sort((a,b)=>time(a.at)-time(b.at)||Number(b.control)-Number(a.control)||a.id.localeCompare(b.id));
   const baseline=candidates.find(p=>p.control===true);
   const observations=baseline?candidates.filter(p=>p.planned===baseline.planned&&time(p.at)>=time(baseline.at)):[];
   let best=baseline||null;const steps=[];
   for(const p of observations){if(!best||(spec.lower?p.metrics[metric]<best.metrics[metric]:p.metrics[metric]>best.metrics[metric]))best=p;steps.push({at:p.at,value:best.metrics[metric],best,point:p});}
   const delta=best&&baseline?best.metrics[metric]-baseline.metrics[metric]:null;
   series.push({model,baseline,best,delta,comparable:observations.some(p=>p.control!==true),improved:delta!==null&&(spec.lower?delta<0:delta>0),steps,observations,last_result_at:observations.at(-1)?.at||null,last_improvement_at:best&&baseline&&best.id!==baseline.id?best.at:null,excluded:all.filter(p=>p.model===model).length-observations.length});
  }
  cards.push({id:group.id,suite:group.suite,scope:group.binding?.scope,split,condition:group.condition,source:group.sources,series});
 }
 // Retain unmeasured benchmark coverage without fabricating a dated baseline.
 for(const suite of [...new Set((snapshot.baseline_family?.rows||[]).map(r=>r.suite))])if(!seen.has(suite))cards.push({id:`missing:${suite}`,suite,split,condition:null,series:[],unavailable:true,baseline_available:(snapshot.baseline_family?.rows||[]).some(r=>r.suite===suite&&r.split===split&&r.valid>0)});
 const suiteOrder=[...new Set((snapshot.baseline_family?.rows||[]).map(r=>r.suite))];
 cards.sort((a,b)=>Number(!a.series.some(s=>s.best))-Number(!b.series.some(s=>s.best))||(suiteOrder.indexOf(a.suite)<0?Infinity:suiteOrder.indexOf(a.suite))-(suiteOrder.indexOf(b.suite)<0?Infinity:suiteOrder.indexOf(b.suite))||a.suite.localeCompare(b.suite,'en'));
 const scored=cards.flatMap(c=>c.series).filter(s=>s.best),allTimes=scored.map(s=>s.last_result_at).filter(Boolean).sort((a,b)=>time(a)-time(b));
 const configured=e.configured_comparisons;
 let coverage=null;
 if(Array.isArray(configured)){
  const combinations=new Map();
  for(const entry of configured){
   const key=JSON.stringify([entry.model,entry.suite]);
   const matching=cards.filter(c=>c.suite===entry.suite&&(!c.scope||c.scope===entry.scope));
   const rows=matching.flatMap(c=>c.series).filter(s=>s.model===entry.model);
   const previous=combinations.get(key)||{model:entry.model,suite:entry.suite,comparable:false,improved:false,unavailable:false};
   previous.comparable ||= rows.some(s=>s.comparable);
   previous.improved ||= rows.some(s=>s.comparable&&s.improved);
   previous.unavailable ||= entry.status==='unavailable';
   combinations.set(key,previous);
   if(entry.status==='unavailable'&&!rows.some(s=>s.comparable))for(const card of matching){card.unavailable=true;card.unavailable_reason=entry.reason;}
  }
  const values=[...combinations.values()];
  coverage={configured:values.length,comparable:values.filter(v=>v.comparable).length,
   improved:values.filter(v=>v.improved).length,unchanged:values.filter(v=>v.comparable&&!v.improved).length,
   unavailable:values.filter(v=>!v.comparable&&v.unavailable).length,
   pending:values.filter(v=>!v.comparable&&!v.unavailable).length};
 }
 const partial_dev=(snapshot.suite_metrics||[]).filter(row=>row.split==='dev'&&row.valid>0&&row.valid<row.planned).map(row=>({candidate_id:row.candidate_id,suite:row.suite,scope:row.scope,model:row.model,valid:row.valid,planned:row.planned,successes:row.successes,sr:row.success_rate??row.sr,invalid:row.invalid??0}));
 return {metric,split,partial_dev,start:snapshot.run.t0,as_of:asOf,cards,summary:{measured:scored.length,improved:scored.filter(s=>s.improved).length,unchanged:scored.filter(s=>!s.improved).length,unavailable:cards.filter(c=>!c.series.some(s=>s.best)).length,last_result_at:allTimes.at(-1)||null,...coverage},observed_best_only:true};
}
