/** Repairs are explicitly declared; never infer control identity from names/scores. */
export function baselineRevisions(config={}){
 return Object.entries(config.search?.scopes||{}).flatMap(([scope,s])=>{
  const r=s.selection?.baseline_revision;
  return r&&r.current_id===s.selection?.baseline_id&&r.original_id!==r.current_id
   ?[{...r,scope,model:s.model,superseded_ids:Array.isArray(r.superseded_ids)?r.superseded_ids:[r.original_id]}]:[];
 });
}
/** Keep every configured baseline unit visible before any task is dispatched. */
export function declaredBaselineResults(snapshot,config={}){
 const rows=(snapshot.results||[]).map(r=>({...r}));
 for(const [scope,s] of Object.entries(config.search?.scopes||{})){
  const candidate=snapshot.pipeline?.enabled?snapshot.pipeline.baseline_id:s.selection?.baseline_id;if(!candidate)continue;
  for(const [split,units] of [['dev',s.episodes],['selection',s.selection?.episodes]]){
   if(!Array.isArray(units)||!units.length)continue;
   const planned=new Set(units.map(u=>u.episode_id)).size;
   const row=rows.find(r=>r.candidate_id===candidate&&r.scope===scope&&r.model===s.model&&r.split===split);
   if(row){row.planned=planned;row.complete=row.valid===planned;continue;}
   rows.push({candidate_id:candidate,scope,model:s.model,split,planned,valid:0,successes:0,failures:0,sr:null,
    infra_failures:0,unrun:planned,pending:0,complete:false,declared_only:true});
  }
 }
 return rows;
}
export function taskSplit(task,snapshot){
 const specs=snapshot.dashboard?.task_specs||[];
 const declared=task.split||specs.find(t=>t.id===task.id)?.split;
 if(declared)return declared;
 const rows=(snapshot.dashboard?.evaluations||[]).filter(e=>e.task_id===task.id);
 const splits=[...new Set(rows.map(e=>e.split))];
 return splits.length===1?splits[0]:null;
}
