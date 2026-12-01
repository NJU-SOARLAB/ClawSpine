/** Adapt current-run v2 facts to the original Dashboard's presentation contract.
 * No controllers, writes, historical imports, model calls, or synthetic scores.
 */
import {createHash} from 'node:crypto';
import {baselineRevisions,declaredBaselineResults} from './v2-baseline.mjs';
import {v2ExecutionProgress} from './v2-execution-progress.mjs';
import {candidateCoverage,scopeCoverage,admissionFact,stoppedRun} from './coverage-facts.mjs';
const finite=Number.isFinite;
const sum=(rows,key)=>rows.reduce((n,r)=>n+(finite(r[key])?r[key]:0),0);
const iso=v=>finite(v)?new Date(v*1000).toISOString():typeof v==='string'&&finite(Date.parse(v))?v:null;
const latest=values=>values.map(iso).filter(Boolean).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)||null;
const suite=scope=>({r2r_ce:'R2R-CE',rxr_ce:'RxR-CE'})[scope?.split('/')[0]]||scope?.split('/')[0]||'未绑定套件';
const digest=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const source={path:'reports/evolution.json',sha256:null};
const visible=r=>r.split!=='holdout';
function firstValid(rows){const found=new Map();for(const e of rows){if(e.comparable===false||e.valid!==true&&e.valid!==1)continue;const key=JSON.stringify([e.candidate_id,e.scope,e.model,e.split,e.episode_id]);if(!found.has(key))found.set(key,e);}return [...found.values()];}
function mean(rows,name){return rows.length&&rows.every(r=>finite(r.metrics?.[name]))?rows.reduce((n,r)=>n+r.metrics[name],0)/rows.length:null;}
function episodeUsage(snapshot,attempt){const rows=(snapshot.dashboard?.usage_timeline||[]).filter(r=>r.attempt_id===attempt);return {known_tokens:rows.length?sum(rows,'input_tokens')+sum(rows,'output_tokens'):null,requests:null,unknown_requests:rows.filter(r=>!finite(r.input_tokens)||!finite(r.output_tokens)).length,basis:'attempt_total',request_count_known:false};}

export function legacyCore(snapshot,config={}){
 const pipeline=snapshot.pipeline?.enabled?snapshot.pipeline:null;
 const tasks=snapshot.tasks||[],rawCandidates=snapshot.candidates||[],events=snapshot.events||[],facts=snapshot.dashboard||{};
 const revealed=snapshot.run?.holdout_revealed===true;
 const results=declaredBaselineResults(snapshot,config).filter(r=>revealed||visible(r));
 const evaluations=(facts.evaluations||[]).filter(r=>revealed||visible(r));
 const measured=firstValid(evaluations);
 const scopes=config.search?.scopes||{};
 const baselineIds=new Set(pipeline?[pipeline.baseline_id]:Object.values(scopes).map(s=>s.selection?.baseline_id).filter(Boolean));
 const revisions=baselineRevisions(config),historicalBaselineIds=new Set(revisions.flatMap(r=>r.superseded_ids));
 const configuredModels=[...new Set(Object.values(scopes).map(s=>s.model).filter(Boolean))];
 const modelIds=configuredModels.length?configuredModels:[...new Set(results.map(r=>r.model).filter(Boolean))];
 const t0=iso(config.started_at)||iso(config.experiment_phase?.started_at)||iso(snapshot.experiment_phase?.started_at)||
  [...rawCandidates.map(c=>iso(c.created_at)),...events.map(e=>iso(e.at))].filter(Boolean).sort((a,b)=>Date.parse(a)-Date.parse(b))[0]||null;
 const runId=snapshot.run?.id||config.id;
 const activeCandidates=new Set(rawCandidates.filter(c=>c.status!=='retired').map(c=>c.id));
 const activeTasks=tasks.filter(t=>!t.candidate_id||activeCandidates.has(t.candidate_id));
 const nonBaseline=rawCandidates.filter(c=>activeCandidates.has(c.id)&&!baselineIds.has(c.id));
 const execution=v2ExecutionProgress(snapshot,config);
 const stage=execution.stage_id,stageLabel=execution.stage_label;
 const runningCandidate=activeTasks.find(t=>t.state==='running'&&t.candidate_id)?.candidate_id;
 const currentAlgorithmId=snapshot.algorithm_coverage?.mode==='shared'?snapshot.algorithm_coverage.current_candidate_id:null;
 const latestCandidate=rawCandidates.find(c=>c.id===currentAlgorithmId)||rawCandidates.find(c=>c.id===runningCandidate)||nonBaseline.sort((a,b)=>(a.created_at||0)-(b.created_at||0)).at(-1)||rawCandidates.filter(c=>baselineIds.has(c.id)).at(-1)||rawCandidates.at(-1);
 const run={...snapshot.run,run_id:runId,t0,deadline:snapshot.run?.deadline||config.deadline,models:modelIds,baseline_candidate_id:[...baselineIds][0]||rawCandidates[0]?.id||null,
  stage_id:stage,status:snapshot.run?.status||'unknown',limits:{...config.limits,...snapshot.run?.limits,max_concurrent_gpus:snapshot.run?.limits?.max_gpus??config.limits?.max_gpus??null},
  duration_hours:t0&&(snapshot.run?.deadline||config.deadline)?Math.round((Date.parse(snapshot.run?.deadline||config.deadline)-Date.parse(t0))/36000)/100:null,
  duration_label:t0&&(snapshot.run?.deadline||config.deadline)?(Math.round((Date.parse(snapshot.run?.deadline||config.deadline)-Date.parse(t0))/36000)/100)+'h':'时长未绑定',display_status:stoppedRun(snapshot)?snapshot.run.status:activeTasks.some(t=>t.state==='running')?'running':snapshot.run?.status||'unknown',
  monitoring:{status:'read_only_projection',source:'state.sqlite attempts / reports/evolution.json',next_review_at:null},
  benchmark_condition:{condition_id:runId,claim_scope:config.purpose||'本轮本地固定任务评测；不代表官方成绩',official_equivalence:false},holdout_revealed:revealed};
 const resultFacts=r=>measured.filter(e=>e.candidate_id===r.candidate_id&&e.scope===r.scope&&e.model===r.model&&e.split===r.split);
 const suite_metrics=results.map(r=>{
  const es=resultFacts(r),allRows=evaluations.filter(e=>e.candidate_id===r.candidate_id&&e.scope===r.scope&&e.model===r.model&&e.split===r.split),aggregate=(facts.metrics||[]).find(m=>m.candidate_id===r.candidate_id&&m.scope===r.scope&&m.model===r.model&&m.split===r.split);
  const metric=name=>r.sealed?null:es.length?mean(es,name):aggregate?.metrics?.[name+'_count']===r.valid&&r.valid>0?aggregate.metrics[name]:null;
  const admission=admissionFact(snapshot,r.candidate_id,r.scope,r.model);
  return {...r,suite:suite(r.scope),completed:r.executed??r.valid,terminal:r.terminal??r.valid,invalid:r.invalid??allRows.filter(e=>e.valid===false).length,failed_before_admission:null,infra_failure_attempts:r.infra_failures,admission,
   scope_status:'declared',status:r.complete?'terminal':r.pending?'in_progress':r.valid>0?'partial':['failed','uncertain','unavailable','blocked'].includes(admission?.state)?'blocked_pending':'pending',
   success_rate:!r.sealed&&r.valid>0?r.sr:null,conservative_success_rate:!r.sealed&&r.planned>0&&r.valid>0&&finite(r.successes)?r.successes/r.planned:null,
   spl:metric('spl'),ne:metric('distance_to_goal'),ndtw:metric('ndtw'),condition_id:runId+':'+r.scope+':'+r.split,
   declared_coverage:{source,planned:r.planned},at:latest(es.map(e=>e.created_at)),
  };
 });
 const candidates=rawCandidates.map((c,index)=>{
  const own=results.filter(r=>r.candidate_id===c.id),comparisons=(snapshot.comparisons||[]).filter(r=>r.candidate_id===c.id);
  // Promotion is a decision fact; an active candidate or a better score is not adoption.
  const promotion=comparisons.find(p=>p.promotion===true);
  const baseline=baselineIds.has(c.id),ownTasks=tasks.filter(t=>t.candidate_id===c.id),artifact=(facts.candidate_artifacts||[]).find(a=>a.candidate_id===c.id)||{};
  return {...c,...artifact,candidate_id:c.id,parent_candidate_id:c.parent_id||null,label:c.id,
   cohort:baseline?'local_frozen_baseline':historicalBaselineIds.has(c.id)?'historical_baseline':'v2_candidate_evaluation',scored:own.some(r=>r.valid>0),formal_promotion:!!promotion,
   hypothesis:c.proposal||'',hypothesis_at:iso(c.created_at),hypothesis_author:baseline?'seed_registration':'codex',artifact_author:baseline?'seed_registration':'codex',
   updated_at:latest([c.created_at,...ownTasks.map(t=>t.updated_at)]),decision:promotion?'promoted':baseline?'frozen_baseline':c.status==='retired'?'retired':own.some(r=>r.complete)?'evaluated_pending_decision':c.status,
   decision_at:promotion?.at||null,adoption_reason:promotion?.basis||null,
   artifact_provenance:artifact.artifact_provenance||[{path:c.artifact,sha256:null}],history:events.filter(e=>ownTasks.some(t=>t.id===e.task_id)).map(e=>({...e,occurred_at:e.at})),
   per_model:own.map(r=>({scope:r.scope,model:r.model,split:r.split,planned:r.planned,valid:r.valid,successes:r.successes,sr:r.sr,infra_failures:r.infra_failures})),
   algorithm_coverage:candidateCoverage(snapshot,c.id),pipeline:pipeline?.candidates?.find(row=>row.candidate_id===c.id)||null,run_status:snapshot.run?.status,
   comparisons,ordinal:index,limitations:['仅本轮来源；父关系来自候选登记，未推断组件继承或历史成绩。'],evidence_ids:[source.path]};
 });
 const cohorts=candidates.map(c=>{const rs=results.filter(r=>r.candidate_id===c.candidate_id),ts=tasks.filter(t=>t.candidate_id===c.candidate_id);return {
  id:c.candidate_id,candidate_id:c.candidate_id,ordinal:c.ordinal,models:[...new Set(rs.map(r=>r.model))],kind:baselineIds.has(c.candidate_id)?'baseline':'candidate_evaluation',
  authored_at:c.hypothesis_at,at:c.updated_at,valid_at:latest(measured.filter(e=>e.candidate_id===c.candidate_id).map(e=>e.created_at)),planned:sum(rs,'planned'),terminal:sum(rs,'valid'),valid:sum(rs,'valid'),invalid:evaluations.filter(e=>e.candidate_id===c.candidate_id&&e.valid===false).length,skipped:ts.filter(t=>t.state==='skipped').length,provisional_valid:null,
  inflight:ts.filter(t=>t.state==='running').length,status:ts.some(t=>t.state==='running')?'evaluating':rs.length&&rs.every(r=>r.complete)?'completed':ts.some(t=>t.state==='ready')?'queued':'prepared',decision:c.decision,sources:[source]};});
 const groups=[],points=[];
 for(const r of suite_metrics){
  const configured=scopes[r.scope],expected=(r.split==='selection'?configured?.selection?.episodes:configured?.episodes)?.map(e=>e.episode_id).sort();
  const binding={run_id:runId,scope:r.scope,split:r.split,episode_ids:expected||[],baseline_id:pipeline?.baseline_id||configured?.selection?.baseline_id||null};
  const groupId=digest(binding).slice(0,20),es=resultFacts(r),ids=es.map(e=>e.episode_id).sort();
  if(!groups.some(g=>g.id===groupId))groups.push({id:groupId,label:`${r.suite} · ${r.split}`,suite:r.suite,split:r.split,condition:r.condition_id,kind:r.split==='selection'?'selection_comparison':pipeline?'dev_comparison':'development',control_id:binding.baseline_id,candidate_id:r.candidate_id,sources:[source],binding});
  const comparison=(pipeline?.comparisons||snapshot.comparisons||[]).find(c=>c.scope===r.scope&&c.model===r.model&&c.candidate_id===r.candidate_id&&(pipeline?c.split===r.split:(!c.split||c.split===r.split))),control=r.candidate_id===binding.baseline_id;
  const bound=!!expected?.length&&JSON.stringify(expected)===JSON.stringify(ids)&&expected.length===r.planned;
  const canonical=scopeCoverage(snapshot,r.candidate_id,r.scope,r.model)?.[r.split];
  const comparable=pipeline?(control?canonical?.complete===true&&canonical.comparable!==false:comparison?.complete===true&&comparison.comparable===true):(r.split==='selection'&&(control||comparison?.complete===true));
  const eligible=!r.sealed&&['dev','selection'].includes(r.split)&&r.complete===true&&r.valid===r.planned&&bound&&comparable;
  const c=candidates.find(c=>c.candidate_id===r.candidate_id);
  points.push({id:[groupId,r.candidate_id,r.model].join(':'),group_id:groupId,candidate_id:r.candidate_id,lineage_id:r.candidate_id,model:r.model,suite:r.suite,split:r.split,condition:r.condition_id,
   ordinal:control?0:c?.ordinal??null,at:r.at,time_basis:'first valid evaluation receipt timestamps; complete result available at latest receipt',control,control_id:binding.baseline_id,parent:c?.parent_candidate_id,prompt_hash:c?.prompt_hash||null,diff:c?.hypothesis,decision:c?.decision,formal_promotion:c?.formal_promotion===true,
   planned:r.planned,terminal:r.valid,valid:r.valid,invalid:0,skipped:null,metrics:{sr:r.conservative_success_rate,spl:r.spl,ne:r.ne,ndtw:r.ndtw},eligible,
   reasons:eligible?[]:[...(!pipeline&&r.split!=='selection'?['历史 DEV 仅保留描述性观察']:[]),...(!r.complete?['固定计划覆盖不完整']:[]),...(!bound?['任务集合或结果时间未完全绑定']:[]),...(!comparable?['同条件配对未完成']:[])],binding,sources:[source]});
 }
 const baselineRows=suite_metrics.filter(r=>baselineIds.has(r.candidate_id));
 const baseline_family={planned:sum(baselineRows,'planned'),terminal:sum(baselineRows,'terminal'),executed:sum(baselineRows,'completed'),valid:sum(baselineRows,'valid'),invalid:sum(baselineRows,'invalid'),failed_before_admission:null,blocked_unrun:sum(baselineRows.filter(r=>r.status==='blocked_pending'),'unrun'),explicitly_skipped:tasks.filter(t=>baselineIds.has(t.candidate_id)&&t.state==='skipped').length,blocked_pending:sum(baselineRows,'unrun'),reconciled:true,rows:baselineRows,closeout:null};
 const holdout=results.filter(r=>r.split==='holdout'),sealedHoldout=(snapshot.results||[]).filter(r=>r.split==='holdout'),holdoutConfigured=sealedHoldout.length>0||Object.values(scopes).some(s=>s.holdout?.episodes?.length>0);
 const progress={planned_b0:baseline_family.planned,b0:{completed:baseline_family.executed,admitted:baseline_family.valid},valid:sum(results,'valid'),infra_failures:sum(results,'infra_failures'),holdout:{planned:revealed?sum(holdout,'planned'):holdoutConfigured?sum(sealedHoldout,'planned'):0,completed:revealed?sum(holdout,'valid'):holdoutConfigured?null:0,admitted:revealed?sum(holdout,'valid'):holdoutConfigured?null:0,revealed,configured:holdoutConfigured,status:holdoutConfigured?'sealed':'not_configured'}};
 const current=cohorts.find(c=>c.candidate_id===latestCandidate?.id)||null;
 const promotions=candidates.filter(c=>c.formal_promotion);
 const hypotheses=candidates.filter(c=>c.parent_candidate_id&&!baselineIds.has(c.candidate_id)&&!historicalBaselineIds.has(c.candidate_id))
  .map(c=>({id:c.candidate_id,at:c.hypothesis_at,hypothesis:c.hypothesis,ordinal:c.ordinal,source}));
 const configuredComparisons=Object.entries(scopes).map(([scope,s])=>{
  const check=admissionFact(snapshot,pipeline?.baseline_id||s.selection?.baseline_id,scope,s.model);
  return {scope,suite:suite(scope),model:s.model,planned:s.selection?.episodes?.length||0,
   status:check&&['failed','uncertain','unavailable'].includes(check.state)?'unavailable':'pending',
   reason:check&&['failed','uncertain','unavailable'].includes(check.state)?check.summary||'冒烟未通过':null};
 });
 const evolution={default_split:pipeline?'dev':'selection',pipeline,current_candidate_id:currentAlgorithmId,configured_comparisons:configuredComparisons,schema:'navigation.evolution.v1',run_id:runId,phase:stage,phase_label:stageLabel,phase_source:execution.source,activity:run.status==='finished'?'completed':run.status==='cancelled'?'stopped':['paused','stopped','completed'].includes(run.status)?run.status:activeTasks.some(t=>t.state==='running')?'running':current?.status||'unknown',current,
  cohorts,hypotheses,hypothesis_count:hypotheses.length,reviewed_count:(snapshot.comparisons||[]).filter(c=>c.complete===true).length,adopted_count:promotions.length,incumbent:promotions.at(-1)?.candidate_id||run.baseline_candidate_id,
  incumbent_basis:promotions.length?'本轮显式晋级回执':'按套件保留配置指定的基线；尚无正式晋级回执',groups,points,selection_leads:(snapshot.comparisons||[]).filter(c=>c.complete===true&&finite(c.delta_sr)&&c.delta_sr>0).sort((a,b)=>b.delta_sr-a.delta_sr),gaps:[],projected_candidates:[],
  ordinal_policy:'序号是本轮候选登记顺序，不等于成功代数。',limits:['仅本轮结果；不同套件、模型、DEV 与 selection 分开展示。','第一条有效回执去重；基础设施重试不叠加计分。','不从候选活跃状态推断正式晋级。']};
 const developmentGroups=[];
 for(const scope of new Set(measured.filter(e=>e.split==='dev').map(e=>e.scope))){const es=measured.filter(e=>e.scope===scope&&e.split==='dev');developmentGroups.push({id:scope,title:scope,suite:suite(scope),kind:'navigation',condition:runId+' · DEV 固定任务',status:'completed',source,limitations:['仅本轮 DEV 任务回执；不替代 selection 配对。'],rows:es.map(e=>({row_id:String(e.id),model:e.model,arm:e.candidate_id,suite:suite(scope),status:'completed',released:(facts.workers||[]).find(w=>w.id===e.attempt_id)?.reported_task_release??null,metrics:{...e.metrics,success:e.success,ne:e.metrics?.distance_to_goal},primitive_steps:e.metrics?.steps_taken??null,usage:episodeUsage(snapshot,e.attempt_id),prompt:{sha256:candidates.find(c=>c.candidate_id===e.candidate_id)?.prompt_hash||null},verification:{model_binding_verified:e.model===scopes[e.scope]?.model},source:e}))});}
 const development={failures:activeTasks.filter(t=>['unavailable','failed','waiting_external'].includes(t.state)).map(t=>({id:t.id,kind:t.kind,scope:t.scope,candidate_id:t.candidate_id,state:t.state,failure:t.failure,blocked_reason:t.blocked_reason})),scoring_basis:'controller_dev',usage_basis:'attempt_total',snapshot_id:snapshot.snapshot_id,baseline_note:'包含本轮 DEV 任务；selection 成绩在指标页单列。',tracks:[{id:'development',label:'本轮执行任务',status:run.display_status,detail:`${tasks.filter(t=>t.state==='done').length} 已完成 / ${tasks.length} 登记任务；模型 ${modelIds.join(' / ')}`,source:source.path}],counts:{terminal_task_trials:developmentGroups.reduce((n,g)=>n+g.rows.length,0),groups_with_results:developmentGroups.length},groups:developmentGroups,in_progress:activeTasks.filter(t=>['running','ready'].includes(t.state)).map(t=>({id:t.id,title:`${t.kind} · ${t.scope}`,status:t.state,planned:(facts.task_specs||[]).find(s=>s.id===t.id)?.units_count??null,jobs:(facts.workers||[]).filter(w=>w.task_id===t.id).map(w=>({job_id:w.job_id||w.id,scheduler_status:w.state}))})),limitations:['开发任务与选择集成绩分别统计。','用量按 attempt 汇总；同一批次多任务不拆分猜测。']};
 const operations={terminal:['finished','completed','stopped','cancelled'].includes(snapshot.run?.status),availability:'available',updated_at:snapshot.observed_at||snapshot.generated_at,stale_after_seconds:180,source:source.path,summary:{state:activeTasks.some(t=>t.state==='running')?'WORKING':activeTasks.some(t=>t.state==='ready')?'READY':activeTasks.some(t=>t.state==='waiting_external')?'NEEDS_EXTERNAL':'IDLE',headline:`${stageLabel} · ${activeTasks.filter(t=>t.state==='running').length} 个登记任务执行中`,primary_cli_state:snapshot.native_controller?.active_turn_task_id||activeTasks.some(t=>['proposal','repair','development','analysis','coordination'].includes(t.kind)&&t.state==='running')?'running':(snapshot.controller_health?.connected??snapshot.conversation?.service_connected)?'idle':'unknown',controller_connected:(snapshot.controller_health?.connected??snapshot.conversation?.service_connected)===true,active_job_count:(facts.workers||[]).filter(w=>w.job_id&&!w.ended_at).length,next_action:snapshot.search?.reason||(snapshot.native_controller?.active_turn_task_id?'负责人正在处理当前轮，完成后将发布下一步安排':snapshot.native_controller?.wait?.reason)||null,next_check_at:iso(snapshot.native_controller?.next_wake_at)},incidents:[],history:[]};
 if(facts.infrastructure_operations){
  const infra=facts.infrastructure_operations;
  operations.incidents=infra.incidents||[];operations.history=infra.history||[];
  operations.summary.next_check_at=infra.summary?.next_check_at||null;
  if(operations.incidents.some(i=>i.active&&i.requires_external_action)){
   operations.summary={...operations.summary,state:'NEEDS_EXTERNAL',next_action:'核查首页列出的未解决故障及所需发布或恢复操作'};
   operations.source='reports/infrastructure-status.json + controller facts';
  }
 }
 const notes=events.slice(-40).map(e=>({at:e.at,title:[e.type,e.task_id].filter(Boolean).join(' · '),body:JSON.stringify(e.detail||{}),next_steps:[]}));
 const models=modelIds.map(model=>({model,valid:sum(results.filter(r=>r.model===model),'valid'),admitted:sum(results.filter(r=>r.model===model),'valid'),total_tokens:sum((snapshot.usage||[]).filter(u=>u.model===model),'input_tokens')+sum((snapshot.usage||[]).filter(u=>u.model===model),'output_tokens')}));
 const workers=(facts.workers||[]).map(w=>({...w,worker_id:w.id,instance_id:w.task_id,model:tasks.find(t=>t.id===w.task_id)?.model,status:w.state,terminal:!!w.ended_at,gpu_model:w.hardware,last_seen:w.ended_at||snapshot.generated_at,gpu_hours_basis:finite(w.gpu_hours)?'实测回执':'未知',scheduler_allocation_released:w.scheduler_allocation_released??null,trial_release_known:w.trial_release_known===true}));
 const demos=(facts.media||[]).map(m=>{const t=tasks.find(t=>t.id===m.task_id);return {...m,media_id:m.id,title:[m.episode_id,m.label].filter(Boolean).join(' · '),candidate_id:t?.candidate_id,model:t?.model,suite:suite(t?.scope),outcome:'观察证据',task_success:null,recording_kind:m.type==='image'?'observation_frame':'video',source_evidence:{receipt_path:m.attempt_id}};});
 return {schema_version:'self-evolution.v2/original-dashboard',...(snapshot.tree_search?{tree_search:{...snapshot.tree_search,run_status:snapshot.run?.status}}:{}),run,progress,suite_metrics,candidates,models,evolution,baseline_family,development,operations,execution,notes,workers,demos,
  integrity:null,sync:{status:'not_configured',last_synced_at:null,last_snapshot_id:null,...facts.report_sync},links:{plan:(facts.reports||[]).find(r=>r.id==='existing-plan')?.url||null,progress:facts.report_sync?.document_url||null},
  health:{collector_status:'read_only_projection'},media_status:{indexed_count:demos.length,original_video_count:demos.filter(d=>d.type==='video').length,continuous_recording_count:null,gaps:[]}};
}
