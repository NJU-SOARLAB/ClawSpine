const rows=value=>Array.isArray(value)?value:[];
const count=value=>Number.isFinite(value)?value:0;
const active=new Set(['ready','running','waiting_external']);
const failed=new Set(['failed','unavailable','cancelled']);
export const sharedAlgorithmCoverage=snapshot=>snapshot.algorithm_coverage?.mode==='shared'?snapshot.algorithm_coverage:null;

function receiptState(summary,tasks){
  if(tasks.some(t=>t.state==='running'))return 'current';
  if(tasks.some(t=>t.state==='ready'))return 'waiting';
  if(summary.planned>0&&summary.done>=summary.planned)return 'completed';
  if(tasks.some(t=>t.state==='waiting_external')||summary.blocked)return 'blocked';
  return summary.done>0?'partial':'planned';
}

/** Replace only loop presentation with the backend's explicit current-version coverage. */
export function applyAlgorithmCoverage(nodes,snapshot){
  const coverage=sharedAlgorithmCoverage(snapshot),tasks=rows(snapshot.tasks),byId=new Map(tasks.map(t=>[t.id,t]));
  const history=nodes.filter(node=>node.group==='loop'&&node.id!=='research').map(node=>({...node}));
  if(!coverage){
    for(const node of nodes.filter(node=>node.group==='loop'&&node.id!=='research')){
      node.count_label='历史累计';
      node.state_label=node.state==='ended_with_gaps'?'历史记录 · 有未完成项':node.state==='completed'?'历史累计已完成':undefined;
      node.detail='历史累计任务与候选记录；不表示当前版本仍欠这些任务。'+node.detail;
    }
    return {coverage:null,history};
  }
  const current=coverage.current||{},scopes=rows(current.scopes),candidateId=coverage.current_candidate_id;
  const excluded=new Set([candidateId,coverage.baseline_candidate_id]);
  for(const node of history){
    const bound=rows(node.task_ids).map(id=>byId.get(id)).filter(task=>task&&!excluded.has(task.candidate_id));
    node.task_ids=bound.map(task=>task.id);node.historical_failed_task_ids=bound.filter(task=>failed.has(task.state)).map(task=>task.id);
    if(['dev','selection'].includes(node.id)){
      const measurements=rows(snapshot.results).filter(row=>!excluded.has(row.candidate_id)&&row.split===node.id);
      node.planned=measurements.reduce((n,row)=>n+count(row.planned),0);node.done=measurements.reduce((n,row)=>n+count(row.valid),0);
    }else{node.planned=bound.length;node.done=bound.filter(task=>task.state==='done').length;}
    if(node.id==='candidate-smoke'&&coverage.history?.smoke){node.planned=count(coverage.history.smoke.task_count);node.done=count(coverage.history.smoke.passed);}
    node.state=node.historical_failed_task_ids.length?'ended_with_gaps':node.planned>0&&node.done>=node.planned?'completed':'partial';
  }
  const descendants=rows(snapshot.candidates).filter(candidate=>candidate.parent_id&&candidate.id!==coverage.baseline_candidate_id);
  // The initial baseline owns its admission and fixed measurements above the
  // loop. Its receipt must not appear a second time as new-candidate work.
  if(candidateId&&candidateId===coverage.baseline_candidate_id&&descendants.length){
    for(const node of nodes.filter(node=>node.group==='loop'&&node.id!=='research')){
      node.count_label='统一算法树 · 已登记工作';
      node.detail='当前查看 B0；下列记录来自已有后代，不把查看对象当作全局执行状态。'+node.detail;
    }
    const candidateIds=new Set(descendants.map(candidate=>candidate.id));
    const branches=rows(snapshot.tree_search?.nodes).filter(node=>candidateIds.has(node.candidate_id));
    const scopeRows=branches.flatMap(node=>rows(node.coverage?.scopes));
    if(scopeRows.length){
      const smokes=scopeRows.map(row=>row.smoke||{}),node=nodes.find(node=>node.id==='candidate-smoke');
      const taskIds=smokes.map(smoke=>smoke.task_id).filter(Boolean),bound=taskIds.map(id=>byId.get(id)).filter(Boolean);
      const summary={planned:smokes.length,done:smokes.filter(smoke=>smoke.state==='passed').length,
        blocked:smokes.some(smoke=>['failed','unavailable','uncertain','blocked'].includes(smoke.state))};
      Object.assign(node,summary,{task_ids:taskIds,state:receiptState(summary,bound)});
      for(const id of ['dev','selection']){
        const measurements=branches.filter(branch=>id!=='selection'||!snapshot.pipeline?.enabled||snapshot.pipeline.candidates?.some(candidate=>candidate.candidate_id===branch.candidate_id&&candidate.selection_required))
          .flatMap(branch=>rows(branch.coverage?.scopes).map(row=>row[id]||{}));
        const node=nodes.find(node=>node.id===id),ids=measurements.flatMap(row=>rows(row.task_ids));
        const summary={planned:measurements.reduce((sum,row)=>sum+count(row.planned),0),done:measurements.reduce((sum,row)=>sum+count(row.valid),0)};
        Object.assign(node,summary,{task_ids:ids,state:receiptState(summary,ids.map(id=>byId.get(id)).filter(Boolean)),count_label:id==='dev'?'已观测覆盖 · 按证据选择扩展':'仅最终 shortlist'});
      }
    }
    return {coverage,history};
  }
  if(candidateId&&candidateId===coverage.baseline_candidate_id){
    for(const node of nodes.filter(node=>['hypothesis','candidate-smoke','dev','selection','decision','ablation'].includes(node.id))){
      if(node.state==='not_configured')continue;
      Object.assign(node,{state:'planned',state_label:'待首个新版本',count_label:'后续进化',planned:0,done:0,terminal:0,pending:0,unmeasured:0,
        task_ids:[],candidate_ids:[],current_candidate_ids:[],scope_ids:[],running_task_ids:[],historical_failed_task_ids:[],
        detail:'当前仍在建立固定基线；基线的冒烟与测量归入上方初始阶段。首个新算法版本登记后，开始本步骤。'});
    }
    return {coverage,history};
  }
  const apply=(id,summary,taskIds,detail)=>{
    const node=nodes.find(item=>item.id===id);if(!node)return;
    const ids=[...new Set(taskIds.filter(Boolean))],bound=ids.map(id=>byId.get(id)).filter(Boolean);
    Object.assign(node,summary,{state:receiptState(summary,bound),detail,task_ids:ids,count_label:'当前版本',
      candidate_ids:candidateId?[candidateId]:[],current_candidate_ids:bound.some(t=>active.has(t.state))&&candidateId?[candidateId]:[],
      scope_ids:scopes.map(s=>s.scope),running_task_ids:bound.filter(t=>t.state==='running').map(t=>t.id),
      historical_failed_task_ids:bound.filter(t=>failed.has(t.state)).map(t=>t.id)});
  };
  const implementation=rows(current.implementation_task_ids).map(id=>byId.get(id)).filter(task=>task&&task.candidate_id===candidateId&&['proposal','development','repair'].includes(task.kind));
  apply('hypothesis',{planned:implementation.length,done:implementation.filter(t=>t.state==='done').length},implementation.map(t=>t.id),'只统计绑定到当前统一算法版本的实现任务；基础设施任务和旧版本记录见历史。');
  const implementationNode=nodes.find(node=>node.id==='hypothesis');
  if(implementationNode&&!implementation.length){implementationNode.state=current.artifact||current.artifact_sha256?'observed':'planned';implementationNode.state_label=current.artifact||current.artifact_sha256?'产物已登记':'待登记实现';implementationNode.detail+=' 当前未绑定独立实现任务，不推定任务完成数。';}
  const smokeRows=scopes.map(row=>row.smoke||{});
  apply('candidate-smoke',{planned:rows(coverage.required_scopes).length||scopes.length,done:smokeRows.filter(row=>row.state==='passed'&&(!row.verdict||row.verdict==='pass')).length,
    blocked:smokeRows.some(row=>['failed','uncertain','unavailable','waiting_external','blocked','cancelled','done'].includes(row.state))},smokeRows.map(row=>row.task_id),'按当前同一算法产物在各必测 Benchmark 的独立冒烟回执计数；未派发保留未运行。');
  for(const id of ['dev','selection']){
    const required=id!=='selection'||!snapshot.pipeline?.enabled||snapshot.pipeline.candidates?.find(row=>row.candidate_id===candidateId)?.selection_required===true;
    const measurements=required?scopes.map(row=>row[id]||{}):[];
    apply(id,{planned:measurements.reduce((n,row)=>n+count(row.planned),0),done:measurements.reduce((n,row)=>n+count(row.valid),0),
      pending:measurements.reduce((n,row)=>n+count(row.active),0),unmeasured:measurements.reduce((n,row)=>n+count(row.invalid),0),
      terminal:measurements.reduce((n,row)=>n+count(row.valid)+count(row.invalid),0),blocked:scopes.some(row=>row.state==='blocked'&&row[id]?.complete!==true)},measurements.flatMap(row=>rows(row.task_ids)),`只统计当前统一算法版本的 ${id==='dev'?'DEV 有效测量':'固定 selection 有效配对覆盖'}；各 Benchmark 分别展示，不把历史失败混入当前分母。`);
  }
  if(snapshot.pipeline?.enabled&&!snapshot.pipeline.candidates?.find(row=>row.candidate_id===candidateId)?.selection_required){
    const node=nodes.find(item=>item.id==='selection');node.state='planned';node.state_label='未列入最终 shortlist';
    node.detail='selection 仅用于后端冻结的最终 shortlist，本分支暂无全量 selection 义务。';
  }
  for(const id of ['decision','ablation']){
    const bound=tasks.filter(task=>task.candidate_id===candidateId&&(id==='decision'?['analysis','decision'].includes(task.kind):task.kind==='ablation'));
    const original=nodes.find(node=>node.id===id);
    if(id==='ablation'&&original?.state==='not_configured'&&!bound.length)continue;
    apply(id,{planned:bound.length,done:bound.filter(t=>t.state==='done').length},bound.map(t=>t.id),'当前统一算法版本的实际分析与消融记录；决策不由测量完成自动推定。');
  }
  if(current.state==='closed')for(const node of nodes.filter(node=>node.group==='loop'&&node.id!=='research'&&node.state!=='not_configured')){
    node.recorded_state=node.state;node.state='observed';node.state_label='本版已关闭 · 原结果保留';
  }
  return {coverage,history};
}
