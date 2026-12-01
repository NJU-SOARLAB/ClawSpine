import {factText,FactTable} from './fact-presentation.jsx';
import {tokenMillions} from './token-format.mjs';
import React,{useMemo,useState} from 'react';
import './usage-pane.css';
import {expensePartition,fieldPresentation} from './review-presentation.mjs';
import {ComponentTable} from './expenses-pane.jsx';
import ExpenseCharts from './expense-charts.jsx';
import ModelBillingPane from './model-billing-pane.jsx';
import SubscriptionAccounts from './subscription-accounts.jsx';

const num=(v,d=0)=>v===null||v===undefined||!Number.isFinite(Number(v))?'未知':Number(v).toLocaleString('zh-CN',{maximumFractionDigits:d});
const pct=v=>v===null||v===undefined?'未知':num(Number(v)*100,2)+'%';
const money=(v,currency)=>v===null||v===undefined?'未知':(currency==='CNY'?'¥':'$')+num(v,4);
const providerName=v=>({bailian_token_plan:'百炼 Token Plan',bailian_embedding_workspace:'百炼 Embedding 工作空间',openai_codex_subscription:'OpenAI / ChatGPT 订阅',krill:'Krill',openai:'OpenAI · 计费范围未核验',unknown:'历史来源缺口'})[v]||v||'未知';
const list=v=>Array.isArray(v)?v:v===null||v===undefined?[]:[v];
const shortId=row=>[row.model,row.provider].filter(Boolean).join(' · ');

function ApiCost({value,currency}){
  if(!value)return <span className="subtle">未知 / 未定价</span>;
  const hasRange=value.lower!==null&&value.lower!==undefined&&value.upper!==null&&value.upper!==undefined&&value.lower!==value.upper;
  return <><strong>{money(value.base,currency)}</strong>{hasRange&&<small>{money(value.lower,currency)} – {money(value.upper,currency)}</small>}<small>已定价 {num(value.priced_units)} · 未定价 {num(value.unknown_units)}</small></>;
}

function ScenarioTables({pricing}){
  const bailian=pricing?.bailian_pro?.scenarios||[],pro=pricing?.chatgpt_pro?.scenarios||[];
  return <div className="usage-scenarios">
    {bailian.length>0&&<div><h4>已废弃的百炼 API 价值敏感性比较 · 未选入费用</h4><div className="table-wrap"><table><thead><tr><th>场景</th><th>假设 Credits / API CNY</th><th>估算 Credits</th><th>等效周占比</th><th>常规会员费分摊 / CNY</th></tr></thead><tbody>{bailian.map((s,i)=><tr key={s.id||i}><td>{s.label||s.id}</td><td>{num(s.credits_per_api_cny,3)}</td><td>{num(s.credits,3)}{s.credits_lower!==undefined&&<small>{num(s.credits_lower,3)} – {num(s.credits_upper,3)}</small>}</td><td>{pct(s.weekly_share)}</td><td>{money(s.allocated_cost_cny,'CNY')}{s.promotion_allocated_cost_cny!==undefined&&<small>优惠价场景 {money(s.promotion_allocated_cost_cny,'CNY')}</small>}</td></tr>)}</tbody></table></div><p className="subtle">保留旧版本的假设结果供历史对照。200 Credits / API CNY 没有额度扣减证据，已由账户观测参考替代，不是当前额度、费用合计或模型扣费权重。</p></div>}
    {pro.length>0&&<div><h4>已废弃的 ChatGPT Pro 容量拟合比较 · 未选入费用</h4><div className="table-wrap"><table><thead><tr><th>场景</th><th>月费档位 / USD</th><th>假设周 API 等效容量 / USD</th><th>等效周占比 / 量化敏感范围</th><th>会员费分摊 / USD</th></tr></thead><tbody>{pro.map((s,i)=><tr key={[s.id,s.tier_monthly_usd,i].join('-')}><td>{s.label||s.id}{s.tracked_fraction_assumption!==undefined&&<small>跟踪比例假设 {pct(s.tracked_fraction_assumption)}</small>}</td><td>{money(s.tier_monthly_usd,'USD')}</td><td>{money(s.capacity_api_usd,'USD')}</td><td>{pct(s.weekly_share)}{s.weekly_share_lower!==undefined&&<small>{pct(s.weekly_share_lower)} – {pct(s.weekly_share_upper)}</small>}</td><td>{money(s.allocated_cost_usd,'USD')}</td></tr>)}</tbody></table></div><p className="subtle">旧 76→100 窗口存在账户/活动混杂，不能拟合新周额度容量。当前用户已确认 20x / $200；$100 仅为反事实比较。旧场景中的占比和金额均未选入当前费用。</p></div>}
    {!bailian.length&&!pro.length&&<p className="subtle">该行没有可计算的订阅等效场景；缺失信息保留未知。</p>}
  </div>;
}

function RowDetails({row}){
  return <div className="usage-row-detail">
    <div className="usage-metadata"><div><span>实际模型</span><strong>{row.model||'跨模型汇总'}</strong></div><div><span>Provider / 服务</span><strong>{row.provider||'跨 provider 汇总'} / {list(row.services||row.service).join('、')||'未知'}</strong></div><div><span>账户范围</span><strong>{list(row.account_scopes||row.account_scope).join('、')||'未知'}</strong></div><div><span>账务标识</span><strong>{list(row.billing_account_ids).filter(x=>x!=='unknown').join('、')||'未提供付费账户身份'}</strong></div><div><span>所属 Agent 模型（独立维度）</span><strong>{list(row.agent_models).join('、')||'未知'}</strong></div><div><span>实际现金支出</span><strong>{money(row.pricing?.actual_cash?.USD,'USD')} / {money(row.pricing?.actual_cash?.CNY,'CNY')}</strong></div></div>
    <p className="subtle">缓存读是输入子集，推理是输出子集；embedding 已包含在已知总量中。未缓存输入需要输入与缓存读均可观测，缺失缓存不能按零计算。缓存写若已记录，属于未缓存输入中的独立计价类别。</p>
    <div className="usage-field-coverage"><span>计量单元 Usage 覆盖 {pct(row.coverage)}</span><span>API 调用数覆盖 {pct(row.calls_coverage)}</span><span>输入覆盖 {pct(row.input_tokens_coverage)}</span><span>缓存读覆盖 {pct(row.cached_tokens_coverage)}</span><span>未缓存输入覆盖 {pct(row.uncached_input_tokens_coverage)}</span><span>输出覆盖 {pct(row.output_tokens_coverage)}</span><span>推理覆盖 {pct(row.reasoning_tokens_coverage)}</span><span>缓存写 {tokenMillions(row.cache_write_tokens)} · 覆盖 {pct(row.cache_write_tokens_coverage)}</span></div>
    <details><summary>未选入费用的历史订阅假设比较</summary><ScenarioTables pricing={row.pricing}/></details>
    {(row.pricing?.alternative_deepseek_native?.CNY||row.pricing?.alternative_deepseek_native?.USD)&&<div><h4>DeepSeek 原生官方 API 参考 · 与百炼托管分别比较</h4><p className="subtle">上方主要 API 参考使用百炼托管单价；以下为精确模型的 DeepSeek 原生官方替代值，不计入主要合计。</p><div className="usage-field-coverage">{['CNY','USD'].map(currency=>row.pricing.alternative_deepseek_native[currency]&&<div key={currency}>{currency}<ApiCost value={row.pricing.alternative_deepseek_native[currency]} currency={currency}/></div>)}</div></div>}
  </div>;
}

function Field({row,name}){const f=fieldPresentation(row,name);return f.label?<span className="field-reason" title={f.reason}>{f.label}</span>:<>{row.field_semantics?.[name]?.category==='provider_reported_embedding_output'?num(f.value)+' 项':name.endsWith('_tokens')?tokenMillions(f.value):num(f.value)}</>;}
function UsageTable({rows,costView=false,rollup=false}){
  const [expanded,setExpanded]=useState(null);
  const columns=costView?['实际模型 / Provider','已知 API 调用 / 覆盖','计量单元','API 参考 / USD','API 参考 / CNY','实际现金 / USD','实际现金 / CNY','共享订阅归属','明细']:['实际模型 / Provider','已知 API 调用 / 覆盖','计量单元','输入 / M','缓存读 / M ⊂ 输入','未缓存输入 / M','输出 / M','推理 / M ⊂ 输出','Embedding / M','已知总量 / M','计量单元 Usage 覆盖','明细'];
  return <div className="table-wrap usage-matrix-scroll"><table className={'usage-matrix '+(costView?'cost-view':'token-view')}><thead><tr>{columns.map(c=><th key={c}>{c}</th>)}</tr></thead><tbody>{rows.map((row,index)=>{const id=shortId(row)||String(index);return <React.Fragment key={id}><tr><td><strong>{row.model||providerName(row.provider)}</strong>{row.model&&<small>{row.provider?providerName(row.provider):'全部 provider'}</small>}{row.provider==='unknown'&&<small>历史来源缺口 · {num(row.accounting_units??row.requests)} 条，已保留在总量</small>}</td><td><Field row={row} name="actual_calls_known"/><small>{pct(row.calls_coverage)}</small></td><td>{num(row.accounting_units??row.requests)}</td>{costView?<><td><ApiCost value={row.pricing?.api?.USD} currency="USD"/></td><td><ApiCost value={row.pricing?.api?.CNY} currency="CNY"/></td><td>{money(row.pricing?.actual_cash?.USD,'USD')}</td><td>{money(row.pricing?.actual_cash?.CNY,'CNY')}</td><td>{['openai_codex_subscription','bailian_token_plan'].includes(row.provider)?'账户池统一计入；模型分摊未知':'不选用订阅参考'}<small>见账户观测；不重复加总</small></td></>:<><td><Field row={row} name="input_tokens"/></td><td><Field row={row} name="cached_tokens"/><small>{pct(row.cached_tokens_coverage)} 覆盖</small></td><td><Field row={row} name="uncached_input_tokens"/></td><td><Field row={row} name="output_tokens"/>{row.field_semantics?.output_tokens?.category==='provider_reported_embedding_output'&&<small>API 返回项计数 · 非生成文本</small>}</td><td><Field row={row} name="reasoning_tokens"/></td><td><Field row={row} name="embedding_tokens"/></td><td><strong>{tokenMillions(row.known_total_tokens)}</strong></td><td>{pct(row.coverage)}</td></>}<td><button className="text-button" aria-expanded={expanded===id} onClick={()=>setExpanded(expanded===id?null:id)}>{expanded===id?'收起':'展开'}</button></td></tr>{expanded===id&&<tr><td colSpan={columns.length}><RowDetails row={row}/></td></tr>}</React.Fragment>;})}</tbody></table>{!rows.length&&<div className="empty"><p>{rollup?'尚无可核验汇总。':'当前筛选没有已记录用量。'}</p></div>}</div>;
}

export default function UsagePane({usage,snapshotId,snapshot,showAccountObservations=true}){
  const [provider,setProvider]=useState('all'),[model,setModel]=useState('all'),[view,setView]=useState('tokens');
  const matrix=usage?.by_model_provider||[];
  const providers=useMemo(()=>[...new Set(matrix.map(r=>r.provider||'unknown'))].sort(),[matrix]);
  const models=useMemo(()=>[...new Set(matrix.map(r=>r.model||'unknown'))].sort(),[matrix]);
  if(!usage)return <section className="panel"><h3>Token 与费用核算</h3><p>等待同源用量快照。</p></section>;
  if(usage.model_billing)return <ModelBillingPane billing={usage.model_billing}/>;
  const filtered=matrix.filter(r=>(provider==='all'||r.provider===provider)&&(model==='all'||r.model===model));
  const pricing=usage.pricing||{}, parts=expensePartition(snapshot?.expenses);
  return <div className="usage-pane">

    <div className="usage-summary">
      <article><h3>已知 Token 总量 · M</h3><strong>{tokenMillions(usage.known_total_tokens)}</strong><small>1 M = 1,000,000 Tokens · Usage 覆盖 {pct(usage.coverage)} · 缓存和推理子集不重复加总</small></article>
      <article><h3>Token 资源参考 / CNY</h3><strong>{parts.hasTokenAmount?money(parts.tokenTotal,'CNY'):'尚无计价快照'}</strong><small>含当前共享账户参考；非实付账单，不按模型分摊账户池。</small></article>
    </div>
    {usage.correction?.net_correction_tokens!==0&&Number.isFinite(usage.correction?.net_correction_tokens)&&<div className="notice">已按原生会话记录校正累计回执的重复量：{tokenMillions(Math.abs(usage.correction.net_correction_tokens))} Token。原始台账保留，当前总量与费用使用校正后的同源用量。<details><summary>核对依据</summary><FactTable value={usage.correction}/></details></div>}
    <section className="panel">
      <div className="section-head"><h3>模型 × Provider 用量矩阵</h3><span className="pill blue">{filtered.length} / {matrix.length} 行</span></div>
      <div className="filters"><label>Provider<select aria-label="用量 Provider" value={provider} onChange={e=>setProvider(e.target.value)}><option value="all">全部 Provider</option>{providers.map(p=><option key={p} value={p}>{providerName(p)}</option>)}</select></label><label>实际模型<select aria-label="用量实际模型" value={model} onChange={e=>setModel(e.target.value)}><option value="all">全部实际模型</option>{models.map(m=><option key={m} value={m}>{m}</option>)}</select></label></div>
      <UsageTable rows={filtered}/><details><summary>官方 API 替代价值比较 · 不加入选定费用</summary><UsageTable rows={filtered} costView/></details>
      <p className="footnote">筛选只影响本矩阵；顶部与账户费用为完整快照。— 表示服务不适用，API 未返回表示缺少字段，不能按零计算。调用数与累计计量单元分别统计。</p>
    </section>
    <section className="panel"><details className="usage-rollups"><summary>Provider 汇总与实际模型汇总 · 全量快照</summary><h4>按 Provider</h4><UsageTable rows={usage.by_provider||[]} costView rollup/><h4>按实际模型</h4><UsageTable rows={usage.by_model||[]} costView rollup/><p className="subtle">两种汇总均来自同一矩阵，每种分别与全局总量对账；不能把两张表再相加。</p></details></section>
    {snapshot&&<section className="panel"><h3>当前选定 Token 费用 · 按 Provider / 账户池</h3><ComponentTable components={parts.token} sources={snapshot.expenses?.source_catalog||[]}/><p className="subtle">共享账户窗口只计一次；模型明细不重复分摊。API 比较价和套餐购入现金不额外加入合计。</p></section>}
    {snapshot&&<ExpenseCharts snapshot={snapshot} section="tokens"/>}
    {showAccountObservations&&<SubscriptionAccounts accounts={usage.subscription_accounts}/>}
    <section className="panel"><details><summary>历史 API→订阅假设场景 · 已被账户观测更正，未选中</summary><ScenarioTables pricing={pricing}/><p className="footnote">这些结果仅复现旧算法，不表示实际配额消耗。当前选定订阅参考不再使用旧容量拟合或 Credits/API 价值平价。</p></details></section>
    <section className="panel"><div className="links"><a href="/api/usage.json" download>用量 JSON ↗</a><a href="/api/usage.csv" download>模型 × Provider CSV ↗</a></div><details><summary>价格、Krill 换算与来源</summary><p>Krill：¥190 / 840 USD quota；消耗等效 = 套餐额度消耗 × 190 / 840。不再乘 0.2 或汇率。套餐扣减暂按 API 参考估计，实际单价以账单为准。</p><h3>价格版本、来源与可复现导出</h3><p className="subtle usage-version">核算 {usage.accounting_version||'未知'} · 定价 {pricing.version||pricing.pricing_version||'未知'} · as_of {pricing.as_of||'未知'}。导出固定当次价格版本；后续价格更新不改写历史快照。</p><div className="links"><a href="/docs/token-cost-accounting">中文换算说明 ↗</a><a href="/api/usage.json" download>同源 JSON ↗</a><a href="/api/usage.csv" download>模型 × Provider CSV ↗</a></div>{list(pricing.limitations||pricing.limits).map((x,i)=><p className="subtle" key={i}>{factText(x)}</p>)}<details className="usage-sources"><summary>已核验官方来源</summary>{list(pricing.source_catalog).length?<ul>{list(pricing.source_catalog).map((s,i)=><li key={s.id||i}>{s.url?<a href={s.url} target="_blank" rel="noreferrer">{s.title||s.id||s.url}</a>:<span>{s.title||s.id||'来源'}</span>}<span className="usage-source-check">核验 {s.checked_at||s.checked_date||'随版本记录'}</span></li>)}</ul>:<p className="usage-empty-catalog">来源目录随定价配置提供，详见中文文档。</p>}</details><div className="snapshot-id">{snapshotId||usage.facts_id||'快照 ID 尚未提供'}</div></details></section>
  </div>;
}
