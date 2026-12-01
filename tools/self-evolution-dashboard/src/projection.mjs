import {buildEvolution,hypothesisRecords} from './evolution-projection.mjs';
import {applyClarity} from './clarity-facts.mjs';
import {baselineCandidateForSuite} from './baseline-family.mjs';
import { createHash } from 'node:crypto';
import {parseInstant} from './time.mjs';
import {resolveScoredAttempts} from './trial-validity.mjs';
import {projectUsage} from './usage.mjs';
import {buildExpenses} from './expenses.mjs';
import {buildExecutionProgress} from './execution-progress.mjs';

export const SUITES = [
  ['R2R-CE',16,8,16],['RxR-CE',8,4,8],['HM3D ObjectNav',8,4,8],
  ['HM3D-OVON',16,8,16],['GOAT',4,2,4],['MP3D-EQA',8,4,8],['G1 Sonic',16,8,16],
];
const n = v => Number.isFinite(v) && v >= 0 ? v : null;
const avg = a => a.length ? a.reduce((x,y)=>x+y,0)/a.length : null;
const pick = (o, keys) => Object.fromEntries(keys.filter(k=>o?.[k]!==undefined).map(k=>[k,o[k]]));
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const key = e => [e.model,e.candidate_id,e.suite,e.split,e.episode_id].join('|');

export function project(run,events,notes=[],sync={},health={},development=null,usageFacts={},resourceFacts=null,mediaStatus=null,options={}) {
  events=events.filter(e=>e.run_id===run.run_id);
  const revealed = run.holdout_revealed === true;
  const models = run.models || [];
  const baselineId = run.baseline_candidate_id || 'B0';
  const baselineFor = suite => baselineCandidateForSuite(run,suite);
  const eventList=[...events].sort((a,b)=>(parseInstant(a.occurred_at)-parseInstant(b.occurred_at))||a.event_id.localeCompare(b.event_id));
  const attempts=new Map(), workers=new Map(), candidates=new Map(), demos=new Map();
  for(const e of eventList){
    const p=e.payload||{};
    if(e.type==='trial_admitted'||e.type==='trial_finished'){
      if(!e.attempt_id||!e.episode_id||!models.includes(e.model))continue;
      const id=key(e)+'|'+e.attempt_id;
      const a=attempts.get(id)||{...pick(e,['model','candidate_id','generation','suite','split','episode_id','attempt_id']),admitted:false,finished:false,scored:false};
      if(p.benchmark_condition||e.benchmark_condition)a.benchmark_condition=pick(p.benchmark_condition||e.benchmark_condition,['condition_id','claim_scope','official_equivalence','runtime_version','geometry_policy']);
      if(e.type==='trial_admitted') a.admitted=true;
      else Object.assign(a,{finished:true,scored:p.scored===true,status:p.status||'unknown',success:typeof p.success==='boolean'?p.success:null,metrics:p.metrics||{},finished_at:e.occurred_at});
      attempts.set(id,a);
    }
    if(e.type==='worker_heartbeat') workers.set(p.worker_id||e.source_id,{worker_id:p.worker_id||e.source_id,model:e.model||null,last_seen:e.occurred_at,...pick(p,['status','cluster','gpu_model','gpu_hours','candidate_id','eta','instance_id']),split:e.split||null});
    if(e.type==='candidate'&&(e.split!=='holdout'||revealed)){
      const previous=candidates.get(e.candidate_id);
      const history=[...(previous?.history||[]),{event_id:e.event_id,occurred_at:e.occurred_at,decision:p.decision,provenance_kind:p.provenance_kind,comparison_id:p.comparison_id,evidence_ids:p.evidence_ids||[]}];
      const moduleBindings=[...new Map([...(previous?.module_bindings||[]),...(p.module_bindings||[])].map(x=>[x.archive_path+'|'+x.module+'|'+x.sha256,x])).values()];
      const provenance=[...new Map([...(previous?.artifact_provenance||[]),...(p.artifact_provenance||[])].map(x=>[x.path+'|'+x.sha256,x])).values()];
      const comparisons=[...new Map([...(previous?.comparisons||[]),...(p.comparison_id?[pick(p,['comparison_id','comparison_at','comparison_candidate','per_model','trials','limitations','source_archive','source_inventory'])]:[])].map(x=>[x.comparison_id,x])).values()];
      candidates.set(e.candidate_id,{...previous,candidate_id:e.candidate_id,generation:e.generation,...pick(p,['module_bindings','provenance_kind','parent_candidate_id','label','cohort','benchmark_condition','scored','formal_promotion','hypothesis','hypothesis_at','hypothesis_time_status','source_parent_label','hypothesis_author','decision','decision_at','decision_author','artifact_author','adopted_by','adoption_reason','decision_reasons','acceptance_rule','prompt','prompt_chars','prompt_bytes','prompt_tokens','prompt_hash','source_archive','source_inventory','evidence_ids','per_model','trials','limitations','usage_scope','formal_baseline_unchanged']),artifact_provenance:provenance,module_bindings:moduleBindings,comparisons,history,updated_at:e.occurred_at});
    }
    if(e.type==='demo'&&(e.split!=='holdout'||revealed)&&p.media_id){
      // An append-only media correction may replace only the same trial's asset.
      if(p.supersedes_media_id){
        const previous=demos.get(p.supersedes_media_id);
        if(typeof p.supersedes_media_id!=='string'||previous&&
          (previous.trial_id!==e.attempt_id||previous.model!==e.model||previous.candidate_id!==e.candidate_id||previous.split!==e.split))continue;
        demos.delete(p.supersedes_media_id);
      }
      demos.set(p.media_id,{media_id:p.media_id,model:e.model,candidate_id:e.candidate_id,trial_id:e.attempt_id,split:e.split,suite:e.suite,...pick(p,['title','outcome','duration_seconds','original_duration_seconds','playback_speed','edited','source_time_range','recording_kind','limitations','source_frame_count','cohort','scored','source_evidence','task_success','source_time_basis','supersedes_media_id'])});
    }
  }
  const all=[...attempts.values()];
  const {units,scored,conflicts}=resolveScoredAttempts(all);
  const integrity=options.integrityGuard?.snapshot();
  if(options.integrityGuard)for(const a of all)Object.assign(a,options.integrityGuard.runIntegrity(a.attempt_id,a.model));
  const safe = scored.filter(a=>!options.integrityGuard||a.eligible_for_self_evolution===true).filter(a=>a.split!=='holdout'||revealed);
  const usage=projectUsage(eventList,models,usageFacts,{onAccountingRows:options.onAccountingRows});
  const candidateIds=[...new Set([baselineId,...SUITES.map(([suite])=>baselineFor(suite)),...all.map(a=>a.candidate_id).filter(Boolean),...[...candidates.values()].filter(c=>c.scored!==false&&c.cohort!=='development_authoring').map(c=>c.candidate_id)])];
  const suite_metrics=[];
  for(const model of models)for(const candidate_id of candidateIds)for(const [suite,dev,selection,holdout] of SUITES)for(const [split,planned] of [['dev',dev],['selection',selection],['holdout',holdout]]){
    if(split==='holdout'&&!revealed)continue;
    const arr=safe.filter(a=>a.model===model&&a.candidate_id===candidate_id&&a.suite===suite&&a.split===split);
    const ua=[...units.values()].filter(arr=>arr[0].model===model&&arr[0].candidate_id===candidate_id&&arr[0].suite===suite&&arr[0].split===split);
    const successes=arr.filter(a=>a.success).length;
    const conditions=[...new Map(ua.flat().map(a=>[hash(a.benchmark_condition??null),a.benchmark_condition??null])).values()];
    const condition=conditions.length===1?conditions[0]:null;
    suite_metrics.push({model,candidate_id,suite,split,planned,benchmark_condition:condition,condition_ids:conditions.map(c=>c?.condition_id??null),condition_id:condition?.condition_id??null,claim_scope:condition?.claim_scope??null,official_equivalence:condition?.official_equivalence??null,condition_conflict:conditions.length>1,unbound_condition_attempts:ua.flat().filter(a=>!a.benchmark_condition).length,admitted:ua.filter(a=>a.some(x=>x.admitted)).length,completed:ua.filter(a=>a.some(x=>x.admitted&&x.finished)).length,valid:arr.length,successes:arr.length?successes:null,success_rate:arr.length?successes/arr.length:null,conservative_success_rate:arr.length?successes/planned:null,coverage:arr.length/planned,spl:avg(arr.map(a=>n(a.metrics.spl)).filter(x=>x!==null)),ne:avg(arr.map(a=>n(a.metrics.ne)).filter(x=>x!==null)),ndtw:avg(arr.map(a=>n(a.metrics.ndtw)).filter(x=>x!==null)),goat_subgoal_sr:avg(arr.map(a=>n(a.metrics.goat_subgoal_sr)).filter(x=>x!==null)),eqa_accuracy:avg(arr.map(a=>n(a.metrics.eqa_accuracy)).filter(x=>x!==null))});
  }
  for(const r of suite_metrics){r.baseline_candidate_id=baselineFor(r.suite);const b=suite_metrics.find(x=>x.model===r.model&&x.candidate_id===baselineFor(r.suite)&&x.suite===r.suite&&x.split===r.split);r.baseline_delta_pp=r.success_rate!==null&&b?.success_rate!==null&&b?.success_rate!==undefined&&hash(r.benchmark_condition)===hash(b.benchmark_condition)&&!r.condition_conflict&&!b.condition_conflict?(r.success_rate-b.success_rate)*100:null;}
  const ua=[...units.values()];const visible=ua.filter(a=>revealed||a[0].split!=='holdout');
  const stats = arr=>({admitted:arr.filter(a=>a.some(x=>x.admitted)).length,completed:arr.filter(a=>a.some(x=>x.admitted&&x.finished)).length});
  const b0=ua.filter(a=>a[0].candidate_id===baselineFor(a[0].suite)&&['dev','selection'].includes(a[0].split));
  const progress={planned_b0:114*models.length,...stats(ua),valid:safe.length,infra_failures:all.filter(a=>a.finished&&a.status==='infra_failed').length,not_run:Math.max(0,114*models.length-stats(b0).admitted),b0:{planned:114*models.length,...stats(b0)},holdout:{planned:76*models.length*3,...stats(ua.filter(a=>a[0].split==='holdout')),revealed}};
  const modelRows=models.map(model=>{const arr=safe.filter(a=>a.model===model);return{model,...stats(visible.filter(a=>a[0].model===model)),valid:arr.length,success_rate:null,baseline_delta_pp:null,total_tokens:usage.by_model.find(u=>u.model===model)?.known_total_tokens??null,note:'分 suite / candidate 比较；不混合异质任务成功率'};});
  const safeNotes=(Array.isArray(notes)?notes:notes.notes||[]).filter(x=>x.split!=='holdout'||revealed).map(x=>pick(x,['at','title','body','next_steps']));
  for(const worker of resourceFacts?.workers||[])workers.set(worker.worker_id,worker);
  const report={schema_version:1,...(integrity?{integrity}:{}),generator_version:'0.4.0',source_manifest:{plan_sha256:run.plan_sha256,source_sha256:run.source_manifest_sha256??null,events_count:eventList.length,ledger_hash:hash(eventList),development_snapshot_id:development?.snapshot_id??null,resource_facts_id:resourceFacts?.facts_id??null,usage_facts_id:usage.facts_id??null,usage_accounting_version:usage.accounting_version??null},run:pick(run,['run_id','t0','deadline','status','phase','stage_id','tracks','models','limits','monitoring','dashboard','baseline_candidate_id','baseline_candidates_by_suite','benchmark_condition']),progress,execution:buildExecutionProgress(run,progress),usage,development,models:modelRows,suite_metrics,workers:[...workers.values()],resources:resourceFacts?{...resourceFacts.summary,facts_id:resourceFacts.facts_id,accounting_version:resourceFacts.accounting_version}:null,receipt_bridge:resourceFacts?.receipt_bridge??null,media_status:mediaStatus,candidates:[...candidates.values()],demos:[...demos.values()],notes:safeNotes,sync:pick(sync,['status','last_synced_at','last_snapshot_id','document_url','error']),health:{...health,ambiguous_scored_units:conflicts,holdout_masked:!revealed},links:{plan:'https://example.feishu.cn/wiki/XmNdw6RS6ihImmkgCy4cb08FnWh',progress:'https://example.feishu.cn/wiki/PJlywwEU3iya2YkIDBfcdd4QnXc'}};
  if(options.integrityGuard){report.experiment_run_integrity=all.filter(a=>revealed||a.split!=='holdout').map(a=>({attempt_id:a.attempt_id,integrity_required:a.integrity_required,integrity_exemption:a.integrity_exemption,integrity_epoch_ids:a.integrity_epoch_ids,integrity_state_at_execution:a.integrity_state_at_execution,integrity_state:a.integrity_state,eligible_for_science:a.eligible_for_science,eligible_for_self_evolution:a.eligible_for_self_evolution}));report.integrity.aggregation_policy='eligible_for_self_evolution = true';}
  report.operations=options.operations;
  report.baseline_family=applyClarity(suite_metrics,progress,options.clarityFacts);
  if(options.evolutionSources){const facts=options.evolutionSources.read(run);report.evolution=buildEvolution({run,events,candidates:report.candidates,facts,ordinals:options.evolutionSources.ordinals(run,hypothesisRecords(facts,report.candidates)),integrityGuard:options.integrityGuard,operations:report.operations});report.candidates.push(...report.evolution.projected_candidates);delete report.evolution.projected_candidates;}
  report.expenses=buildExpenses(report,{asOf:report.resources?.observed_at||undefined});
  report.source_manifest.expenses_version=report.expenses.version;
  report.source_manifest.expenses_catalog_sha256=report.expenses.catalog_sha256;
  return {...report,snapshot_id:'snapshot-'+hash(JSON.parse(JSON.stringify(report,(key,value)=>['generated_at','scanned_at'].includes(key)?undefined:value))).slice(0,20),generated_at:new Date().toISOString()};
}
