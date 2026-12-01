import {baselineRevisions,taskSplit} from './v2-baseline.mjs';
import {controllerWaitState} from './controller-wait.mjs';
import {buildControllerResearch} from './controller-research-state.mjs';
import {applyAlgorithmCoverage} from './algorithm-coverage.mjs';
import {applyWorkflowResearch} from './workflow-research.mjs';
import {admissionFact} from './coverage-facts.mjs';

const finishedStates=new Set(['done','failed','unavailable','cancelled']);
const failedStates=new Set(['failed','unavailable','cancelled']);
const activeStates=new Set(['ready','running','waiting_external']);
const configured=value=>Boolean(value)&&value.enabled!==false;
const latest=rows=>[...rows].sort((a,b)=>String(b.updated_at||'').localeCompare(String(a.updated_at||'')))[0];
const passed=check=>check?.state==='passed'&&(!check.verdict||check.verdict==='pass');

export function optionalWorkflowStage(config,tasks,kind) {
  return configured(config[kind])||Object.values(config.search?.scopes||{}).some(scope=>configured(scope[kind]))||tasks.some(task=>task.kind===kind);
}

export function isCandidateDecision(task,candidateIds) {
  return ['analysis','decision'].includes(task.kind)&&(candidateIds.has(task.candidate_id)||task.stage==='decision'||task.phase==='decision');
}

/** Initial admission is tied to the declared baseline, never the newest candidate. */
export function baselineSmoke(snapshot,config={}) {
  const tasks=snapshot.tasks||[],byId=new Map(tasks.map(t=>[t.id,t]));
  const checks=snapshot.smoke_checks||snapshot.phase_readiness?.checks||[];
  const bindings=Object.entries(config.search?.scopes||{}).map(([scope,settings])=>{
    const candidate_id=snapshot.pipeline?.enabled?snapshot.pipeline.baseline_id:settings.selection?.baseline_id;
    const revision=settings.selection?.baseline_revision;
    const smoke_task_id=revision&&revision.current_id===candidate_id?revision.smoke_task_id:null;
    const matching=checks.filter(check=>check.scope===scope&&(!settings.model||check.model===settings.model)&&
      candidate_id&&(check.candidate_id||byId.get(check.task_id)?.candidate_id)===candidate_id&&
      (!smoke_task_id||check.task_id===smoke_task_id));
    const check=snapshot.algorithm_coverage?.mode==='shared'?admissionFact(snapshot,candidate_id,scope,settings.model):latest(matching.filter(passed))||latest(matching);
    return {scope,model:settings.model,candidate_id,declared_smoke_task_id:smoke_task_id||null,
      task_id:check?.task_id||smoke_task_id||null,state:passed(check)?'passed':check?.state||'pending',check:check||null};
  });
  const taskIds=new Set(bindings.map(b=>b.task_id).filter(Boolean));
  // Preserve pending baseline work even before a reviewer receipt is projected.
  const rows=tasks.filter(t=>t.kind==='smoke'&&(taskIds.has(t.id)||bindings.some(b=>
    b.state!=='passed'&&b.candidate_id&&t.candidate_id===b.candidate_id&&t.scope===b.scope&&
    (!b.declared_smoke_task_id||t.id===b.declared_smoke_task_id))));
  return {bindings,checks:bindings.map(b=>b.check).filter(Boolean),rows,
    planned:bindings.length,done:bindings.filter(b=>b.state==='passed').length};
}

/** A graph of observed work; it does not schedule tasks or impose new gates. */
export function evolutionWorkflow(snapshot,config,{milestones,initialSmoke}) {
  const tasks=snapshot.tasks||[],scopes=config.search?.scopes||{};
  const baselineIds=new Set(snapshot.pipeline?.enabled?[snapshot.pipeline.baseline_id]:Object.values(scopes).map(s=>s.selection?.baseline_id).filter(Boolean));
  const historicalIds=new Set(baselineRevisions(config).flatMap(r=>r.superseded_ids));
  const candidates=(snapshot.candidates||[]).filter(c=>c.parent_id&&!baselineIds.has(c.id)&&!historicalIds.has(c.id));
  const candidateIds=new Set(candidates.map(c=>c.id));
  const activeCandidateIds=new Set(candidates.filter(c=>c.status!=='retired').map(c=>c.id));
  const split=t=>taskSplit(t,{...snapshot,dashboard:{...snapshot.dashboard,task_specs:snapshot.dashboard?.task_specs||snapshot.task_specs||[]}});
  const loopTasks=tasks.filter(t=>candidateIds.has(t.candidate_id));
  const rowsFor=kinds=>tasks.filter(t=>kinds.includes(t.kind));
  const smokeTasks=loopTasks.filter(t=>t.kind==='smoke');
  const smokeChecks=(snapshot.smoke_checks||[]).filter(c=>candidateIds.has(c.candidate_id));
  const smokeCandidates=new Set([...smokeTasks.map(t=>t.candidate_id),...smokeChecks.map(c=>c.candidate_id)]);
  const candidateChecks=[...smokeCandidates].map(candidate_id=>latest(smokeChecks.filter(c=>c.candidate_id===candidate_id))).filter(Boolean);
  const countTasks=rows=>({planned:rows.length,done:rows.filter(t=>t.state==='done').length,
    terminal:rows.filter(t=>finishedStates.has(t.state)).length,pending:rows.filter(t=>activeStates.has(t.state)).length});
  const terminal=['finished','completed','stopped','cancelled'].includes(snapshot.run?.status);
  const controller=snapshot.native_controller||{};
  const waitStatus=controllerWaitState(controller,tasks);
  const controllerBlocked=controller.status==='blocked';
  const controllerDetail=controllerBlocked?`负责人已阻塞${controller.last_error?.code?`（${controller.last_error.code}）`:''}；登记中的任务状态保留，不据此认定机器人仍在执行。`:controller.wait?.reason||'';
  const state=(count,rows,optional=false)=>{
    if(optional)return 'not_configured';
    if(rows.some(t=>t.state==='running'))return 'current';
    if(rows.some(t=>t.state==='ready'))return 'waiting';
    if(count.planned>0&&count.done>=count.planned)return 'completed';
    if(rows.some(t=>t.state==='waiting_external'))return 'blocked';
    if(count.planned>0&&count.terminal>=count.planned&&!count.pending)return 'ended_with_gaps';
    if(count.done>0)return 'partial';
    return terminal?'not_completed':'planned';
  };
  const make=(id,label,group,count,rows,detail,optional=false)=>({id,label,group,...count,
    state:state(count,rows,optional),configured:!optional,detail,task_ids:rows.map(t=>t.id),
    candidate_ids:[...new Set(rows.map(t=>t.candidate_id).filter(Boolean))],
    current_candidate_ids:[...new Set(rows.filter(t=>activeStates.has(t.state)).map(t=>t.candidate_id).filter(Boolean))],
    scope_ids:[...new Set(rows.map(t=>t.scope).filter(Boolean))],
    running_task_ids:rows.filter(t=>t.state==='running').map(t=>t.id),
    historical_failed_task_ids:rows.filter(t=>failedStates.has(t.state)).map(t=>t.id)});
  const fromMilestone=(id,group,nodeId=id)=>{
    const milestone=milestones.find(m=>m.id===id);
    const rows=tasks.filter(t=>milestone.task_ids.includes(t.id));
    return {...make(nodeId,milestone.label,group,milestone,rows,milestone.detail,milestone.state==='not_configured'),id:nodeId,group,
      state:['resource-preflight','initial-smoke','baseline'].includes(nodeId)?milestone.state:state(milestone,rows,milestone.state==='not_configured')};
  };
  const developmentTasks=rowsFor(['proposal','development','repair']).filter(t=>!t.candidate_id||candidateIds.has(t.candidate_id));
  const researchTasks=rowsFor(['research']),research=buildControllerResearch(snapshot);
  const hasResearch=research.enabled||researchTasks.length>0;
  const decisionTasks=tasks.filter(t=>isCandidateDecision(t,candidateIds));
  const ablationTasks=rowsFor(['ablation']);
  const freezeTasks=rowsFor(['freeze']);
  const ablationConfigured=optionalWorkflowStage(config,tasks,'ablation');
  const freezeConfigured=optionalWorkflowStage(config,tasks,'freeze');
  const smokeCount={planned:smokeCandidates.size,done:candidateChecks.filter(passed).length,
    terminal:candidateChecks.filter(c=>['passed','failed','uncertain','unavailable','cancelled'].includes(c.state)).length,
    pending:smokeTasks.filter(t=>activeStates.has(t.state)).length};
  const nodes=[
    fromMilestone('resource-preflight','setup'),
    {...fromMilestone('preflight','setup','initial-smoke'),label:'初始基线冒烟',baseline_bindings:initialSmoke.bindings},
    fromMilestone('baseline','setup'),
    ...(hasResearch?[{
      ...make('research','方案评审与新方案','loop',countTasks(researchTasks),researchTasks,'独立研究会话结合历史结果与长期经验提出方案；主 Controller 负责执行。'),
      state:research.active?'current':research.status==='needs_attention'?'blocked':research.status==='completed'?'completed':research.status==='queued'||research.status==='running'?'waiting':'planned',
      subtitle:research.executionLabel||'历史结果与长期经验',
    }]:[]),
    make('hypothesis',hasResearch?'方案实现与开发':'假设与开发','loop',countTasks(developmentTasks),developmentTasks,
      `${candidates.length} 个已登记候选；任务计数仅来自提案、开发与修复回执，候选数不代表改进次数。`),
    make('candidate-smoke','候选冒烟','loop',smokeCount,smokeTasks,
      `${smokeCount.done} / ${smokeCount.planned} 个候选有通过回执；失败候选保留在各自记录，不撤销初始基线接入，也不阻塞其他候选。`),
    {...fromMilestone('evolution','loop','dev'),label:'DEV 测量与反馈',task_ids:loopTasks.filter(t=>activeCandidateIds.has(t.candidate_id)&&t.kind==='evaluate'&&split(t)==='dev').map(t=>t.id)},
    fromMilestone('selection','loop'),
    make('decision',hasResearch?'结果分析与决策':'分析、保留或修订','loop',countTasks(decisionTasks),decisionTasks,
      '按实际候选分析与决策任务计数；selection 对照证据不自动等同于决策完成。'+(hasResearch?'结果与证据返回独立方案评审，进入下一轮。':'新假设进入下一轮。')),
    make('ablation','候选消融','loop',countTasks(ablationTasks),ablationTasks,
      ablationConfigured?'按候选的实际任务进行，证据可返回开发或决策。':'本轮未配置候选消融。',!ablationConfigured),
    make('freeze','最终产物冻结','closeout',countTasks(freezeTasks),freezeTasks,
      freezeConfigured?'selection 与决策后按实际冻结任务回执确认。':'本轮未配置最终产物冻结。',!freezeConfigured),
    fromMilestone('holdout','closeout'),fromMilestone('final-report','closeout'),
  ];
  // DEV task activity excludes proposal work, candidate smoke and selection.
  const dev=nodes.find(n=>n.id==='dev'),devRows=tasks.filter(t=>dev.task_ids.includes(t.id));
  dev.running_task_ids=devRows.filter(t=>t.state==='running').map(t=>t.id);
  dev.historical_failed_task_ids=devRows.filter(t=>failedStates.has(t.state)).map(t=>t.id);
  dev.candidate_ids=[...new Set(devRows.map(t=>t.candidate_id))];
  dev.current_candidate_ids=[...new Set(devRows.filter(t=>activeStates.has(t.state)).map(t=>t.candidate_id))];
  dev.scope_ids=[...new Set(devRows.map(t=>t.scope).filter(Boolean))];
  dev.state=state(dev,devRows);
  const candidateSmoke=nodes.find(n=>n.id==='candidate-smoke');
  candidateSmoke.checks=candidateChecks;
  candidateSmoke.historical_failed_candidates=candidateChecks.filter(c=>['failed','uncertain','unavailable','cancelled'].includes(c.state)).map(c=>c.candidate_id);
  const decision=nodes.find(n=>n.id==='decision');
  decision.comparisons=(snapshot.comparisons||[]).filter(c=>candidateIds.has(c.candidate_id));
  const algorithmView=applyAlgorithmCoverage(nodes,snapshot);
  const pipeline=snapshot.pipeline?.enabled?snapshot.pipeline:null;
  if(pipeline){
    const baseline=nodes.find(node=>node.id==='baseline');
    baseline.detail='固定 B0 的 DEV 与 selection 全量测量；有效导航失败也算完成测量。'+baseline.detail;
    const selection=nodes.find(node=>node.id==='selection');
    selection.label='最终 shortlist 配对';
    selection.detail='只测后端冻结 shortlist；普通分支没有全量 selection 义务。'+selection.detail;
    const dev=nodes.find(node=>node.id==='dev');
    dev.detail='先做局部 DEV，按证据扩展；关键节点才完成全量 DEV。'+dev.detail;
    if(!pipeline.candidate_measurement_allowed&&!terminal){
      for(const id of ['candidate-smoke','dev']){
        const node=nodes.find(item=>item.id===id);
        if(!node.task_ids.some(id=>tasks.some(task=>task.id===id&&task.state==='running'))){node.state='waiting';node.state_label='等待完整 B0';}
      }
    }
  }
  const researchView=applyWorkflowResearch(nodes,snapshot);
  if(terminal)for(const node of nodes.filter(node=>node.group==='loop'&&node.state!=='not_configured')){
    node.recorded_state=node.state;
    node.state_label=node.state==='current'?'历史记录 · 停止时执行中':node.state_label||'历史记录 · '+({completed:'已完成',partial:'部分完成',blocked:'存在阻塞',planned:'未运行',waiting:'未执行',ended_with_gaps:'有未完成项',observed:'已有产物'}[node.state]||node.state);
    if(node.state==='current')node.state='not_completed';
  }
  let current=nodes.filter(n=>n.state==='current').map(n=>n.id);
  const pending=nodes.filter(node=>!current.includes(node.id)&&node.task_ids.some(id=>tasks.some(task=>task.id===id&&['ready','waiting_external'].includes(task.state)))).map(node=>node.id);
  if(terminal)current=[];
  if(controllerBlocked&&!terminal){
    for(const node of nodes.filter(n=>current.includes(n.id)&&n.id!=='research')){
      node.recorded_state=node.state;node.state='blocked';node.blocked_by_controller=true;
      node.detail+=` ${controllerDetail}`;
    }
  }
  const edge=(from,to,kind='sequence',extra={})=>({from,to,kind,...extra});
  const loopNodeIds=[...(hasResearch?['research']:[]),'hypothesis','candidate-smoke','dev',...(!pipeline?['selection']:[]),'decision'];
  return {version:'v2-workflow',state:terminal?'ended':controllerBlocked?'blocked':current.length?'active':waitStatus.kind==='needs_attention'?'needs_attention':waitStatus.kind==='needs_planning'?'needs_planning':waitStatus.kind==='planning'?'planning':'waiting',run_finished:terminal,
    pipeline,parallel_tracks:[{id:'baseline',node_ids:['baseline']},{id:'iteration',node_ids:loopNodeIds}],
    research_context:researchView,
    loop_node_ids:loopNodeIds,nodes,edges:[edge('resource-preflight','initial-smoke'),edge('initial-smoke','baseline',pipeline?'sequence':'parallel'),edge('initial-smoke',loopNodeIds[0],'parallel'),
      ...(pipeline?[edge('baseline','candidate-smoke','dependency')]:[]),
      ...(hasResearch?[edge('research','hypothesis')]:[]),
      edge('hypothesis','candidate-smoke'),edge('candidate-smoke','dev'),
      ...(pipeline?[edge('dev','decision'),edge('decision','selection','final')]:[edge('dev','selection'),edge('selection','decision')]),
      edge('baseline','decision','evidence'),edge('decision',loopNodeIds[0],'loop'),edge('selection','ablation','optional',{configured:ablationConfigured}),
      edge('ablation','decision','optional',{configured:ablationConfigured}),edge(pipeline?'selection':'decision','freeze','optional',{configured:freezeConfigured}),
      edge('freeze','holdout','optional',{configured:freezeConfigured}),edge('holdout','final-report')],
    current_node_ids:current,pending_node_ids:terminal?[]:pending,baseline_bindings:initialSmoke.bindings,wait_status:waitStatus,
    algorithm_coverage:algorithmView.coverage,historical_nodes:algorithmView.history,
    controller:{status:controller.status||'unknown',blocked:controllerBlocked,detail:controllerDetail,last_error:controller.last_error||null,wait:controller.wait||null,liveness:controller.liveness||null},
    evidence_source:'controller task and review receipts; declared baseline bindings',clock_advances_stage:false};
}
