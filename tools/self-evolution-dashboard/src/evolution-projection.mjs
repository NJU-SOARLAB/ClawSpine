import {modernTrends} from './modern-trends.mjs';
import {buildModernLineage} from './modern-lineage.mjs';
import {createHash} from 'node:crypto';
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const finite=v=>typeof v==='number'&&Number.isFinite(v);
const num=(...values)=>values.find(finite)??null;
const instant=v=>Number.isFinite(Date.parse(v));
const stamp=(...v)=>v.filter(instant).sort((a,b)=>Date.parse(a)-Date.parse(b)).at(-1)||null;
const mean=(a,key)=>a.length&&a.every(x=>finite(x.payload?.metrics?.[key]))?a.reduce((s,x)=>s+x.payload.metrics[key],0)/a.length:null;
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const equal=(a,b)=>JSON.stringify(canonical(a))===JSON.stringify(canonical(b));
export const STAGE_LABELS={preflight:'准入与开发准备',baseline:'双模型本地基线',evolution:'假设迭代与对照',compression:'消融与冻结',holdout:'封存集评测','final-report':'审计与交付'};
export function hypothesisRecords(facts,candidates){
 return facts.groups.flatMap(g=>{const h=g.files.hypothesis,f=g.files['freeze-receipt'];if(!h)return [];const d=h.data,id=d.candidate_id||d.candidate||(g.modern?d.cohort_id:null);if(typeof id!=='string')return [];const c=candidates.find(c=>c.candidate_id===id);return [{id,at:d.at||f?.data.at||c?.hypothesis_at||c?.history?.[0]?.occurred_at||null,source:h.source,parent:d.parent||f?.data.parent_candidate_id||null,prompt_hash:d.prompt_sha256||f?.data.prompt_sha256||c?.prompt_hash||null,hypothesis:g.modern?'冻结 cohort 假设；按语义签名展示版本':d.hypothesis||d.motivation||'',change:g.modern?'只读冻结组件身份投影':d.single_change||d.change||d.changed||'',directory:g.directory}];});
}
function sourceRows(g,...keys){return keys.map(k=>g.files[k]?.source).filter(Boolean);}
function armMetrics(a){const planned=num(a.planned,a.assigned);return {sr:planned>0&&num(a.verified_successes,a.success_count_fixed_denominator)!==null?num(a.verified_successes,a.success_count_fixed_denominator)/planned:null,spl:num(a.mean_spl_complete),ndtw:num(a.mean_ndtw_complete,a.mean_ndtw_all8,a.full_eight_case_mean_ndtw),ne:null};}
function boundArms(row,d){
 const entries=Object.entries(row.arms||{});if(entries.length!==2)return null;
 const explicit=d.arm_bindings||{};
 const control=entries.find(([k])=>explicit[k]===d.baseline||k===d.baseline||['B0','base','control','baseline'].includes(k));
 if(!control)return null;const candidate=entries.find(x=>x!==control);return [[control[0],control[1],d.baseline],[candidate[0],candidate[1],d.candidate]];
}
function comparisonEvents(terminal,d,g,cid,model){
 let es=terminal.filter(e=>e.candidate_id===cid&&e.model===model&&e.suite===d.suite&&e.split===d.split&&Date.parse(e.occurred_at)<=Date.parse(d.at));
 const bindings=d.trial_bindings?.filter(x=>x.candidate_id===cid&&x.model===model);
 if(bindings?.length){const ids=new Set(bindings.map(x=>x.attempt_id));return es.filter(e=>ids.has(e.attempt_id));}
 // Legacy public receipts have unique control IDs. A candidate may have repeated
 // deployments: evidence namespace scopes only when the published path proves it.
 if(cid===d.candidate){const namespace='/habitat/'+g.directory.split('/').at(-1)+'/';const scoped=es.filter(e=>e.payload?.evidence_path?.includes(namespace));if(scoped.length)es=scoped;}
 return es;
}
export function buildEvolution({run,events,candidates,facts,ordinals={},integrityGuard=null,operations=null}){
 if(facts.run_id!==run.run_id)facts={groups:[],issues:[{issue:'旧运行来源已隔离'}],run_id:run.run_id};
 facts={...facts,groups:facts.groups.filter(g=>run.holdout_revealed===true||!Object.values(g.files).some(x=>x.data.split==='holdout'||x.data.selection?.cohort==='holdout'||x.data.cohort==='holdout'))};
 const modern=buildModernLineage(facts,candidates,run);
 const hypotheses=hypothesisRecords(facts,candidates),points=[],groups=[],cohorts=[],gaps=[...facts.issues],additions=[];
 const findHyp=c=>hypotheses.find(h=>h.id===c?.candidate_id)||hypotheses.find(h=>h.prompt_hash&&h.prompt_hash===c?.prompt_hash&&h.prompt_hash!==candidates.find(x=>x.candidate_id===run.baseline_candidate_id)?.prompt_hash);
 const ordinal=c=>ordinals[findHyp(c)?.id]?.ordinal??null;
 const visibleEvents=events.filter(e=>e.run_id===run.run_id&&(e.split!=='holdout'||run.holdout_revealed===true));
 const terminal=visibleEvents.filter(e=>e.type==='trial_finished'),admitted=new Set(visibleEvents.filter(e=>e.type==='trial_admitted').map(e=>e.attempt_id));
 for(const g of facts.groups){
  const {files:f}=g,comp=f['completed-comparison'],freeze=f['freeze-receipt'];
  if(comp&&freeze){const d=comp.data,fr=freeze.data;if(d.split==='holdout'&&!run.holdout_revealed)continue;
   if(d.suite&&d.candidate&&d.baseline&&Array.isArray(d.per_model)){
    const condition=d.condition?.condition_id||'条件未绑定',c=candidates.find(c=>c.candidate_id===d.candidate),b=candidates.find(c=>c.candidate_id===d.baseline);
    const controls=d.per_model.flatMap(row=>comparisonEvents(terminal,d,g,d.baseline,row.model)).map(e=>({model:e.model,episode:e.episode_id,configuration:e.payload.configuration_sha256||null,receipt:e.payload.receipt_sha256,attempt_id:e.attempt_id})).sort((a,b)=>(a.model+'|'+a.episode).localeCompare(b.model+'|'+b.episode));
    // Equal actual frozen control configurations + verified prompt-only deployment
    // prove equal task/evaluator/observation/budget. Never use a condition label alone.
    const comparableScope={suite:d.suite,split:d.split,condition:d.condition,controls};
    const id=hash(canonical(comparableScope)).slice(0,18),comparisonId=hash(comp.source.path).slice(0,12);
    const binding={comparable_scope_sha256:hash(canonical(comparableScope)),equivalence_basis:'exact original control receipt/configuration/task/model bindings + verified common deployment; different fresh controls isolated unless separately verified',cohort_sha256:fr.cohort_sha256||null,condition_sha256:fr.condition_sha256||null,candidate_sha256:fr.candidate_sha256||null,batch_sha256:fr.batch?.batch_sha256||null,comparison_path:comp.source.path,inputs:d.input_sha256||null};
    const existing=groups.find(x=>x.id===id);if(existing){existing.candidate_ids.push(d.candidate);existing.sources.push(...sourceRows(g,'freeze-receipt','completed-comparison'));}else groups.push({id,label:`${d.suite} · ${d.split} · ${condition}`,suite:d.suite,split:d.split,condition,kind:'selection_comparison',binding,sources:sourceRows(g,'freeze-receipt','completed-comparison'),control_id:d.baseline,candidate_id:d.candidate,candidate_ids:[d.candidate]});
    for(const row of d.per_model){const arms=boundArms(row,d);if(!arms){gaps.push({path:comp.source.path,issue:'unsupported arm structure'});continue;}
     const eligiblePair=row.complete===true&&row.valid_pairs===arms[0][1].planned&&arms.every(([,a])=>a.planned>0&&a.valid===a.planned&&a.finished===a.planned);
     const scoped=arms.map(([arm,a,cid])=>({arm,a,cid,es:comparisonEvents(terminal,d,g,cid,row.model)}));
     const taskMatch=equal(scoped[0].es.map(e=>e.episode_id).sort(),scoped[1].es.map(e=>e.episode_id).sort());
     for(const {a,cid,es} of scoped){const cand=cid===d.baseline?b:c,control=cid===d.baseline,metrics=armMetrics(a),issues=[];
      if(!eligiblePair)issues.push('配对覆盖不完整');if(!fr.cohort_sha256||!fr.batch?.batch_sha256||!equal(fr.condition,d.condition))issues.push('冻结比较绑定不完整');
      if(!(fr.deployment_equal_B0===true||fr.source_deployment_equal_to_B0===true||(fr.candidate_bytes_changed===false&&fr.trial_configurations_verified===d.planned_per_arm)))issues.push('共同执行 / 配置绑定未验证');
      if(!taskMatch)issues.push('原任务集合不一致');
      if(es.length!==a.planned||new Set(es.map(e=>e.episode_id)).size!==a.planned)issues.push('固定分母与唯一事件覆盖不一致');
      if(!es.every(e=>admitted.has(e.attempt_id)&&e.payload.scored===true&&['completed','timed_out'].includes(e.payload.status)&&typeof e.payload.success==='boolean'&&e.payload.released===true&&!!e.payload.receipt_sha256&&equal(e.payload.benchmark_condition,d.condition)))issues.push('准入 / 终态 / 释放 / 条件证据不全');
      if(es.some(e=>integrityGuard&&integrityGuard.runIntegrity(e.attempt_id,e.model).eligible_for_self_evolution!==true))issues.push('完整性策略不允许参与演进');
      const observed=es.reduce((s,e)=>s+Number(e.payload.success===true),0);if(observed!==a.verified_successes)issues.push('成功数与回执不一致');
      for(const key of ['spl','ndtw']){const value=mean(es,key);if(metrics[key]!==null&&value!==null&&Math.abs(value-metrics[key])>1e-9)issues.push(`${key} 与回执不一致`);if(metrics[key]===null)metrics[key]=value;}
      metrics.ne=mean(es,'ne');
      const at=control?stamp(...es.map(e=>e.occurred_at),fr.at):stamp(d.at,...es.map(e=>e.occurred_at));if(!at)issues.push('结果可用时间缺失');
      points.push({id:`${id}:${comparisonId}:${row.model}:${cid}`,group_id:id,candidate_id:cid,lineage_id:cid,model:row.model,suite:d.suite,split:d.split,condition,ordinal:control?0:ordinal(cand),hypothesis_id:findHyp(cand)?.id||null,control,control_id:d.baseline,parent:cand?.parent_candidate_id||null,prompt_hash:cand?.prompt_hash||fr.prompt?.sha256||null,diff:findHyp(cand)?.change||cand?.hypothesis||null,decision:cand?.decision||d.conclusion||null,formal_promotion:false,adoption_at:cand?.formal_promotion===true?cand?.decision_at||null:null,at,time_basis:control?'complete terminal events + frozen comparison scope available':'verified comparison availability (not creation/mtime)',planned:a.planned,terminal:a.finished,valid:a.valid,invalid:a.finished-a.valid,skipped:null,metrics,eligible:issues.length===0,reasons:issues,source_kind:'frozen_selection',sources:sourceRows(g,'freeze-receipt','completed-comparison'),binding});
     }
    }
   }else gaps.push({path:comp.source.path,issue:'开发 / 未完全绑定比较保留为独立记录，不接入选择集前沿',candidate_id:comp.data.candidate||freeze.data.candidate_id,status:comp.data.decision||comp.data.conclusion||'diagnostic',at:comp.data.at});
  }
  const plan=f['comparison-plan'],live=f['live-comparison'],material=f.materialization;
  if(plan?.data.schema==='navigation.prospective-paired-plan.v1'){
   const p=plan.data,lc=live?.data,compact=f['compact-observation'],h=f.hypothesis?.data,decision=f['final-decision'];if(p.selection?.cohort==='holdout'&&!run.holdout_revealed)continue;
   const bindingEntry=Object.entries(p.prompt_bindings||{}).find(([key])=>key!=='B0'),promptHash=bindingEntry?.[1]?.sha256,candidate=h?.candidate_id||hypotheses.find(x=>x.prompt_hash===promptHash)?.id||candidates.find(x=>x.prompt_hash===promptHash)?.candidate_id||p.cohort_id;
   const c=candidates.find(x=>x.candidate_id===candidate),authored=hypotheses.find(x=>x.id===candidate),strictAt=lc?.at||null,compactNew=compact&&Date.parse(compact.data.at)>Date.parse(strictAt||0),observed=compactNew?compact.data:lc||{},finished=num(observed.finished),valid=num(lc?.valid),planned=p.planned;
   const status=decision&&Date.parse(decision.data.at)>=Date.parse(strictAt||0)?'reviewed':lc?.complete_matched_coverage?'analysis':finished>0?'evaluating':material?'queued':'prepared';
   const cohort={authored_at:h?.at||f['freeze-receipt']?.data.at||p.at,directory:g.directory,id:p.cohort_id,candidate_id:candidate,ordinal:ordinals[candidate]?.ordinal??ordinal(c),kind:'development',models:p.models||[],planned,terminal:finished,valid,valid_at:strictAt,provisional_valid:compactNew?num(compact.data.provisionally_valid):null,invalid:lc?lc.finished-lc.valid:null,skipped:num(observed.skipped,observed.skipped_this_round),inflight:finished===planned?0:num(observed.status_counts?.in_progress),remaining:finite(finished)?planned-finished:null,at:stamp(live?.data.at,compact?.data.at,decision?.data.at,f.checkpoint?.data.at,h?.at,p.at),status,decision:decision?.data.decision||lc?.decision||null,prompt_hash:promptHash,control_id:material?.data.arms?.find(a=>a.arm==='control')?.candidate_id||'B0 fresh control',sources:sourceRows(g,'comparison-plan','materialization','live-comparison','compact-observation','final-decision'),binding:{plan_sha256:plan.source.sha256,schedule_sha256:material?.data.schedule_sha256||null,task_budgets:p.task_budgets||null}};
   cohorts.push(cohort);
   if(!c)additions.push({candidate_id:candidate,parent_candidate_id:h?.parent||authored?.parent||null,label:candidate,cohort:'development_authoring',scored:false,formal_promotion:false,hypothesis_author:'codex',artifact_author:'codex',hypothesis:h?.hypothesis||p.hypothesis,decision:cohort.decision||status,hypothesis_at:h?.at||p.at,updated_at:cohort.at,prompt_hash:promptHash,per_model:lc?.per_model||{},artifact_provenance:cohort.sources,limitations:['只读公共比较投影；开发队列不替代正式基线，也不推断正式晋级。'],history:[]});
   const id=hash([p.cohort_id,cohort.binding]).slice(0,18);groups.push({id,label:`${p.selection?.suite||'DEV'} · ${p.selection?.cohort||'dev'} · ${p.cohort_id}`,suite:({r2r_ce:'R2R-CE'})[p.selection?.suite]||p.selection?.suite||'未知套件',split:p.selection?.cohort||'dev',condition:p.cohort_id,kind:'development',binding:cohort.binding,sources:cohort.sources,control_id:cohort.control_id,candidate_id:candidate});
   for(const [model,row] of Object.entries(lc?.per_model||{}))for(const [arm,a]of Object.entries(row.arms||{})){
    points.push({id:`${id}:${model}:${arm}`,group_id:id,candidate_id:arm==='control'?cohort.control_id:candidate,lineage_id:arm==='control'?run.baseline_candidate_id:candidate,model,suite:groups.at(-1).suite,split:groups.at(-1).split,condition:p.cohort_id,ordinal:arm==='control'?0:cohort.ordinal,control:arm==='control',control_id:cohort.control_id,parent:h?.parent||c?.parent_candidate_id||null,prompt_hash:arm==='control'?p.prompt_bindings?.B0?.sha256:promptHash,diff:h?.single_change||p.hypothesis,decision:cohort.decision,formal_promotion:false,at:strictAt,time_basis:'dated live comparison; partial aggregate never backdated',planned:a.assigned,terminal:a.finished,valid:a.valid,invalid:a.finished-a.valid,skipped:null,metrics:armMetrics(a),eligible:false,reasons:[lc?.complete_matched_coverage?'独立 DEV / 诊断条件，未获选择集前沿资格':'配对覆盖不完整',...(a.provider_confounded?['存在 provider / context 混杂']:[])],source_kind:'development',sources:cohort.sources,binding:cohort.binding});
   }
  }
 }
 const integrated=facts.integrated_benchmark||{groups:[],points:[],gaps:[]};
 groups.push(...integrated.groups);points.push(...integrated.points);gaps.push(...integrated.gaps);
 cohorts.push(...modern.cohorts);additions.push(...modern.versions);
 const modernMetrics=modernTrends(modern);groups.push(...modernMetrics.groups);points.push(...modernMetrics.points);
 for(const h of hypotheses)if(!modern.cohorts.some(c=>c.directory===h.directory)&&!cohorts.some(c=>c.candidate_id===h.id)){const g=facts.groups.find(g=>g.directory===h.directory),decision=g?.files.decision;cohorts.push({id:h.id,candidate_id:h.id,ordinal:ordinals[h.id]?.ordinal??null,directory:h.directory,authored_at:h.at,at:stamp(h.at,decision?.data.at),status:decision?'reviewed':'prepared',kind:'hypothesis',models:g?.files.hypothesis?.data.models||run.models||[],planned:num(g?.files.hypothesis?.data.planned),terminal:null,valid:null,invalid:null,skipped:null,inflight:null,provisional_valid:null,decision:decision?.data.decision||null,sources:[h.source,...(decision?[decision.source]:[])]});}
 const allCandidates=[...candidates,...additions];const promoted=allCandidates.filter(c=>c.formal_promotion===true&&c.adopted_by&&instant(c.decision_at)&&facts.groups.some(g=>Object.values(g.files).some(f=>c.evidence_ids?.includes(f.source.path)&&c.artifact_provenance?.some(p=>p.path===f.source.path&&p.sha256===f.source.sha256)&&(f.data.candidate_id||f.data.candidate)===c.candidate_id&&(f.data.formal_promotion===true||f.data.H_E_promotion===true)&&f.data.at===c.decision_at))).sort((a,b)=>Date.parse(a.decision_at)-Date.parse(b.decision_at)||a.candidate_id.localeCompare(b.candidate_id));
 const officialPromotions=[...promoted.map(c=>({candidate_id:c.candidate_id,at:c.decision_at,scope:'legacy_explicit_adoption',sources:c.artifact_provenance})),...modern.promotions].sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));modern.official_promotions=officialPromotions;modern.official_incumbent=officialPromotions.at(-1)?.candidate_id||run.baseline_candidate_id||null;
 const phase=Object.hasOwn(STAGE_LABELS,run.stage_id)?run.stage_id:null;
 const sorted=cohorts.sort((a,b)=>(Date.parse(b.authored_at)||0)-(Date.parse(a.authored_at)||0)||a.id.localeCompare(b.id));
 const lp=facts.live_plan?.data,planMatches=lp?.run?.stage_id===phase&&lp?.run?.run_id===run.run_id;
 const latest=(planMatches&&Date.parse(lp.checkpoint_at)>=Date.parse(sorted[0]?.authored_at||0)?sorted.find(c=>lp.checkpoint_path?.startsWith(c.directory+'/')):null)||sorted[0]||null;
 const opsFresh=operations?.availability==='available'&&Date.now()-Date.parse(operations.updated_at)<(operations.stale_after_seconds||180)*1000;
 const phaseBoundCurrent=phase==='evolution'?latest:phase==='compression'&&latest&&facts.groups.find(g=>g.directory===latest.directory)?.files.checkpoint?.data.stage_id==='compression'?latest:null;
 const stageActivity=phaseBoundCurrent?.status||'unknown';
 const activity=['paused','completed','stopped'].includes(run.status)?run.status:opsFresh&&operations?.summary?.state==='NEEDS_EXTERNAL'?'blocked':opsFresh&&operations?.summary?.state==='RECOVERING'?'recovering':stageActivity==='reviewed'&&opsFresh&&operations?.summary?.state==='READY'?'next_proposal':stageActivity==='unknown'&&opsFresh&&operations?.summary?.primary_cli_state==='running'?'running':stageActivity||'unknown';
 // Same actual baseline observations recur in comparison receipts; show them once at earliest verified scope availability.
 const unique=new Map();for(const p of points){const key=p.control?hash([p.group_id,p.model,p.candidate_id,p.metrics,p.planned,p.eligible,p.reasons]):p.id;const prior=unique.get(key);if(!prior||Date.parse(p.at)<Date.parse(prior.at))unique.set(key,p);}
 return {schema:'navigation.evolution.v1',lineage:modern,version_count:modern.counts.versions,run_id:run.run_id,phase,phase_label:STAGE_LABELS[phase]||'阶段待核验',phase_source:'run.json.stage_id',live_plan:planMatches?{at:lp.generated_at,source:facts.live_plan.source,next_action:lp.next_action,checkpoint_path:lp.checkpoint_path}:null,source_conflict:!!lp&&!planMatches,activity,current:phaseBoundCurrent,last_evolution_result:phase!=='evolution'?latest:null,cohorts,hypotheses:hypotheses.map(h=>({...h,ordinal:ordinals[h.id]?.ordinal??null})),hypothesis_count:hypotheses.length,reviewed_count:hypotheses.filter(h=>{const f=facts.groups.find(g=>g.directory===h.directory)?.files;const d=f?.['final-decision']?.data||f?.decision?.data;return !!d&&instant(d.at)&&typeof (d.decision||d.candidate_decision)==='string'&&!/pending|prepared|frozen|unresolved/.test(d.decision||d.candidate_decision);}).length,adopted_count:promoted.length+modern.promotions.length,incumbent:modern.official_incumbent,incumbent_basis:promoted.length+modern.promotions.length?'explicit adoption receipt':'无已验证正式晋级；保留原基线',groups,points:[...unique.values()],gaps,projected_candidates:additions,ordinal_policy:'首次按已公开假设 / 冻结证据时间排序；登记后不重排，晚发现记录追加。0 为对应条件下的对照，不是科学代数。',limits:['本实验同条件观测前沿，不是世界 SOTA。','每个比较绑定独立；未比较的新条件不延续旧前沿。','结果时间来自已完成回执或比较可用时间；缺失不以文件 mtime 或当前时间替代。']};
}
