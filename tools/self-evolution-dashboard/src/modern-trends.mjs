// Project the same verified, public lineage receipts into the metrics view.
// Each cohort is a separate scope; no cross-condition frontier or implicit promotion.
export function modernTrends(lineage) {
 const groups=[],points=[];
 for(const cohort of lineage.cohorts||[]) {
  const scopes=new Map();
  for(const trial of cohort.trials||[]) {
   if(trial.split==='holdout')continue;
   const key=JSON.stringify([trial.suite||'未知套件',trial.split||'unknown']);
   if(!scopes.has(key))scopes.set(key,[]);scopes.get(key).push(trial);
  }
  for(const [key,trials] of scopes) {
   const [suite,split]=JSON.parse(key),id=`modern:${cohort.id}:${key}`;
   const group={id,label:`${suite} · ${cohort.id}`,suite,split,condition:cohort.id,kind:'modern_development',cohort_id:cohort.id,candidate_id:cohort.candidate_id,at:cohort.at,authored_at:cohort.authored_at,sources:cohort.sources,binding:{cohort_id:cohort.id},control_id:null};groups.push(group);
   const arms=new Map();for(const t of trials){const k=JSON.stringify([t.version_id,t.model]);if(!arms.has(k))arms.set(k,[]);arms.get(k).push(t);}
   for(const [arm,rows] of arms){
    const [candidate_id,model]=JSON.parse(arm),valid=rows.filter(t=>t.valid),complete=valid.length===rows.length&&Number.isFinite(Date.parse(cohort.valid_at));
    const mean=metric=>complete&&rows.every(t=>Number.isFinite(t.metrics?.[metric]))?rows.reduce((n,t)=>n+t.metrics[metric],0)/rows.length:null;
    const version=lineage.versions?.find(v=>v.candidate_id===candidate_id),terminal=rows.filter(t=>t.released===true).length;
    points.push({id:`${id}:${arm}`,group_id:id,candidate_id,lineage_id:candidate_id,model,suite,split,condition:cohort.id,ordinal:null,control:false,control_id:null,parent:null,prompt_hash:version?.prompt_hash||null,diff:version?.hypothesis||null,decision:cohort.decision,formal_promotion:version?.formal_promotion===true,at:complete?cohort.valid_at:cohort.at,time_basis:'本队列核验比较回执；无完整有效结果时不生成成绩',planned:rows.length,terminal,valid:valid.length,invalid:rows.filter(t=>t.released&&!t.valid).length,skipped:null,metrics:{sr:mean('success'),spl:mean('spl'),ndtw:mean('ndtw'),ne:mean('distance_to_goal')},eligible:false,reasons:[complete?'独立 DEV 队列测量；不接续历史选择集前沿':'等待本版本完整有效回执；无效或未完成不填零'],source_kind:'modern_development',sources:cohort.sources,binding:{cohort_id:cohort.id,trial_ids:rows.map(t=>t.trial_id)}});
   }
  }
 }
 return {groups,points};
}
