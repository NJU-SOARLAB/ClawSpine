import {tokenMillions} from './token-format.mjs';
import React,{useState,useEffect,useMemo,useCallback} from 'react';
import LineageFlow from './lineage-flow.jsx';
import TreeSearchPane from './tree-search-pane.jsx';
import {AlgorithmCoverageTable} from './algorithm-coverage.jsx';
import {useTreeFullscreen} from './tree-fullscreen.jsx';
import initialReviews from '../review/lineage-narratives.json';
import VersionReview from './version-review.jsx';
import {layoutForest,lineageView} from './lineage-tree.mjs';
import {entriesOf, modelRows, isRecord, safeText, formatNumber as num, formatPercent as pct} from './lineage-data.mjs';

const nodeKindLabels={baseline:'基线 / 技术变体',hypothesis:'导航提示词 / 模块假设',diagnostic:'适配 / 条件诊断'};
const roleText={champion:'◆ 当前最佳',frontier:'↗ 探索前沿','frontier-history':'↗ 停止时前沿',promoted:'★ 正式晋级',incumbent:'● 当前正式基线', 'local-lead':'◆ 局部领先 / 探索性',inherited:'↳ 沿用来源',current:'○ 当前验证版本',unknown:'? 祖先未知'};
const decisions={exploratory_keep_for_broader_validation:'探索保留 · 尚待更广验证',VLN_selection_mixed_unpromoted:'选择集结果混合 · 未晋级',measured_unscored_mission_complete:'已测量 · 未计分适配',retain_for_full_original_supplemental_condition_evaluation:'保留补充条件 · 非基线替代',not_adopted_diagnostic_criteria_unmet:'未采纳 · 诊断标准未满足',complete_separate_condition_measurement_no_primary_baseline_replacement:'补充测量完成 · 不替代基线',not_admitted_missing_model_visible_memory_tools:'未准入 · 模型可见工具缺失',not_admitted_actor_memory_transport_failed:'未准入 · 记忆传输失败',development_control:'开发对照根节点',retain_unpromoted_not_adopted:'保留假设 · 未晋级 / 未采纳',rejected:'已拒绝 · 未晋级',evaluated_pending_decision:'已比较 · 等待决定',frozen_baseline:'本地基线已冻结 · 非 H/E 晋级',frozen_pending_development:'已冻结假设 · 等待开发对照'};
const labels={complete_matched_coverage:'完整配对覆盖',per_model:'各模型要求',strict_improvement:'严格改进要求',decision:'决定规则',admitted:'已准入 admitted',released:'已释放 released',native_status:'Native 状态 native_status',body_status:'执行状态 body_status',primitive_steps:'基础动作 primitive_steps',ANSWER_actions:'回答动作 ANSWER_actions',answer_accuracy:'回答准确率 answer_accuracy',distance_to_goal:'到目标距离 distance_to_goal',geodesic_available:'测地距离可用 geodesic_available',bindings_verified:'绑定已核验 bindings_verified',native_requests:'Native 请求 native_requests',known_native_tokens:'已知 Native tokens known_native_tokens',unknown_usage_requests:'usage 未知请求 unknown_usage_requests'};
const decisionText=value=>typeof value==='string'?(Object.hasOwn(decisions,value)?decisions[value]:value):safeText(value,'待验证');

// All structured event fields use the same renderer. Explicit false/0/null and
// unknown future fields are preserved; nested objects never become React children.
export function StructuredValue({value, depth=0, ancestors=[]}){
  if(value===undefined||value===null)return <span className="subtle">未知 / 未记录</span>;
  if(typeof value!=='object')return <span style={{overflowWrap:'anywhere'}}>{String(value)}</span>;
  if(ancestors.includes(value))return <span className="subtle">[循环引用；非 JSON 记录]</span>;
  if(depth>=12)return <span style={{overflowWrap:'anywhere'}}>{safeText(value)}</span>;
  const next=[...ancestors,value];
  if(Array.isArray(value))return value.length?<div>{value.map((v,i)=><div key={i}><StructuredValue value={v} depth={depth+1} ancestors={next}/></div>)}</div>:<span>[]</span>;
  const entries=Object.entries(value);
  return entries.length?<dl style={{minWidth:0,overflowWrap:'anywhere'}}>{entries.map(([key,v])=><React.Fragment key={key}><dt>{Object.hasOwn(labels,key)?labels[key]:key}</dt><dd>{/(^|_)tokens$/.test(key)&&typeof v==='number'?tokenMillions(v):<StructuredValue value={v} depth={depth+1} ancestors={next}/>}</dd></React.Fragment>)}</dl>:<span>{'{}'}</span>;
}
function RecordDetails({title,value}){
  return value===undefined?null:<details className="lineage-evidence"><summary>{title}</summary><StructuredValue value={value}/></details>;
}
function ModelObservation({row}){
  const value=isRecord(row.value)?row.value:{observation:row.value};
  if(!row.comparison)return <div className="lineage-model" data-observation-kind="single"><h4><StructuredValue value={row.model}/></h4><p className="subtle">单模型观察 · 原记录未提供配对对照，不计算提升。</p><div className="lineage-evidence"><StructuredValue value={value}/></div></div>;
  const b=isRecord(value.baseline)?value.baseline:{},p=isRecord(value.candidate)?value.candidate:{};
  return <div className="lineage-model" data-observation-kind="comparison"><h4><StructuredValue value={row.model}/></h4><div className="table-wrap"><table><thead><tr><th>原记录配对观察</th><th>对照 baseline</th><th>本候选 candidate</th></tr></thead><tbody>
    <tr><td>成功 / 已运行</td><td>{num(b.successes)} / {num(b.trials)}</td><td>{num(p.successes)} / {num(p.trials)}</td></tr>
    <tr><td>平均 nDTW</td><td>{num(b.mean_ndtw)}</td><td>{num(p.mean_ndtw)}</td></tr>
    <tr><td>平均 SPL</td><td>{num(b.mean_spl)}</td><td>{num(p.mean_spl)}</td></tr>
    <tr><td>已知 native tokens</td><td>{tokenMillions(b.known_tokens)}</td><td>{tokenMillions(p.known_tokens)}</td></tr>
    <tr><td>usage 未知 / 请求</td><td>{num(b.unknown_requests)} / {num(b.requests)}</td><td>{num(p.unknown_requests)} / {num(p.requests)}</td></tr>
    <tr><td>usage 覆盖</td><td>{pct(b.coverage)}</td><td>{pct(p.coverage)}</td></tr>
    <tr><td>已知费用 CNY</td><td>{num(b.cost_known_cny)}</td><td>{num(p.cost_known_cny)}</td></tr>
  </tbody></table></div><RecordDetails title="完整配对观察（含原始指标与限制）" value={row.value}/></div>;
}
function Models({value}){
  return modelRows(value).map(row=><ModelObservation key={row.key} row={row}/>);
}
function Evidence({candidate:c}){
  return <details className="lineage-evidence"><summary>原始时间、提示词与证据来源</summary>
    <dl><dt>假设作者 / 决定作者</dt><dd><StructuredValue value={c.hypothesis_author}/> / <StructuredValue value={c.decision_author}/></dd>
      <dt>假设时间</dt><dd><StructuredValue value={c.hypothesis_at??'源文件未记录；不以导入时间补写'}/></dd>
      <dt>决定时间（原记录）</dt><dd><StructuredValue value={c.decision_at??'源事件未单列决定时间；保留下方事件时间'}/></dd>
      <dt>提示词 SHA-256</dt><dd><code>{safeText(c.prompt_hash)}</code></dd>
      <dt>提示词长度</dt><dd>{num(c.prompt_bytes)} bytes · {num(c.prompt_chars)} 字符 · token 长度 {tokenMillions(c.prompt_tokens)}</dd>
      <dt>长度来源</dt><dd>{c.prompt?.verified?(c.prompt?.length_source==='current_candidate_artifact_bytes'?'当前候选文件，已计算 SHA-256':c.prompt?.length_source==='frozen_prompt_bytes'?'冻结提示词文件，已核验 SHA-256':'封存源码包内原始文件，已核验 SHA-256'):'未提供封存读回'}</dd>
      <dt>封存源码包 SHA-256</dt><dd><code>{safeText(c.source_archive?.sha256)}</code> · {num(c.source_archive?.bytes)} bytes</dd>
      <dt>源码清单 SHA-256</dt><dd><code>{safeText(c.source_inventory?.sha256)}</code></dd>
    </dl>
    <h4>已核验模块身份</h4><StructuredValue value={c.module_bindings}/>
    <h4>事件历史（原始决定与来源）</h4><StructuredValue value={c.history}/>
    <h4>产物来源</h4><StructuredValue value={c.artifact_provenance}/>
    <h4>事件证据引用</h4><StructuredValue value={c.evidence_ids}/>
    {entriesOf(c.comparisons,['comparison_id','trials','per_model']).map(({key,value:comp})=><details className="lineage-evidence" key={key}><summary>开发 / 配对回执 · {safeText(comp?.comparison_candidate,key)} · {safeText(comp?.comparison_at,'时间未记录')}</summary>
      {isRecord(comp)?<><Models value={comp.per_model}/><RecordDetails title="原始试验回执" value={comp.trials}/><RecordDetails title="完整比较记录与来源" value={comp}/></>:<StructuredValue value={comp}/>}
    </details>)}
    <RecordDetails title="完整候选记录（保留未识别字段）" value={c}/>
  </details>;
}

// One broken candidate must not remove sibling candidates or the app navigation.
// A refreshed candidate object resets the boundary; the retry also remounts it.
export class CandidateBoundary extends React.Component {
  state={error:null,retry:0};
  static getDerivedStateFromError(error){return {error};}
  componentDidUpdate(previous){if(previous.candidate!==this.props.candidate&&this.state.error)this.setState({error:null});}
  render(){
    if(!this.state.error)return this.props.children;
    const id=safeText(this.props.candidate?.candidate_id,'记录 '+this.props.index);
    return <article className="lineage-node lineage-error" data-candidate-id={id} role="alert"><h3>{id} · 此候选暂时无法展开</h3><p>该条记录的显示失败，其他候选与导航仍可使用。原始证据未更改。</p><button type="button" onClick={()=>this.setState({error:null,retry:this.state.retry+1})}>重试此候选</button><details className="lineage-evidence"><summary>失败原因与原记录</summary><p>{safeText(this.state.error?.message)}</p><p>{safeText(this.props.candidate)}</p></details></article>;
  }
}
export function Candidate({candidate:c,root=false}){
  if(!isRecord(c))return <article className="lineage-node lineage-error" role="status"><h3>无法识别的候选记录</h3><p>保留原值；无法从该值确定候选身份或父节点。</p><StructuredValue value={c}/></article>;
  const development=c.cohort==='development_authoring';
  return <article className={'lineage-node '+(root?'lineage-root':'lineage-child')} data-candidate-id={safeText(c.candidate_id,'未记录')} data-parent-id={safeText(c.parent_candidate_id,'')}>
    <div className="section-head"><h3>{safeText(c.candidate_id)}{root&&development?' · 共用提示词开发根节点':''}</h3><span className={'pill '+(c.decision==='rejected'?'rejected':root?'blue':'amber')}>{decisionText(c.decision)}</span></div>
    {!root&&<div className="lineage-parent">父候选 {safeText(c.parent_candidate_id,'—')} → {safeText(c.candidate_id)}</div>}
    <div className="lineage-hypothesis"><StructuredValue value={c.hypothesis}/></div><p className="subtle">Codex 提出假设 / 判断 · Native DSH 执行 · {num(c.prompt_bytes)} bytes / {num(c.prompt_chars)} 字符</p>
    {Array.isArray(c.scopes)&&c.scopes.length>1&&<section className="lineage-evidence"><h4>统一算法 · 多 Benchmark 验证</h4><p>同一个候选版本，覆盖 {c.scopes.join('、')}；按 Benchmark 分别核对结果。</p>{c.algorithm_coverage&&<AlgorithmCoverageTable candidate={c.algorithm_coverage} pipeline={c.pipeline} runStatus={c.run_status}/>}</section>}
    {(c.research||c.modules?.length>0)&&<section className="lineage-evidence"><h4>论文研究与代码模块</h4><StructuredValue value={{mechanism:c.mechanism,prediction:c.prediction,falsification:c.falsification,research:c.research,modules:c.modules,execution_evidence:c.module_evidence}}/><p>模块声明、运行时加载和实际工具调用分别记录；声明不代表已经使用或获得提升。</p></section>}
    <p className="subtle">cohort={safeText(c.cohort)} · scored={safeText(c.scored)} · formal_promotion={safeText(c.formal_promotion)}</p>
    {c.benchmark_condition!=null&&<div className="lineage-condition"><StructuredValue value={c.benchmark_condition}/></div>}
    {c.adoption_reason!=null&&<div className="lineage-reason"><StructuredValue value={c.adoption_reason}/></div>}
    <details className="lineage-evidence"><summary>预注册规则与原始决定理由</summary><h4>预注册规则</h4><StructuredValue value={c.acceptance_rule}/><h4>原始决定理由</h4><StructuredValue value={c.decision_reasons??c.adoption_reason}/></details>
    {/* Root projections may retain the latest child comparison's per_model.
        Render those under their named evidence receipt, never as a B0 gain. */}
    {!root&&<Models value={c.per_model}/>}
    {c.comparisons?.length>0&&<section className="lineage-evidence"><h4>固定 selection 配对结果</h4>{c.comparisons.map((comparison,i)=><p key={i}>{comparison.scope} · {comparison.model}<br/>有效配对 {comparison.valid_pairs} / {comparison.planned_pairs} · {comparison.complete?`基线 SR ${pct(comparison.baseline_sr)} → 本候选 ${pct(comparison.candidate_sr)}；Δ ${num(comparison.delta_sr*100)} pp`:'覆盖未完成，不计算涨分'}<br/>仅该固定任务集的观测；不表示稳健泛化或正式晋级。</p>)}</section>}
    {c.limitations!=null&&<div className="lineage-evidence"><h4>原记录限制</h4><StructuredValue value={c.limitations}/></div>}
    <p className="footnote">{development?'开发观察不产生正式评分，且不重复写入总量台账。已知 tokens 保留原覆盖范围；未提供费用或配对比较时不计算节省或提升。':'冻结或采纳决定本身不算任务成功。正式试验结果与条件见「指标与模型」，原始 cohort / scored / formal_promotion 标签见上方。'}</p>
    <Evidence candidate={c}/>
  </article>;
}

export function ModernVersionDetails({candidate:c,lineage,onSelect}){
 if(!c?.modern)return null;
 const leads=(lineage?.local_leads||[]).filter(x=>x.candidate_id===c.candidate_id);
 const cohorts=(lineage?.cohorts||[]).filter(x=>c.cohort_ids.includes(x.id));
 return <div className="modern-version-details"><h4>{c.formal_promotion?'★ 明确回执正式晋级':leads.length?'◆ 有局部领先证据；未据此正式晋级':'○ 验证版本 · 无晋级声明'}</h4><p>{c.change_summary||'冻结身份待核验；不推断版本改动。'}</p><p>版本 {c.candidate_id} · {c.binding_status==='verified'?'冻结绑定已核验':'绑定缺失 / 未核验'} · 来源更新 {c.updated_at||'未知'}</p><p>提示词 {c.prompt_bytes??'未知'} bytes · SHA256 <code>{c.prompt_hash||'未知'}</code></p><h4>组件继承 / 沿用来源</h4>{c.inheritance.length?c.inheritance.map((e,i)=><p key={i}><button onClick={()=>onSelect?.(e.from)}>{e.from}</button> → {e.component} · {e.kind==='exact_reuse'?'精确沿用（非新增突变代）':e.kind==='verified_extension'?'完整原提示词字节 + 新增段落':e.kind==='explicit_prompt_mutation'?'明确提示词修改（提案与冻结字节核验）':'明确源修改绑定'}<br/><small>{e.evidence.basis||e.evidence.path} · {e.evidence.sha256}{e.evidence.receipt_sha256&&` · 提案回执 ${e.evidence.path} / ${e.evidence.receipt_sha256}`}{e.kind==='explicit_prompt_mutation'&&` · 局部修改 ${e.evidence.changed_parent_bytes} → ${e.evidence.changed_candidate_bytes} bytes；保留前缀 ${e.evidence.preserved_prefix_bytes} / 后缀 ${e.evidence.preserved_suffix_bytes} bytes`}</small></p>):<p>? 直接祖先未知；模板父节点不作算法祖先。</p>}
 {leads.map((x,i)=><p className="lineage-lead-callout" key={i}>◆ {x.model} · {x.cohort_id} · 任务 {x.unit_id} / 配对 {x.pair}<br/>对照 {x.baseline_id}：SPL {x.baseline.toFixed(6)} → {x.candidate.toFixed(6)}，Δ +{x.delta.toFixed(6)}。完整配对 {x.complete_pairs}/{x.planned_pairs}；有效行 {x.valid_rows}/{x.planned_rows}。仅局部描述性证据。<br/><small>{x.source.path} · {x.source.sha256}</small></p>)}
 <h4>全部部署与结果（包括计划、失败、未准入）</h4><div className="table-wrap"><table><thead><tr><th>cohort / 试验</th><th>模型 / 条件</th><th>状态 / 准入 / 严格有效</th><th>success / SPL</th></tr></thead><tbody>{[...c.trials].reverse().map((t,i)=><tr key={t.trial_id+':'+i}><td>{t.directory?.split('/').at(-1)}<br/><code>{t.trial_id}</code></td><td>{t.model}<br/>{t.condition}</td><td>{t.status} / {String(t.admitted)} / {String(t.valid)}</td><td>{t.metrics?.success??'—'} / {num(t.metrics?.spl)}</td></tr>)}</tbody></table></div>
 {cohorts.map(co=><details key={co.id} className="lineage-evidence"><summary>{co.directory.split('/').at(-1)} · {co.status} · {co.terminal}/{co.planned} 终态 · {co.decision||'等待决定'}</summary><p>完整有效配对 {co.complete_pairs}/{co.planned_pairs} · 缺失来源 {co.missing_sources.join(', ')||'无'}</p><StructuredValue value={co.sources}/></details>)}
 <RecordDetails title="已核验模块 / 运行时 / 记忆身份" value={c.module_bindings}/><p className="subtle">模板来源 {c.template_parent_candidate_ids.join(' / ')||'未知'}。不同任务的验证保留在部署明细；不跨条件汇总收益。私有提示词、任务指令和轨迹不公开。</p></div>;
}

export default function LineagePane({candidates=[],demos=[],onDemo,snapshot,requestedCandidate}){
  useEffect(()=>{if(requestedCandidate)setSelected(requestedCandidate)},[requestedCandidate,snapshot?.run?.run_id]);
  const [selected,storeSelected]=useState(requestedCandidate||null),[expanded,setExpanded]=useState(true),[diagnostics,setDiagnostics]=useState(true),[focus,setFocus]=useState(snapshot?.tree_search?.enabled?'all':'current'),[secondary,setSecondary]=useState(false),[detailsClosed,setDetailsClosed]=useState(false),[positionRequest,requestPosition]=useState(0);
  const setSelected=useCallback(value=>{storeSelected(value);setExpanded(true);setDiagnostics(true);setDetailsClosed(false);requestPosition(n=>n+1);},[]);
  const selectNode=useCallback(value=>{storeSelected(value);setDetailsClosed(false);},[]);
  const [flow,setFlow]=useState(null),[zoom,setZoom]=useState(1);
  const [reviews,setReviews]=useState(initialReviews);
  useEffect(()=>{const controller=new AbortController();fetch('/lineage-reviews.json',{signal:controller.signal,cache:'no-store'}).then(r=>r.ok?r.json():null).then(r=>{if(r?.schema==='navigation.version-review.v1'&&r.entries&&typeof r.entries==='object'&&!Array.isArray(r.entries))setReviews(r.entries);}).catch(()=>{});return()=>controller.abort();},[snapshot?.snapshot_id]);
  const full=useTreeFullscreen();
  const lineage=snapshot?.evolution?.lineage,view=useMemo(()=>lineageView(candidates,lineage,{mode:focus,selected,incumbent:snapshot?.evolution?.incumbent,secondary,currentCandidateId:snapshot?.evolution?.current_candidate_id,treeSearch:snapshot?.tree_search}),[candidates,lineage,focus,selected,snapshot?.evolution?.incumbent,secondary,snapshot?.evolution?.current_candidate_id,snapshot?.tree_search]),forest=view.all, labels=nodeKindLabels;
  const layout=useMemo(()=>layoutForest(view.forest,{expanded,diagnostics,compact:focus!=='all'&&!secondary,secondary}),[view,expanded,diagnostics,focus,secondary]);
  const {visible}=layout;
  const fit=()=>{setExpanded(true);setDiagnostics(true);requestPosition(n=>n+1);};
  const active=forest.nodes.find(n=>n.id===view.selected);

  const lead=lineage?.local_leads?.[0];
  const selectionLead=snapshot?.evolution?.selection_leads?.[0];
  // Pin the resolved version: a newly discovered cohort must not take over a
  // user's selection or viewport. “最新” explicitly clears and resolves it again.
  useEffect(()=>{if(selected===null&&view.selected)storeSelected(view.selected);},[selected,view.selected]);
  return <section ref={full.ref} data-lineage-mode={focus} data-lineage-selected-id={view.selected||''} className={"panel lineage-panel"+(full.mode?" tree-fullscreen "+full.mode:"")} role={full.mode?"dialog":undefined} aria-modal={full.mode?true:undefined} aria-label="家族树与版本审阅"><div className="section-head"><h3>进化谱系 · 版本与来源</h3><span className="pill">可见 {visible.length} / 全部 {forest.nodes.length} 个证据节点 · 正式晋级 {snapshot?.evolution?.adopted_count??forest.nodes.filter(n=>n.value?.formal_promotion===true).length}</span></div>
    <TreeSearchPane tree={snapshot?.tree_search} onCandidate={setSelected}/>
    <p className="notice">{snapshot?.evolution?.adopted_count?'正式晋级以明确决定回执为准。':'尚无已核验正式晋级链；保留当前正式基线。'} 现代节点按冻结组件签名聚合重复验证。批次号与布局列数不表示科学代数；沿用来源不自动成为优胜版本。</p>
    {lineage&&<div className="lineage-freshness"><p>最新 cohort：<strong>{lineage.latest_cohort?.id||'暂无现代冻结队列'}</strong><br/>来源时间 {lineage.freshness.source_at||'未知'} · 读取时间 {lineage.freshness.scanned_at||'未知'} · 自动发现周期 {lineage.freshness.discovery_interval_seconds}s</p><p>{lineage.counts.cohorts} 个现代 cohort · {lineage.counts.versions} 个版本 / 未知身份 · {lineage.counts.planned_rows} 条已绑定计划部署（含失败 / 未准入） · {lineage.counts.unmaterialized_rows||0} 条声明计划尚无冻结行 · 冻结身份核验 {lineage.counts.verified_rows}/{lineage.counts.planned_rows} · {lineage.counts.edges} 条组件来源关系</p>{lineage.freshness.coverage!=='complete_frozen_bindings'&&<p>部分冻结绑定缺失：独立保留未知身份，不合并或猜测祖先。</p>}</div>}
    {lead?<div className="lineage-lead-callout"><strong>◆ 局部领先 / 探索性 · 未据此正式晋级</strong><p>{lead.model} · {lead.suite} / {lead.split} · {lead.cohort_id} · 配对 {lead.pair}</p><p>SPL {lead.baseline.toFixed(6)} → {lead.candidate.toFixed(6)}（+{lead.delta.toFixed(6)}）；完整配对 {lead.complete_pairs}/{lead.planned_pairs}，有效行 {lead.valid_rows}/{lead.planned_rows}。对照 {lead.baseline_id}。</p><p>仅该任务的描述性结果；缺失与未准入行仍保留，不表示总体收益。<button onClick={()=>{setSelected(lead.candidate_id);setFocus('leading');setSecondary(false);}}>查看局部领先来源链</button></p></div>:lineage&&<p>尚无可支持局部领先的完整有效同条件配对；当前版本继续显示，失败对照不能证明改进。</p>}
    {!lineage&&selectionLead&&<div className="lineage-lead-callout"><strong>固定 selection 上的局部领先 · 未正式晋级</strong><p>{selectionLead.scope} · {selectionLead.model} · 配对 {selectionLead.valid_pairs} / {selectionLead.planned_pairs}<br/>SR {pct(selectionLead.baseline_sr)} → {pct(selectionLead.candidate_sr)}<br/>只代表该任务集；单项 selection 和重复选优不证明泛化。<button onClick={()=>{setSelected(selectionLead.candidate_id);setFocus('leading');}}>查看配对领先来源链</button></p></div>}
    <p className="subtle">当前正式基线：<button data-lineage-action="baseline" onClick={()=>setSelected(snapshot?.evolution?.incumbent||null)}>{snapshot?.evolution?.incumbent||'未绑定'}</button> · 主链仅表示提示词 / 明确父来源；未知来源不会补造。{active?.value?.modern&&!view.forest.edges.length?'当前版本暂无可核验主提示词父关系。':''}</p>
    <p className="lineage-legend">● 当前正式基线 · ★ 正式晋级链 · ◆ 局部领先 / 探索性链 · ↳ 沿用来源（非优胜声明） · ○ 当前 / 未验证版本 · ? 祖先未知。实线为沿用，点线为明确修改 / 字节扩展；绿色为正式链、橙色为局部领先链、紫色为当前版本来源。默认仅绘制主提示词链，代码 / 记忆关系可展开。</p>
    <div className="tree-controls"><button data-lineage-action="current" aria-pressed={focus==='current'} onClick={()=>{setFocus('current');setSecondary(false);setSelected(null);}}>最新版本与来源</button><button data-lineage-action="leading" aria-pressed={focus==='leading'} onClick={()=>{setFocus('leading');setSecondary(false);setSelected((lineage?.official_promotions||lineage?.promotions)?.at(-1)?.candidate_id||lead?.candidate_id||selectionLead?.candidate_id||null);}}>领先链</button><button data-lineage-action="all" aria-pressed={focus==='all'} onClick={()=>{setFocus('all');requestPosition(n=>n+1);}}>全部历史</button>{full.mode?<button data-fullscreen-exit onClick={full.exit}>退出全屏 Esc</button>:<button onClick={full.enter}>全屏审阅</button>}<button data-lineage-action="focus" onClick={fit}>可读大小 / 定位所选</button><button data-lineage-action="fit" onClick={()=>flow?.fitView({padding:.12,minZoom:.005,maxZoom:1})}>适应全部</button><button data-lineage-action="secondary" aria-pressed={secondary} onClick={()=>setSecondary(!secondary)}>代码 / 记忆连线 {secondary?'收起':'展开'}</button><button onClick={()=>setExpanded(!expanded)} aria-expanded={expanded}>基线家族 {expanded?'收起':'展开'}</button><button onClick={()=>setDiagnostics(!diagnostics)} aria-expanded={diagnostics}>条件诊断 {diagnostics?'收起':'展开'}</button><button aria-label="缩小家族树" onClick={()=>flow?.zoomOut()}>−</button><button aria-label="放大家族树" onClick={()=>flow?.zoomIn()}>＋</button><button onClick={()=>flow?.zoomTo(1)}>重置 {Math.round(zoom*100)}%</button><select aria-label="选择任意候选详情" value={active?.key??''} onChange={e=>setSelected(forest.nodes.find(n=>n.key===e.target.value)?.id??null)}><option value="">全部节点详情…</option>{forest.nodes.map(n=><option key={n.key} value={n.key}>{n.value?.label||n.id} · {n.value?.cohort_ids?.at(-1)?.replace(/-[a-f0-9]{32}$/,'')||n.id}</option>)}</select></div>
    <p className="lineage-gesture-hint">拖动画布（含系统三指拖动）或双指滚动平移；双指捏合 / Ctrl+滚轮缩放。点击节点查看详情；适应全部看全图，定位所选恢复可读大小。</p>
    <div className="tree-review-workspace"><LineageFlow layout={layout} view={view} roleText={roleText} kindLabels={labels} decisionText={decisionText} onSelect={selectNode} onInit={setFlow} onZoom={setZoom} navigationRequest={positionRequest} runId={snapshot?.run?.run_id} initialFitAll={snapshot?.tree_search?.enabled===true}/>
    {active&&!detailsClosed?<div data-lineage-detail={active.id} className="tree-detail" role="region" aria-label="所选候选详情"><div className="section-head"><h3>所选节点 · {active.value?.label||active.id}</h3><button data-lineage-action="close-details" onClick={()=>setDetailsClosed(true)}>关闭详情</button></div><p className="subtle">{active.value?.modern?'提示词组件来源见下方；运行时直接父节点不推断。冻结模板父节点（仅模板来源）：':'原始父节点：'}{active.value?.modern?(active.value.template_parent_candidate_ids.join(' / ')||'未知'):safeText(active.value?.parent_candidate_id,'无（独立根）')} · 布局祖先路径（由近及远）：{(layout.paths.get(active.key)||[]).join(' ← ')||'无 / 当前记录折叠'}。{layout.omitted.find(e=>e.to===active.key)?.reason}</p><CandidateBoundary candidate={active.value} index={active.key}><><ModernVersionDetails candidate={active.value} lineage={lineage} onSelect={setSelected}/>{!active.value?.modern&&<VersionReview overlay={reviews} candidate={active.value} candidates={candidates} snapshot={snapshot} onParent={setSelected}/>}<details className="review-raw"><summary>完整原始证据、模型明细与调试字段</summary><Candidate candidate={active.value} root={!active.value?.parent_candidate_id}/></details></></CandidateBoundary><h4>匹配真实任务 Demo</h4>{demos.filter(d=>d.candidate_id===active.id).length?demos.filter(d=>d.candidate_id===active.id).map(d=><button key={d.media_id} onClick={()=>onDemo?.(d.media_id)}>{d.title} · {d.model}</button>):<p>尚无匹配影像证据；不会用其他候选的 Demo 替代。</p>}</div>:<p className="subtle">点击节点查看假设、提示词 / 模块、各模型覆盖、原决定和证据。使用上方列表也可直接访问折叠节点。</p>}</div>
  </section>;
}
