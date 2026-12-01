/** Read canonical controller coverage; selection/focus never changes admission. */
export function candidateCoverage(snapshot,candidateId){
 const coverage=snapshot.algorithm_coverage;
 if(coverage?.mode!=='shared')return null;
 if(candidateId===coverage.baseline_candidate_id&&coverage.baseline?.scopes)return coverage.baseline;
 if(candidateId===coverage.current_candidate_id&&coverage.current?.scopes)return coverage.current;
 return snapshot.tree_search?.nodes?.find(node=>node.candidate_id===candidateId)?.coverage||null;
}

export function scopeCoverage(snapshot,candidateId,scope,model){
 return candidateCoverage(snapshot,candidateId)?.scopes?.find(row=>row.scope===scope&&(!model||row.model===model))||null;
}

export function admissionFact(snapshot,candidateId,scope,model){
 if(snapshot.algorithm_coverage?.mode==='shared'){
  const smoke=scopeCoverage(snapshot,candidateId,scope,model)?.smoke;
  if(!smoke)return {candidate_id:candidateId,scope,model,state:'unknown'};
  const receipt=(snapshot.smoke_checks||[]).find(check=>check.task_id===smoke.task_id);
  return {...receipt,...smoke,candidate_id:candidateId,scope,model};
 }
 // Saved projections predating shared coverage carry only the old receipt list.
 const checks=(snapshot.smoke_checks||snapshot.phase_readiness?.checks||[])
  .filter(check=>check.scope===scope&&(!model||check.model===model)&&
   (!(check.candidate_id||(snapshot.tasks||[]).find(task=>task.id===check.task_id)?.candidate_id)||(check.candidate_id||(snapshot.tasks||[]).find(task=>task.id===check.task_id)?.candidate_id)===candidateId))
  .sort((a,b)=>String(b.updated_at||'').localeCompare(String(a.updated_at||'')));
 return checks.find(check=>check.state==='passed'&&(!check.verdict||check.verdict==='pass'))||checks[0]||null;
}

export const stoppedRun=snapshot=>['finished','completed','stopped','cancelled'].includes(snapshot.pipeline?.run_status||snapshot.run?.status);
