const rows=value=>Array.isArray(value)?value:[];
const open=new Set(['ready','running','waiting_external']);

/** A version's proposal source is an explicit reference, never the latest research task. */
export function workflowResearch(snapshot){
  const tasks=rows(snapshot.tasks).filter(task=>task.kind==='research');
  const coverage=snapshot.algorithm_coverage?.mode==='shared'?snapshot.algorithm_coverage:null;
  const candidateId=coverage?.current_candidate_id;
  const candidate=rows(snapshot.candidates).find(row=>row.id===candidateId);
  const baseline=Boolean(candidateId&&candidateId===coverage?.baseline_candidate_id);
  const treeOverview=baseline&&rows(snapshot.candidates).some(candidate=>candidate.parent_id&&candidate.id!==candidateId);
  const declared=[...rows(candidate?.research_task_ids),candidate?.source_research_task_id].filter(id=>typeof id==='string');
  // Older candidate records cite exact task IDs in their registration statement.
  // Validate those IDs against research tasks; do not infer a link from timing or names.
  const cited=typeof candidate?.proposal==='string'?candidate.proposal.match(/\bt-[a-f0-9]{16}\b/g)||[]:[];
  const references=baseline?[]:[...new Set(declared.length?declared:cited.filter(id=>tasks.some(task=>task.id===id)))];
  const sources=references.map(id=>tasks.find(task=>task.id===id)).filter(Boolean);
  const active=tasks.filter(task=>!references.includes(task.id)&&open.has(task.state));
  return {candidate_id:candidateId||null,baseline,treeOverview,versioned:Boolean(coverage),source_ids:references,
    source_tasks:sources,missing_source_ids:references.filter(id=>!sources.some(task=>task.id===id)),
    source_basis:declared.length?'候选记录的方案来源':'候选登记说明中的研究引用',concurrent_tasks:active,
    latest_other_task:[...tasks].reverse().find(task=>!references.includes(task.id)&&task.state==='done')||null,
    history:{total:tasks.length,completed:tasks.filter(task=>task.state==='done').length,task_ids:tasks.map(task=>task.id)}};
}

export function applyWorkflowResearch(nodes,snapshot){
  const view=workflowResearch(snapshot),node=nodes.find(item=>item.id==='research');
  if(!node)return view;
  node.planned=0;node.done=0;node.count_label=undefined;
  if(view.baseline&&snapshot.pipeline?.enabled&&!view.treeOverview){
    const all=rows(snapshot.tasks).filter(task=>task.kind==='research');
    const designOpen=snapshot.pipeline.design_open===true;
    node.label='方案研究准备';node.task_ids=all.map(task=>task.id);
    node.running_task_ids=all.filter(task=>task.state==='running').map(task=>task.id);
    node.state=node.running_task_ids.length?'current':all.some(task=>task.state==='ready')?'waiting':
      all.some(task=>task.state==='waiting_external')?'blocked':all.some(task=>task.state==='done')?'observed':'planned';
    node.state_label=node.state==='current'?'与基线同步研究':node.state==='waiting'?'研究已派工 · 待执行':
      node.state==='blocked'?'研究等待外部条件':node.state==='observed'?'已有研究记录':designOpen?'待研究派工':'研究已停止或冻结';
    node.subtitle=designOpen?'可与基线并行':'保留已登记研究';
    node.detail=designOpen?'方案研究与 CPU 实现可在基线测量期间并行准备；当前状态来自实际研究任务，未派工不表示研究被禁用。':
      '后端已停止或冻结本轮设计工作；已有研究记录保留。';
    return view;
  }
  if(view.treeOverview){
    const all=rows(snapshot.tasks).filter(task=>task.kind==='research');
    node.label='算法树方案研究';node.task_ids=all.map(task=>task.id);
    node.running_task_ids=all.filter(task=>task.state==='running').map(task=>task.id);
    node.state=node.running_task_ids.length?'current':all.some(task=>task.state==='ready')?'waiting':all.some(task=>task.state==='done')?'observed':'planned';
    node.state_label=node.state==='current'?'方案研究中':node.state==='waiting'?'等待研究':node.state==='observed'?'已有研究记录':'待研究';
    node.detail='显示统一算法树的实际研究；查看基线不隐藏已经生成的后代和研究记录。';
    return view;
  }
  if(view.versioned){
    const tasks=view.source_tasks,missing=view.missing_source_ids.length>0;
    node.label=view.baseline?'方案准备':'本版方案评审';
    node.task_ids=view.source_ids;
    node.running_task_ids=tasks.filter(task=>task.state==='running').map(task=>task.id);
    node.candidate_ids=view.baseline?[]:[view.candidate_id];
    node.current_candidate_ids=node.running_task_ids.length?[view.candidate_id]:[];
    node.state=tasks.some(task=>task.state==='running')?'current':tasks.some(task=>task.state==='ready')?'waiting':
      tasks.some(task=>['failed','unavailable','waiting_external','cancelled'].includes(task.state))?'blocked':
      tasks.length&&!missing&&tasks.every(task=>task.state==='done')?'completed':'planned';
    node.state_label=view.baseline?'基线无需新方案':!view.source_ids.length?'方案来源待关联':missing?'来源回执待核验':
      node.state==='completed'?'本版方案已返回':node.state==='current'?'本版方案评审中':node.state==='waiting'?'本版方案待执行':node.state==='blocked'?'方案来源受阻':'待核验';
    node.count_label=view.baseline?'后续版本按需提出':`当前版本 ${view.candidate_id}`;
    node.detail=view.baseline?'当前是原始基线；研究可同步准备后续方案，基线没有新方案前置。':
      view.source_ids.length?`${view.candidate_id} 的方案来源：${view.source_ids.join('、')}。仅按这些明确引用的研究回执显示；后续结果研究不计入本版前置评审。`:
      `${view.candidate_id} 没有明确的研究来源引用，不能用最新研究或历史累计推定评审已完成。`;
    node.evidence_source=view.source_basis;
    if(view.baseline&&view.concurrent_tasks.length){
      node.label='后续方案准备';node.task_ids=view.concurrent_tasks.map(task=>task.id);
      node.running_task_ids=view.concurrent_tasks.filter(task=>task.state==='running').map(task=>task.id);
      node.state=node.running_task_ids.length?'current':'waiting';
      node.state_label=node.running_task_ids.length?'与基线同步研究':'等待研究';
      node.detail+=' 后续方案研究与基线测量并行，不是基线的前置要求。';
    }
  }else{
    node.label='方案研究';node.detail+=' 这是全局研究活动，不是当前版本前置评审的累计完成率。';
  }
  if(view.versioned&&!view.baseline&&(view.concurrent_tasks.length||view.latest_other_task)){
    const decision=nodes.find(item=>item.id==='decision');
    if(decision){
      decision.label='结果分析与后续研究';
      decision.concurrent_research_task_ids=(view.concurrent_tasks.length?view.concurrent_tasks:[view.latest_other_task]).map(task=>task.id);
      decision.task_ids=[...new Set([...rows(decision.task_ids),...decision.concurrent_research_task_ids])];
      const running=view.concurrent_tasks.filter(task=>task.state==='running').map(task=>task.id);
      decision.running_task_ids=[...new Set([...rows(decision.running_task_ids),...running])];
      if(running.length)decision.state='current';
      else if(view.concurrent_tasks.some(task=>task.state==='ready')&&decision.state!=='current')decision.state='waiting';
      if(view.concurrent_tasks.length)decision.state_label=running.length?'后续研究进行中':'后续研究待处理';
      else if(!decision.planned){decision.state='observed';decision.state_label='后续研究已返回';}
      decision.detail+=' 独立研究可同步分析新结果或准备后续方案，不代表当前版本的方案评审未完成；未关联版本的研究不推定为本版最终决策。';
    }
  }
  return view;
}
