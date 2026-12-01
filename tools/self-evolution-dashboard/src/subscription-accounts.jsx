import React from 'react';
import './subscription-accounts.css';

const known=v=>typeof v==='number'&&Number.isFinite(v);
const number=(v,d=2)=>known(v)?v.toLocaleString('zh-CN',{maximumFractionDigits:d}):'未知';
const money=v=>known(v)?'¥'+number(v):'未知';
const text=v=>v==null?'未知':typeof v==='object'?JSON.stringify(v):String(v);
const labels={window_key:'账户池 / 窗口标识',account_pool:'账户池',account_scope:'账户范围',limit_id:'额度池',window_minutes:'窗口分钟',resets_at:'重置 epoch',reset_epoch:'重置 epoch',first_observed_at:'首次观测',last_observed_at:'末次观测',observed_at:'观测时间',baseline_percent:'T0 / 首次基线 %',latest_used_percent:'末次已用 %',window_id:'精确窗口编号',account_pool_id:'账户池',first_observation:'首次观测',latest_observation:'最近观测',nearest_before_t0:'T0 前最近观测',nearest_after_t0:'T0 后最近观测',baseline:'增量基线',baseline_kind:'基线来源',known_increase_percentage_points:'已知增量 / 百分点',unobserved_initial_consumption_percentage_points:'未覆盖的起始消耗 / 百分点',observation_count:'去重后观测数',distinct_gauge_values:'不同读数数量',duplicate_reports:'合并的重复上报',nonmonotone_steps:'读数回退次数',position:'窗口位置',source_ids:'来源标识',session_ids:'已核验会话标识',used_percent:'已用 %',known_increment_percentage_points:'已知增量 / 百分点',known_delta_percentage_points:'已知增量 / 百分点',post_t0_increment_percentage_points:'T0 后已知增量 / 百分点',project_attribution:'项目归属',boundary_status:'窗口边界状态',selected:'纳入选定合计',precision:'精度',status:'状态',reason:'依据',basis:'依据'};

function Record({value}){
  if(value==null)return <span>未知</span>;
  if(Array.isArray(value))return <div>{value.map((v,i)=><Record key={i} value={v}/>)}</div>;
  if(typeof value==='object')return <dl>{Object.entries(value).map(([k,v])=><React.Fragment key={k}><dt>{labels[k]||k}</dt><dd>{typeof v==='object'?<Record value={v}/>:text(v)}</dd></React.Fragment>)}</dl>;
  return <p>{text(value)}</p>;
}

export function SubscriptionAccount({account,kind}){
  if(!account)return <p className="subtle">尚无可归属到该账户池的配额观测；不从 token 或 API 价格推定额度。</p>;
  const current=account.current_window||{},selected=account.selected_reference||{};
  const bailian=kind==='bailian',used=current.used_percent;
  const observedTime=Date.parse(current.observed_at||''),ageMinutes=Number.isFinite(observedTime)?Math.max(0,Math.floor((Date.now()-observedTime)/60000)):null;
  const stale=ageMinutes!==null&&ageMinutes>(current.stale_after_minutes??15);
  const allocatedCny=selected.allocated_cost_cny??(known(selected.allocated_cost_usd)?selected.allocated_cost_usd*6.7521:null);
  const currentLabel=bailian?'用户报告略高于 70% · 约数参考':known(used)?number(used,0)+'% · 整数刻度账户读数':'未知';
  return <article className="subscription-account" data-subscription-account={kind}>
    <div className="section-head"><h4>{bailian?'百炼个人 Pro · 共享账户池':'ChatGPT Pro · 用户确认 20x / $200'}</h4><span className="pill blue">账户级参考</span></div>
    <p><strong className="subscription-gauge">{currentLabel}</strong></p>
    <p className="expense-formula">选定账户参考 {money(allocatedCny)}{bailian?'（70% 近似锚点；“略高于”的差值未知）':''}</p>
    <p className="subtle">观测截至 {current.observed_at||account.observed_at||'未提供'} · {stale?'定日参考，等待新读数':'账户观察'}。可能包含实验前或其他活动；不按模型分摊。</p>
    <details><summary>计价依据与观测精度</summary><p>{bailian?'常规 ¥600 月价按约 70% 锚点估算；实际月付款未提供。¥499 促销仅作比较。':'用户确认 20x / $200，按当前窗口真实比例分摊会员价值。'}</p><Record value={current}/><Record value={selected}/></details>
    <details className="subscription-history"><summary>T0 基线、历史窗口与来源</summary><Record value={account.historical_windows||[]}/><Record value={account.history}/><Record value={account.historical_boundary_note}/><Record value={account.reset_alias_basis}/><details><summary>未确定账户归属的历史窗口</summary><Record value={account.unattributed_observed_windows||[]}/></details><Record value={account.provenance||account.sources||account.source||account.source_ids}/><p className="subtle">仅有同一账户池、有效重置边界和基线证据的窗口增量才能累计；无法确定的历史账户边界单列，未加入当前窗口参考。</p></details>
  </article>;
}

export default function SubscriptionAccounts({accounts}){
  return <section className="panel subscription-accounts"><div className="section-head"><h3>订阅账户配额观测 · 当前窗口与实验历史分开</h3><span className="pill amber">定日参考 · 非实时余额</span></div><p className="subtle">每个当前账户参考只纳入费用一次；真实配额读数仅随新证据更新。</p><div className="expense-unpriced-grid"><SubscriptionAccount kind="openai" account={accounts?.openai}/><SubscriptionAccount kind="bailian" account={accounts?.bailian}/></div></section>;
}
