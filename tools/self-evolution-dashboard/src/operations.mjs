// Public, bounded projection only; missing evidence cannot turn an incident green.
const text=v=>typeof v==='string'?v.slice(0,4000):'';
export function actionable(i){return i?.active===true&&i.requires_external_action===true&&i.status==='NEEDS_EXTERNAL'&&!!i.requested_owner&&!!i.requested_action&&i.evidence?.length>0;}
export function operationsView(o,now=Date.now()){
 const stale=o?.terminal===true?false:!o?.updated_at||!Number.isFinite(Date.parse(o.updated_at))||now-Date.parse(o.updated_at)>(o.stale_after_seconds||180)*1000||o.availability!=='available';
 return {...o,stale,actionable:(o?.incidents||[]).filter(actionable),automatic:(o?.incidents||[]).filter(i=>i.active&&!actionable(i))};
}
function incident(i){
 if(!i||typeof i!=='object'||!text(i.id)||!['INVESTIGATING','RECOVERING','NEEDS_EXTERNAL','RESOLVED','CLOSED','UNKNOWN'].includes(i.status))throw Error('invalid incident');
 const out={};for(const k of ['id','cause_id','attempt','recovery_verified_at','component','owner','scope','status','severity','title','impact','requested_owner','requested_action','first_seen_at','last_seen_at','last_progress_at','next_action','next_check_at','resolution'])out[k]=text(i[k]);
 out.active=i.active===true;out.requires_external_action=i.requires_external_action===true;
 out.attempted_actions=(Array.isArray(i.attempted_actions)?i.attempted_actions:[]).slice(-12).map(v=>typeof v==='string'?text(v):text([v?.action||v?.description,v?.outcome||v?.result,v?.at].filter(Boolean).join(' · ')));
 out.evidence=(Array.isArray(i.evidence)?i.evidence:[]).slice(0,20).filter(v=>v&&typeof v.path==='string').map(v=>({path:text(v.path),observed_at:text(v.observed_at)}));return out;
}
export function normalizeOperations(raw,previous=null,error=null){
 try{
  if(error)throw Error(error);
  if(raw?.schema!=='navigation.operations.v1'||!Number.isFinite(Date.parse(raw.updated_at))||!Array.isArray(raw.incidents)||!Array.isArray(raw.history)||!raw.summary||typeof raw.summary!=='object')throw Error('schema or fields invalid');
  const map=new Map();for(const i of raw.incidents.slice(0,200).map(incident)){const key=i.cause_id||i.id,old=map.get(key);if(!old||Date.parse(i.last_seen_at)>Date.parse(old.last_seen_at)||actionable(i)&&!actionable(old))map.set(key,i);}
  // Closure applies only to the same dependency/scope/attempt at a newer evidence watermark.
  const watermark=i=>Math.max(...[i.recovery_verified_at,i.last_seen_at,i.last_progress_at,i.first_seen_at,...(i.evidence||[]).map(e=>e.observed_at)].map(x=>Date.parse(x)||0));
  const matches=(a,b)=>(a.id===b.id||(a.cause_id&&a.cause_id===b.cause_id))&&a.component===b.component&&a.scope===b.scope&&(!a.attempt&&!b.attempt||a.attempt===b.attempt);
  const historyMap=new Map();
  for(const i of [...(previous?.history||[]),...raw.history.slice(-100).map(incident)]){const key=[i.id,i.component,i.scope,i.attempt].join('|'),old=historyMap.get(key);if(!old||watermark(i)>=watermark(old))historyMap.set(key,i);}
  const history=[...historyMap.values()].slice(-100);
  const closures=[...history,...(previous?.history||[]),...[...map.values()].filter(i=>!i.active) ].filter(i=>['RESOLVED','CLOSED'].includes(i.status));
  const isClosed=i=>closures.some(c=>matches(c,i)&&watermark(c)>=watermark(i));
  for(const [key,i] of map)if(i.active&&isClosed(i))map.delete(key);
  for(const old of previous?.incidents||[]){
   if(!old.active||isClosed(old))continue;
   const key=old.cause_id||old.id,current=map.get(key);
   if(!current||matches(current,old)&&watermark(current)<watermark(old))map.set(key,{...old,retained_unverified:true});
  }
  const summary={};for(const k of ['state','headline','next_action','next_check_at','primary_cli_state'])summary[k]=text(raw.summary[k]);summary.active_job_count=Number.isFinite(raw.summary.active_job_count)?raw.summary.active_job_count:null;
  return {schema:raw.schema,updated_at:raw.updated_at,stale_after_seconds:Math.max(30,Math.min(3600,Number(raw.stale_after_seconds)||180)),availability:'available',source:'reports/operations-status.json',summary,incidents:[...map.values()],history};
 }catch(e){return {...(previous||{}),schema:'navigation.operations.v1',availability:'unavailable',source:'reports/operations-status.json',error:text(e.message),incidents:previous?.incidents||[],history:previous?.history||[],summary:previous?.summary||{}};}
}
export function incidentCopy(i){return `${i.title}\n影响：${i.impact}\n开始：${i.first_seen_at}\n已尝试：${i.attempted_actions.join('；')||'未记录'}\n请 ${i.requested_owner}：${i.requested_action}\n最新观测：${i.last_seen_at}\n下次核验：${i.next_check_at||'待安排'}\n依据：${i.evidence.map(e=>e.path+' @ '+e.observed_at).join('\n')}`;}
