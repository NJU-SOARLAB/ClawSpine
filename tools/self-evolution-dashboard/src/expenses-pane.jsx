import {factText} from './fact-presentation.jsx';
import React,{useMemo,useState} from 'react';
import {expensePartition} from './review-presentation.mjs';
import './expenses-pane.css';

import ModelBillingPane from './model-billing-pane.jsx';
import ExpenseCharts from './expense-charts.jsx';

const known=v=>v!==null&&v!==undefined&&Number.isFinite(Number(v));
const num=(v,d=2)=>known(v)?Number(v).toLocaleString('zh-CN',{maximumFractionDigits:d}):'未知';
const cny=v=>known(v)?'¥'+num(v,2):'未定价';
const pct=v=>known(v)?num(Number(v)*100,2)+'%':'未知';
const list=v=>Array.isArray(v)?v:[];
const show=v=>v===null||v===undefined?'未知':factText(v);
const statusName=v=>({estimated:'估算',reference:'参考',account_reference:'账户参考',approximate_account_reference:'近似账户参考',unpriced:'未定价',partial_estimate:'部分估算',estimate:'估算',known:'已观察'})[v]||v||'未知';
const providerName=v=>({openai_codex_subscription:'OpenAI / ChatGPT 订阅',bailian_token_plan:'百炼 Token Plan',bailian_embedding_workspace:'百炼 Embedding 工作空间',krill:'Krill',gpu:'GPU',cloud_market_reference:'云市场参考'})[v]||v||'—';
const detailName=v=>({quota_usd:'估算套餐额度 / USD quota',quota_usd_lower:'额度下界 / USD quota',quota_usd_upper:'额度上界 / USD quota',cash_conversion_cny_per_quota_usd:'CNY / USD quota 换算系数',paid_cny:'已付套餐购入价 / CNY',package_paid_cny:'已付套餐购入价 / CNY',package_quota_usd:'套餐额度 / USD quota',tier_monthly_usd:'Pro 月费假设 / USD',selected_scenario:'选用场景',scenario_id:'选用场景',weekly_share:'等效周占比',allocated_cost_usd:'会员费分摊 / USD',api_reference_usd:'官方 API 参考 / USD',api_reference_cny:'官方 API 参考 / CNY',pricing_basis:'价格依据',package_quota_basis:'套餐额度计价假设',rate_conflict:'市场价与套餐价差异',monthly_price_cny:'月费参考 / CNY',weekly_credits:'每周 Credits 分母',credits_per_api_cny:'假设 Credits / API CNY',credits:'估算 Credits',observed_gpu_hours:'已观察 GPU 小时',estimated_gpu_hours:'估算 GPU 小时'})[v]||v;

function SourceLinks({ids,sources}){
  return <span className="expense-source-links">{list(ids).map(id=>{
    const source=sources.find(s=>s.id===id);
    return source?.url?<a key={id} href={source.url} target="_blank" rel="noreferrer">{source.title||id} ↗</a>:<span key={id}>{source?.title||id}</span>;
  })}</span>;
}

function Amount({value,lower,upper}){
  return <><strong>{cny(value)}</strong>{known(lower)&&known(upper)&&Number(lower)!==Number(upper)&&<small>情景范围 {cny(lower)} – {cny(upper)}</small>}</>;
}

export function ComponentTable({components,sources}){
  const [expanded,setExpanded]=useState(null);
  return <div className="table-wrap"><table className="expense-components"><thead><tr><th>资源组成 / Provider</th><th>纳入资源合计 / CNY</th><th>计价依据与公式</th><th>已计价 / 未定价计量单元</th><th>明细</th></tr></thead><tbody>{components.map((component,index)=>{
    const id=component.id||String(index);
    return <React.Fragment key={id}><tr><td><strong>{component.label||id}</strong><small>{providerName(component.provider)}</small><span className={'pill '+(component.status==='unpriced'?'amber':'blue')}>{statusName(component.status)}</span></td><td>{String(component.precision||'').includes('approximate')&&<span>约 </span>}<Amount value={component.amount_cny} lower={component.lower_cny} upper={component.upper_cny}/></td><td><span>{component.id==='krill'?'套餐额度 × 190 / 840':component.id==='gpu'?'运行 GPU·h × 参考单价':['openai_subscription','bailian_generation'].includes(component.id)?'当前账户窗口参考 · 不按模型分摊':component.id==='embedding'?'独立 Embedding 用量计价':'缺少归属或单价证据'}</span></td><td>{num(component.known_units,0)} / {num(component.unknown_units,0)}<small>{component.coverage_note||'计量覆盖与全实验费用完整度不同'}</small></td><td><button className="text-button" onClick={()=>setExpanded(expanded===id?null:id)} aria-expanded={expanded===id}>{expanded===id?'收起':'展开'}</button></td></tr>{expanded===id&&<tr><td colSpan="5"><div className="expense-component-detail"><p>{show(component.basis)}</p><p>{component.formula}</p><SourceLinks ids={component.source_ids} sources={sources}/>{component.details&&<dl>{Object.entries(component.details).map(([key,value])=><React.Fragment key={key}><dt>{detailName(key)}</dt><dd>{show(value)}</dd></React.Fragment>)}</dl>}{!component.details&&!list(component.source_ids).length&&<p className="subtle">详见下方版本与中文换算说明。</p>}</div></td></tr>}</React.Fragment>;
  })}</tbody></table>{!components.length&&<p className="subtle">资源组成尚未进入快照；没有把缺失项记为零。</p>}</div>;
}

function GpuCosts({gpu}){
  const [hardware,setHardware]=useState('all');
  const rows=list(gpu?.rows);
  const models=useMemo(()=>[...new Set(rows.map(r=>r.effective_gpu_model||r.reported_gpu_model||'unknown'))].sort(),[rows]);
  const filtered=rows.filter(r=>hardware==='all'||(r.effective_gpu_model||r.reported_gpu_model||'unknown')===hardware);
  return <section className="panel expense-gpu"><div className="section-head"><h3>GPU 资源时长、硬件与市场参考</h3><span className="pill blue">{rows.length} 个已记录任务</span></div><p className="subtle">硬件和市场单价可先确认；只有实测 GPU·h 才进入费用。生命周期上界可含排队与收集时间，仅作非实耗范围信息。</p>
    {list(gpu?.by_hardware).length>0&&<div className="table-wrap"><table className="expense-gpu-rollup"><thead><tr><th>原始标签 → 有效硬件</th><th>地域</th><th>任务数</th><th>已观察 GPU·h</th><th>生命周期上界 / GPU·h</th><th>市场参考卡 / 单价</th><th>参考费用 / CNY</th></tr></thead><tbody>{gpu.by_hardware.map((r,i)=><tr key={[r.reported_gpu_model,r.region,i].join('-')}><td>{r.reported_gpu_model&&r.reported_gpu_model!=='unknown'?r.reported_gpu_model:'硬件尚未回传'}<small>→ {r.effective_gpu_model&&r.effective_gpu_model!=='unknown'?r.effective_gpu_model:'硬件尚未回传'}</small></td><td>{({'cn-shanghai':'上海','cn-beijing':'北京',unknown:'地域未记录'})[r.region]||r.region||'地域未记录'}</td><td>{num(r.jobs,0)}</td><td>{num(r.observed_gpu_hours,3)}</td><td>{num(r.estimated_gpu_hours,3)}</td><td>{r.reference_gpu_model||'价格参考待核验'}<small>{r.reference_vendor||'—'}{known(r.rate_per_gpu_hour_cny)?` · ${cny(r.rate_per_gpu_hour_cny)} / GPU·h`:''}</small>{r.source_url&&<small><a href={r.source_url} target="_blank" rel="noreferrer">价格目录 ↗</a> · {r.source_as_of||'见价格版本'}</small>}</td><td>{cny(r.amount_cny)}</td></tr>)}</tbody></table></div>}
    <details className="expense-gpu-detail"><summary>任务时长、硬件来源与单价明细</summary><div className="filters"><label>有效硬件<select aria-label="费用 GPU 硬件" value={hardware} onChange={e=>setHardware(e.target.value)}><option value="all">全部硬件</option>{models.map(m=><option key={m} value={m}>{m}</option>)}</select></label></div><div className="table-wrap"><table className="expense-gpu-jobs"><thead><tr><th>任务 / 原始 GPU</th><th>有效硬件 / 证据</th><th>地域 / GPU 数</th><th>已观察 / 估算 GPU·h</th><th>运行上界 / 时点</th><th>参考厂商 / 硬件 / 单价</th><th>参考费用 / CNY</th></tr></thead><tbody>{filtered.map((r,i)=><tr key={r.job_id||i}><td><strong>{r.job_id||'未提供任务 ID'}</strong><small>{r.reported_gpu_model&&r.reported_gpu_model!=='unknown'?r.reported_gpu_model:'硬件待核验'}</small></td><td>{r.effective_gpu_model&&r.effective_gpu_model!=='unknown'?r.effective_gpu_model:'硬件待核验'}<small>{show(r.hardware_basis)}</small>{r.override_provenance&&<small>{show(r.override_provenance)}</small>}</td><td>{({'cn-shanghai':'上海','cn-beijing':'北京',unknown:'地域未记录'})[r.region]||r.region||'地域未记录'}<small>{num(r.gpus,0)} GPU</small></td><td>{num(r.observed_gpu_hours,3)} / {num(r.estimated_gpu_hours,3)}<small>{show(r.runtime_basis)}</small></td><td>{num(r.runtime_upper_gpu_hours,3)} GPU·h<small>{r.gpu_hours_as_of||'时点未知'}</small></td><td>{r.reference_vendor||r.vendor||'参考厂商未核验'}<small>{r.reference_gpu_model||r.sku||'参考卡 / SKU 未核验'}{r.proxy_status?' · '+r.proxy_status:''}</small><small>{known(r.rate_per_gpu_hour_cny)?cny(r.rate_per_gpu_hour_cny)+' / GPU·h':'单价未知'}</small>{(r.pricing_region||r.billing_mode)&&<small>{r.pricing_region||'价格地域未知'} · {r.billing_mode||'计费模式未知'}</small>}{r.source_url&&<small><a href={r.source_url} target="_blank" rel="noreferrer">价格来源 ↗</a> · {r.source_as_of||'见价格版本'}</small>}</td><td>{cny(r.amount_cny)}<small>{r.reason||statusName(r.status)}</small></td></tr>)}</tbody></table>{!filtered.length&&<p className="subtle">尚无符合条件的 GPU 资源回执。</p>}</div></details><details><summary>GPU 时长与代理计价规则</summary><p className="footnote">GPU·h = GPU 数量 × 运行小时；若官方单价按整实例给出，先除以每实例 GPU 数，不能再重复乘卡数。相近硬件参考按用户授权作为估算场景，实际硬件与价格来源硬件保持独立；会员折扣、地域及配置限制按来源记录。会员低价仅为价格情景，不能作为H100代理真实价格下界或置信区间。缺少可靠参考时仍保留未知。这里只展示既有任务，无新增探测任务。</p></details></section>;
}

export default function ExpensesPane({snapshot,onToken}){
 const expenses=snapshot?.expenses;if(!expenses)return <section className="panel">等待费用快照</section>;
 if(expenses.model_billing)return <div className="expenses-pane"><ModelBillingPane billing={expenses.model_billing}/><section className="panel billing-gpu-compact"><h3>GPU 资源</h3><div className="table-wrap"><table><thead><tr><th>显卡 / 集群</th><th>作业数</th><th>GPU·h</th><th>单价 / GPU·h</th><th>费用</th></tr></thead><tbody>{(expenses.gpu?.by_hardware||[]).map((r,i)=><tr key={i}><td>{r.effective_gpu_model&&r.effective_gpu_model!=='unknown'?r.effective_gpu_model:'型号待回传'}<small>{({'cn-beijing':'北京','cn-shanghai':'上海','cn-baoding':'保定'})[r.region]||r.region}</small></td><td>{r.jobs}</td><td>{known(r.observed_gpu_hours)?num(r.observed_gpu_hours,2):'时长待回传'}</td><td>{cny(r.rate_per_gpu_hour_cny)}</td><td>{known(r.amount_cny)?cny(r.amount_cny):'—'}</td></tr>)}</tbody></table></div><details><summary>作业明细</summary><GpuCosts gpu={expenses.gpu}/></details></section></div>;
 const parts=expensePartition(expenses),sources=list(expenses.source_catalog);
 return <div className="expenses-pane">
  <section className="expense-hero"><div><span className="expense-eyebrow">全部资源 · 已知部分参考</span><h2>约 {cny(expenses.selected_subtotal_cny)}</h2><p>账户窗口参考 + 已记录 Token 消耗等效 + GPU 市场参考；不是实付账单。</p></div><div className="expense-scope"><span>未定价组成</span><strong>{list(expenses.unpriced_components).length} 项</strong><small>未计入已知小计</small></div></section>
  <section className="panel token-total-link"><div><h3>Token 总计</h3><strong>{parts.hasTokenAmount?cny(parts.tokenTotal):'尚无可计价用量'}</strong><p className="subtle">含共享账户参考，每个账户只计一次。</p></div><button onClick={onToken}>查看 Token 消耗及费用 →</button></section>
  <ExpenseCharts snapshot={snapshot} section="resources"/>
  <section className="panel"><h3>其他资源费用</h3><ComponentTable components={parts.other} sources={sources}/></section>
  <GpuCosts gpu={expenses.gpu}/>
  <section className="panel"><div className="links"><a href="/api/expenses.json" download>费用 JSON ↗</a><a href="/api/expenses.csv" download>费用 CSV ↗</a><a href="/docs/token-cost-accounting">计价说明 ↗</a></div><details><summary>范围、未定价项与来源</summary><p>同源快照 {snapshot.snapshot_id} · 计价 {expenses.version} · {expenses.as_of}</p><p>目录 {expenses.catalog_sha256}</p>{list(expenses.unpriced_components).map((c,i)=><p key={i}>{c.label}：{c.reason}</p>)}{list(expenses.exclusions).map((x,i)=><p key={i}>{show(x)}</p>)}<SourceLinks ids={sources.map(s=>s.id)} sources={sources}/></details></section>
 </div>;
}
