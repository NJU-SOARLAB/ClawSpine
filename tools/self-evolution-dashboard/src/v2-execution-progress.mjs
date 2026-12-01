import {baselineRevisions,declaredBaselineResults,taskSplit} from './v2-baseline.mjs';
import {baselineSmoke,evolutionWorkflow,isCandidateDecision,optionalWorkflowStage} from './v2-workflow.mjs';
/** Every pipeline stage is visible; completion is derived from its own facts. */
export function v2ExecutionProgress(snapshot, config={}) {
  const tasks=snapshot.tasks||[], results=declaredBaselineResults(snapshot,config), candidates=snapshot.candidates||[];
  const pipeline=snapshot.pipeline?.enabled?snapshot.pipeline:null;
  const scopes=config.search?.scopes||{}, ids=new Set(pipeline?[pipeline.baseline_id]:Object.values(scopes).map(s=>s.selection?.baseline_id).filter(Boolean));
  const revisions=baselineRevisions(config),historicalIds=new Set(revisions.flatMap(r=>r.superseded_ids));
  const active=new Set(candidates.filter(c=>c.status!=='retired').map(c=>c.id));
  const children=new Set(candidates.filter(c=>active.has(c.id)&&c.parent_id&&!ids.has(c.id)&&!historicalIds.has(c.id)).map(c=>c.id));
  const loopCandidates=new Set(candidates.filter(c=>c.parent_id&&!ids.has(c.id)&&!historicalIds.has(c.id)).map(c=>c.id));
  const terminal=['finished','completed','stopped','cancelled'].includes(snapshot.run?.status);
  const totals=rows=>({planned:rows.reduce((n,r)=>n+(r.planned||0),0),done:rows.reduce((n,r)=>n+(r.valid||0),0),terminal:rows.reduce((n,r)=>n+(r.terminal??r.valid??0),0),unmeasured:rows.reduce((n,r)=>n+(r.unmeasured_terminal||0),0),pending:rows.reduce((n,r)=>n+(r.pending||0),0)});
  const base=totals(results.filter(r=>ids.has(r.candidate_id)&&['dev','selection'].includes(r.split)));
  const dev=totals(results.filter(r=>children.has(r.candidate_id)&&r.split==='dev'));
  const selectionIds=pipeline?new Set((pipeline.candidates||[]).filter(c=>c.selection_required).map(c=>c.candidate_id)):children;
  const pairs=(pipeline?.comparisons||snapshot.comparisons||[]).filter(c=>selectionIds.has(c.candidate_id)&&(!c.split||c.split==='selection'));
  const selection={planned:pairs.reduce((n,c)=>n+(c.planned_pairs||0),0),done:pairs.reduce((n,c)=>n+(c.valid_pairs||0),0)};
  const initialSmoke=baselineSmoke(snapshot,config);
  const smoke={planned:initialSmoke.planned,done:initialSmoke.done};
  const preflightChecks=snapshot.resource_preflight?.checks||[];
  const resources={planned:Object.values(scopes).filter(s=>s.preflight&&Object.keys(s.preflight).length&&s.preflight.enabled!==false).length,done:preflightChecks.filter(c=>c.state==='passed').length};
  const holds=totals(results.filter(r=>r.split==='holdout'));
  const kinds=names=>tasks.filter(t=>names.includes(t.kind));
  const split=t=>taskSplit(t,{...snapshot,dashboard:{...snapshot.dashboard,task_specs:snapshot.dashboard?.task_specs||snapshot.task_specs||[]}});
  const stageTasks={'resource-preflight':kinds(['preflight']).filter(t=>preflightChecks.some(c=>c.task_id===t.id)),preflight:initialSmoke.rows,baseline:tasks.filter(t=>ids.has(t.candidate_id)&&t.kind==='evaluate'),
    evolution:tasks.filter(t=>['proposal','repair','development'].includes(t.kind)||(children.has(t.candidate_id)&&t.kind==='evaluate'&&split(t)==='dev')),
    selection:tasks.filter(t=>selectionIds.has(t.candidate_id)&&t.kind==='evaluate'&&split(t)==='selection'),compression:kinds(['ablation','freeze']),holdout:tasks.filter(t=>t.kind==='holdout'||split(t)==='holdout'),
    'final-report':kinds(['report','analysis']).filter(t=>!isCandidateDecision(t,loopCandidates))};
  const state=(count,rows,optional=false)=>optional?'not_configured':rows.some(t=>t.state==='running')?'current':count.planned>0&&count.done>=count.planned?'completed':count.planned>0&&count.terminal>=count.planned&&!count.pending?'ended_with_gaps':rows.some(t=>['waiting_external','unavailable','failed'].includes(t.state))?'blocked':count.done>0?'partial':terminal?'not_completed':'planned';
  const reportComplete=stageTasks['final-report'].some(t=>t.kind==='report'&&t.state==='done')||snapshot.dashboard?.report_delivery?.completed===true;
  const full=pipeline?(pipeline.phase||pipeline.status)==='complete':snapshot.algorithm_coverage?.mode==='shared'?snapshot.algorithm_coverage.baseline?.coverage_complete===true&&snapshot.algorithm_coverage.current?.coverage_complete===true:base.planned>0&&base.done===base.planned&&children.size>0&&dev.planned>0&&dev.done===dev.planned&&selection.planned>0&&selection.done===selection.planned;
  const demonstrated=snapshot.outcomes?.loop_demonstrated??pairs.some(p=>p.complete===true);
  const definitions=[
    ['resource-preflight','资源与数据预检',resources,!resources.planned,'GPU 可用性、适合的集群、数据与运行时完整性；通过后才执行原生冒烟。'],
    ['preflight','初始基线可运行检查',smoke,false,'按后端绑定回执核对原生执行、评分与释放；模型导航表现保留为诊断，不把任务成功或记忆检索质量当作可运行条件。'],
    ['baseline','固定基线测评',base,false,revisions.length?`按当前比较基线统计；${revisions.map(r=>r.scope.split('/')[0]).join('、')} 已接入修复版基线，原始失败记录保留。修复不计为算法进化；有效失败也代表完成一次测量。`:'只统计配置指定的基线版本；有效失败也代表完成一次测量。'],
    ['evolution','假设与 DEV 迭代',dev,false,`${children.size} 个实际候选；候选数不等于改进代数。`],
    ['selection',pipeline?'最终 shortlist 配对':'同条件配对复测',selection,false,pipeline?'仅冻结 shortlist 进入全量 selection；普通分支没有全量义务。':'固定 selection 逐项匹配；覆盖不完整不计算涨分。'],
    ['compression','消融与产物冻结',{planned:stageTasks.compression.length,done:stageTasks.compression.filter(t=>t.state==='done').length},!optionalWorkflowStage(config,tasks,'ablation')&&!optionalWorkflowStage(config,tasks,'freeze'),'按全局、范围配置或实际任务记录；不因前序完成自动认定冻结。'],
    ['holdout','封存集评测',holds,!holds.planned&&!Object.values(scopes).some(s=>s.holdout?.episodes?.length),'与 DEV / selection 分开；没有配置时明确不适用。'],
    ['final-report','报告与交付',{planned:1,done:reportComplete?1:0},false,terminal?(full?'本轮已结束；完整对照已完成，报告完成按实际产物回执。':demonstrated?'已证明迭代闭环；计划覆盖未完成，缺口保留在前述阶段。':'本轮已结束，尚无完整配对闭环。'):'等待实际收尾；同步成功不能替代实验完成。'],
  ];
  const milestones=definitions.map(([id,label,count,optional,detail])=>({id,label,...count,state:state(count,stageTasks[id],optional),
    detail:(optional?'本轮未配置。':count.unmeasured>0?`${count.done} / ${count.planned} 有效测量；${count.terminal} / ${count.planned} 已终结，其中 ${count.unmeasured} 项无有效测量（不可用或取消）。`:`${count.done} / ${count.planned||'待配置'} 完成。`)+detail,
    task_ids:stageTasks[id].map(t=>t.id),checks:id==='resource-preflight'?preflightChecks:undefined,evidence_source:'controller tasks / resource preflight receipts / evaluations / smoke reviews'}));
  const workflow=evolutionWorkflow(snapshot,config,{milestones,initialSmoke});
  const currentNode=workflow.nodes.find(n=>n.id===workflow.current_node_ids[0]);
  const compatibilityIds={'initial-smoke':'preflight',research:'evolution',hypothesis:'evolution','candidate-smoke':'evolution',dev:'evolution',decision:'selection',ablation:'compression',freeze:'compression'};
  const phase=pipeline&&({baseline:'baseline',exploration:'evolution',final_selection:'selection',complete:'final-report'})[pipeline.status];
  const current=terminal?'final-report':compatibilityIds[currentNode?.id]||currentNode?.id||phase||'waiting';
  return {version:'v2-evidence-stages',pipeline,stage_id:current,stage_label:currentNode?.label||(current==='waiting'?workflow.wait_status.label:milestones.find(s=>s.id===current).label),
    source:'controller 每个阶段的实际任务与测量',clock_advances_stage:false,planned_timetable:false,
    loop_demonstrated:demonstrated,coverage_complete:full,improvement_verified:snapshot.outcomes?.improvement_verified??null,
    full_iteration_complete:full,run_finished:terminal,baseline_revisions:revisions,milestones,workflow};
}
