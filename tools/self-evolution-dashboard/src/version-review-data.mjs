import {entriesOf,modelRows,safeText} from './lineage-data.mjs';
export function signature(c){return {parent:c?.parent_candidate_id??null,prompt:c?.prompt_hash??null,condition:c?.benchmark_condition??null,modules:entriesOf(c?.module_bindings,['module']).map(e=>[e.value?.module??null,e.value?.sha256??null])};}
const stable=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
export function narrativeState(c,overlay){const entry=overlay[c?.candidate_id];return {entry,stale:!!entry&&(stable(signature(c))!==stable(entry.signature)||entry.sources.some(s=>(c.artifact_provenance||[]).some(a=>a.path===s.path&&a.sha256&&a.sha256!==s.sha256)))};}
const validNumber=v=>typeof v==='number'&&Number.isFinite(v);
function pairedRow(b,p,meta,eligible,reason){const bn=b?.valid??b?.trials,pn=p?.valid??p?.trials;const comparable=eligible&&bn>0&&pn>0&&validNumber(b?.successes)&&validNumber(p?.successes);
 return {...meta,baseline:b,candidate:p,bn,pn,comparable,reason:comparable?null:reason,delta:comparable?100*(p.successes/pn-b.successes/bn):null};}
export function reviewComparisons(c,snapshot,overlay){
 if(snapshot?.controller_schema==='self-evolution.v2')return (snapshot.comparisons||[]).filter(r=>r.candidate_id===c.candidate_id).map(comp=>{
  const rows=snapshot.suite_metrics||[],p=rows.find(r=>r.candidate_id===c.candidate_id&&r.scope===comp.scope&&r.model===comp.model&&r.split==='selection'),b=rows.find(r=>r.candidate_id===comp.baseline_id&&r.scope===comp.scope&&r.model===comp.model&&r.split==='selection');
  return pairedRow(b,p,{model:comp.model,suite:p?.suite||comp.scope,split:'selection',control:comp.baseline_id,source:'controller 固定 selection 配对投影'},comp.complete===true&&comp.valid_pairs===comp.planned_pairs,'固定任务配对尚未完整，保留实际覆盖，不计算提升');
 });
 const state=narrativeState(c,overlay);if(!state.entry||state.stale)return [];
 const id=c.candidate_id;
 if(state.entry.comparison_scopes)return state.entry.comparison_scopes.flatMap(({suite,control,binding_source,split,condition,same_condition})=>{
  const source=state.entry.sources.find(s=>s.path===binding_source);
  const binding=(c.artifact_provenance||[]).some(s=>s.path===source?.path&&s.sha256===source?.sha256);
  return ['qwen3.8-flash','deepseek-v4.1-flash'].map(model=>{const rows=snapshot?.suite_metrics||[],p=rows.find(r=>r.candidate_id===id&&r.suite===suite&&r.split===split&&r.model===model),b=rows.find(r=>r.candidate_id===control&&r.suite===suite&&r.split===split&&r.model===model);
   const same=binding&&same_condition===true&&split!=='holdout'&&p?.condition_id===condition&&p.condition_id===b?.condition_id&&!p.condition_conflict&&!b.condition_conflict&&!p.unbound_condition_attempts&&!b.unbound_condition_attempts&&p.planned===b.planned&&p.valid===p.planned&&b.valid===b.planned;
   return pairedRow(b,p,{model,suite,split,control,source:source?.path},same,!binding?'冻结绑定已变化，等待重新核验':!p?.valid?'该范围尚无有效执行结果':p?.valid!==p?.planned||b?.valid!==b?.planned?'完整配对覆盖尚未成立；无效/未执行仍保留在原分母':'条件或覆盖不可直接比较');
  });
 });
 const policy={ 'P1-progress':['B0','R2R-CE','首个 DEV · 未计分开发观察'], 'P2-route-recovery':['B0','R2R-CE','前两个 DEV · 未计分开发观察'], 'P4-terminal-only':['B0-local-v1','R2R-CE','DEV8 · 终止段消融观察'], 'P3-execution-terminal':['B0-local-v1','R2R-CE','DEV8 · 未计分开发观察'], 'M1-measured-action-feedback':['B0-local-objectnav-v1','HM3D ObjectNav','DEV8 · 未计分模块对照'], 'M2-keyframes-dev4-v2':['B0-M2-dev4-control-v1','HM3D ObjectNav','首四 DEV · 新条件诊断'] }[id];
 if(!policy)return [];
 return modelRows(c.per_model).filter(r=>r.value?.baseline&&r.value?.candidate).map(r=>{const p=r.value,complete=(p.baseline.valid??p.baseline.trials)===(p.candidate.valid??p.candidate.trials)&&(p.baseline.finished??p.baseline.trials)===p.baseline.trials&&(p.candidate.finished??p.candidate.trials)===p.candidate.trials;
 const diagnostic=id.startsWith('M2'),confounded=p.provider_or_stream_confounded_valid_pairs>0;
 return pairedRow(p.baseline,p.candidate,{model:r.model,suite:policy[1],split:policy[2],control:policy[0],source:(c.comparisons||[]).at(-1)?.comparison_id},complete&&!diagnostic&&!confounded,diagnostic?'观察条件不同；仅列诊断两臂实测，不计算同条件收益':confounded?'服务/流错误混杂；只列实测，不归因算法收益':'配对执行尚未完整');});
}
export function actualMeasurements(c,snapshot){return (snapshot?.suite_metrics||[]).filter(r=>r.candidate_id===c.candidate_id&&r.split!=='holdout'&&(r.declared_coverage||r.executed>0||r.failed_before_admission>0));}
export function fallbackNarrative(c){const modules=entriesOf(c?.module_bindings,['module']).map(e=>safeText(e.value?.module)).filter(Boolean);return {title:safeText(c?.label,c?.candidate_id||'待核验版本'),concept:c?.hypothesis?safeText(c.hypothesis):'该记录没有提供独立算法假设；当前只能核对已登记的模块、执行范围和决定。',problem:'此为源记录摘要，尚未完成逐项代码审阅；不能据此推断实现或收益。',parent_diff:c?.parent_candidate_id?`原始父节点为 ${safeText(c.parent_candidate_id)}。提示词${c.prompt_hash?'已有哈希绑定':'尚无独立绑定'}；已登记模块：${modules.join('、')||'未提供'}。需要匹配源码后才能确认改动。`:'源记录没有父节点；作为独立根展示。',flow:['读取已声明任务与条件','按登记模块执行；内部决策流程待源码核验','记录实际终态与覆盖','以外部回执判断结果，不推断缺失收益']};}
