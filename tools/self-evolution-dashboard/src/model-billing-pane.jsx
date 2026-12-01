import React,{useState} from 'react';
import {tokenMillions} from './token-format.mjs';
import './model-billing-pane.css';
const money=x=>x==null?'—':'¥'+x.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2});
const percent=x=>x==null?'—':(x*100).toLocaleString('zh-CN',{maximumFractionDigits:2})+'%';
const colors=['#248b79','#7299bd','#d7aa5a','#967ec0','#b27979','#83958b'];
export default function ModelBillingPane({billing,compact=false}){
  const [measure,setMeasure]=useState('actual_cny');
  if(!billing)return null;
  const rows=billing.models,denominator=rows.reduce((s,r)=>s+(r[measure]||0),0);
  const categories=billing.categories,categoryTotal=categories.reduce((s,r)=>s+(r[measure]||0),0);
  let cursor=0;
  const gradient=categories.map((r,i)=>{const start=cursor;cursor+=categoryTotal?(r[measure]||0)/categoryTotal*100:0;return `${colors[i]} ${start}% ${cursor}%`;}).join(',');
  const amount=x=>measure==='actual_cny'?money(x):tokenMillions(x);
  return <div className="model-billing">
    <div className="billing-totals"><article><span>实际价格</span><strong>{money(billing.actual_cny)}</strong></article><article><span>名义价格 · API 原价</span><strong>{money(billing.nominal_cny)}</strong></article><article><span>模型用量</span><strong>{tokenMillions(billing.total_tokens,false)} <small>M tokens</small></strong></article></div>
    <div className="billing-workspace"><section className="panel billing-models"><div className="section-head"><h3>模型费用</h3><a className="subtle" href="/api/expenses.csv" download>人民币 · 导出表格 ↓</a></div><div className="table-wrap"><table><thead><tr><th>模型名</th><th>用量</th><th>名义价格</th><th>折扣比率</th><th>实际价格</th></tr></thead><tbody>{rows.map((r,i)=><tr key={r.id}><td><strong><i style={{background:colors[i%colors.length]}}/>{r.model}</strong><small>{r.categories.map(c=>({orchestration:'Controller / RSI',evaluated:'被进化模型',unassigned:'待归属'})[c]).join(' · ')}</small></td><td><strong>{tokenMillions(r.total_tokens)}</strong><small>输入 {tokenMillions(r.input_tokens)} · 输出 {tokenMillions(r.output_tokens)}</small></td><td>{money(r.nominal_cny)}</td><td>{percent(r.discount)}</td><td><strong>{money(r.actual_cny)}</strong>{r.unknown_units>0&&<small>{r.unknown_units} 条用量待补</small>}</td></tr>)}</tbody><tfoot><tr><td>合计</td><td>{tokenMillions(billing.total_tokens)}</td><td>{money(billing.nominal_cny)}</td><td>{percent(billing.nominal_cny?billing.actual_cny/billing.nominal_cny:null)}</td><td>{money(billing.actual_cny)}</td></tr></tfoot></table></div></section>
    {!compact&&<div className="billing-comparison"><div className="billing-chart-controls"><span>占比</span><div role="group" aria-label="占比口径"><button aria-pressed={measure==='actual_cny'} onClick={()=>setMeasure('actual_cny')}>费用</button><button aria-pressed={measure==='total_tokens'} onClick={()=>setMeasure('total_tokens')}>Tokens</button></div></div><div className="billing-charts">
      <section className="panel"><h3>编排与被进化模型</h3><div className="billing-role-chart"><div className="billing-donut" role="img" aria-label={categories.map(r=>r.label+' '+percent(categoryTotal?(r[measure]||0)/categoryTotal:0)).join('，')} style={{background:categoryTotal?`conic-gradient(${gradient})`:'#e6eeeb'}}><div><small>{measure==='actual_cny'?'费用合计':'Token 合计'}</small><strong>{amount(categoryTotal)}</strong></div></div><div className="billing-legend">{categories.map((r,i)=><div key={r.id}><i style={{background:colors[i]}}/><span>{r.label}<small>{amount(r[measure])}</small></span><strong>{percent(categoryTotal?(r[measure]||0)/categoryTotal:0)}</strong></div>)}</div></div></section>
      <section className="panel"><h3>模型占比</h3><div className="billing-bars">{rows.map((r,i)=>{const share=denominator?(r[measure]||0)/denominator:0;return <div key={r.id}><div><span title={r.model}>{r.model}</span><strong>{percent(share)}</strong></div><div className="billing-bar-track"><i style={{width:share*100+'%',background:colors[i%colors.length]}}/></div></div>;})}</div></section>
    </div></div>}
    </div>
  </div>;
}
