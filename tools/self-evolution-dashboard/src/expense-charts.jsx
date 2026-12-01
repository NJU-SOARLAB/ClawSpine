import {tokenMillions} from './token-format.mjs';
import React, {useEffect, useMemo, useState} from 'react';
import {list, finite, number, axisNumber, money, percent, instant, dateLabel, palette, componentColor, timeDomain, lineSegments, knownDonutSegments, tokenPlotValue, trendsQuery, pinnedToSnapshot, tokenDisplayBucket, matchesTrendQuery, readableBasis, gpuDisplayLabel, quotaPoolPresentation, maximumValue} from './expense-chart-view.mjs';
import './expense-charts.css';
import {markerPoints} from './chart-markers.mjs';
import {chartPartition} from './review-presentation.mjs';

const providerName = value => ({openai_codex_subscription:'OpenAI 订阅', bailian_token_plan:'百炼 Token Plan', bailian_embedding_workspace:'百炼 Embedding', krill:'Krill', gpu:'GPU'})[value] || value || '来源未知';
const statusName = value => ({observed:'已观察', known:'已知', reference:'参考', estimated:'估算', approximate:'近似', partial:'部分已知', partial_estimate:'部分估算', missing:'缺失', unknown:'未知', unpriced:'未定价', no_proven_activity:'活动未获证实'})[value] || readableBasis(value);
const annotationName = value => ({basis_change:'价格口径变化', price_basis_change:'价格口径变化', price_version_change:'价格版本变化', quota_observation:'配额读数变化', quota_observation_backfill:'配额补录', backfill:'迟到记录 / 补录', coverage_change:'覆盖变化', creditpool_change:'账户池变化', credit_pool_change:'账户池变化', baseline:'初始参考点', first_observation:'首次观察', quota_adjustment:'账户参考变化'})[value] || value;
const joined = value => Array.isArray(value) ? value.join(' · ') : value === null || value === undefined ? '未知' : String(value);

function Empty({title='尚无可核验数据', children}) {
  return <div className="expense-chart-empty" role="status"><strong>{title}</strong><p>{children || '保留未知状态；后续真实观察会随 Dashboard 快照更新。'}</p></div>;
}

function Tooltip({tip, hint='悬停、轻触或用 Tab 聚焦数据点，查看数值、时点与依据。'}) {
  return <div className="expense-chart-tooltip" data-active={Boolean(tip)} aria-live="polite" role="status">{tip ? <><strong>{tip.title}</strong>{list(tip.lines).map((line, index) => <span key={index}>{line}</span>)}</> : hint}</div>;
}

function Legend({items}) {
  return <ul className="expense-chart-legend" aria-label="图例">{items.map((item,index) => <li key={item.id || index}><i className="expense-chart-swatch" style={{background:item.color}} aria-hidden="true"/>{item.label}</li>)}</ul>;
}

function Card({title, unit, description, children, className=''}) {
  return <section className={`expense-chart-card ${className}`} aria-label={title}><div className="expense-chart-card-head"><h3>{title}</h3>{unit && <span className="expense-chart-unit">{unit}</span>}</div>{description && <p className="expense-chart-card-description">{description}</p>}{children}</section>;
}

function touchHandlers(tip, setTip) {
  return {onMouseEnter:() => setTip(tip), onMouseLeave:() => setTip(null), onFocus:() => setTip(tip), onBlur:() => setTip(null), onClick:() => setTip(tip)};
}

/** Straight SVG segments only. Null points and basis segment changes break paths. */
function TimePlot({label, series, range, unit, formatValue=number, pointOnly=false, fixedMax, height=220, empty, annotations=[]}) {
  const [tip, setTip] = useState(null);
  const [selectedPoints, setSelectedPoints] = useState({});
  const plotted = series.map(row => ({...row, validPoints: row.points.filter(point => finite(point.value) && instant(point.at)!==null)}));
  const dense = plotted.filter(row => row.validPoints.length > 240);
  const pointTip = (row, point) => ({title:`${row.label} · ${formatValue(point.value)}${unit?' '+unit:''}`, lines:[`${dateLabel(point.at,true)} UTC+8`,...list(point.details)]});
  const width=560, left=55, right=15, top=16, bottom=39;
  const allPoints=series.flatMap(row => row.points);
  const valid=allPoints.filter(point => finite(point.value) && instant(point.at)!==null);
  if (!valid.length) return <Empty>{empty}</Empty>;
  const [start,end]=timeDomain(allPoints.map(point => point.at),range);
  const maximum=fixedMax || maximumValue(valid.map(point => Number(point.value)),1)*1.12;
  const x=at=>left+(instant(at)-start)/(end-start)*(width-left-right);
  const y=value=>height-bottom-Number(value)/maximum*(height-top-bottom);
  return <div className="expense-chart-plot"><svg className="expense-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
    <title>{`${label}。单位 ${unit}。大刻度 k = 千，M = 百万。时间 UTC+8；缺失点与价格口径断点不连线。`}</title>
    {[0,.25,.5,.75,1].map(fraction=><g key={fraction}><line className="chart-grid-line" x1={left} x2={width-right} y1={y(maximum*fraction)} y2={y(maximum*fraction)}/><text className="chart-axis-label" textAnchor="end" x={left-8} y={y(maximum*fraction)+3}>{axisNumber(maximum*fraction)}</text></g>)}
    {[0,.5,1].map(fraction=><text className="chart-axis-label" key={fraction} textAnchor={fraction===0?'start':fraction===1?'end':'middle'} x={left+(width-left-right)*fraction} y={height-15}>{dateLabel(start+(end-start)*fraction,end-start<120000)}</text>)}
    {annotations.filter(item=>instant(item.at)!==null && instant(item.at)>=start && instant(item.at)<=end).slice(-40).map((item,index)=><line key={index} x1={x(item.at)} x2={x(item.at)} y1={top} y2={height-bottom} stroke="#c99d62" strokeDasharray="3 5" opacity=".55"><title>{`${annotationName(item.kind)} · ${item.note}`}</title></line>)}
    {plotted.map((row,index)=><g key={row.id||index}>{!pointOnly&&lineSegments(row.points).filter(segment=>segment.length>1).map((segment,j)=><path key={j} fill="none" stroke={row.color} strokeWidth={row.emphasis?2.7:1.7} strokeLinejoin="round" d={segment.map((point,k)=>`${k?'L':'M'}${x(point.at)},${y(point.value)}`).join(' ')}/>)}{markerPoints(row.validPoints).map((point,j)=>{
      const content={title:`${row.label} · ${formatValue(point.value)}${unit?' '+unit:''}`,lines:[`${dateLabel(point.at,true)} UTC+8`,...list(point.details)]};
      return <g key={j} className="chart-interactive" tabIndex="0" role="img" aria-label={[content.title,...content.lines].join('；')} {...touchHandlers(content,setTip)}><circle cx={x(point.at)} cy={y(point.value)} r={pointOnly?5:row.emphasis?4:3} fill={row.color} stroke="#fff" strokeWidth="1.5"/><circle cx={x(point.at)} cy={y(point.value)} r="8" fill="transparent" stroke="none"/><title>{[content.title,...content.lines].join('；')}</title></g>;
    })}</g>)}
  </svg>{dense.length>0&&<div className="chart-observation-browser"><p className="subtle">密集观测以首尾和局部极值标记展示；折线保留全部原始点与断点。拖动或用方向键逐条查看所有观测，完整记录仍可导出。</p>{dense.map((row,index)=>{const id=row.id||String(index),last=row.validPoints.length-1,selected=Math.min(selectedPoints[id]??last,last),point=row.validPoints[selected];return <label key={id}>{row.label} · {selected+1} / {row.validPoints.length}<input type="range" min="0" max={last} step="1" value={selected} aria-label={`${row.label} 全部观测点`} onFocus={()=>setTip(pointTip(row,point))} onChange={event=>{const value=Number(event.target.value);setSelectedPoints(previous=>({...previous,[id]:value}));setTip(pointTip(row,row.validPoints[value]));}}/><span>{dateLabel(point.at,true)} · {formatValue(point.value)} {unit}</span></label>;})}</div>}<Tooltip tip={tip}/></div>;
}

function Bars({label, buckets, series, range, unit, formatter=number, axisFormatter=axisNumber, getValue=(row,key)=>row[key], tipLines=()=>[], empty}) {
  const [tip,setTip]=useState(null);
  const width=560,height=220,left=55,right=15,top=16,bottom=39;
  const rows=buckets.map(bucket=>({...bucket,values:series.map(item=>({ ...item,value:getValue(bucket,item.key)}))}));
  const knownRows=rows.filter(row=>row.values.some(item=>finite(item.value)));
  if(!knownRows.length)return <Empty>{empty}</Empty>;
  const [start,end]=timeDomain(rows.flatMap(row=>[row.start_at,row.end_at]),range);
  const maximum=maximumValue(knownRows.map(row=>row.values.reduce((sum,item)=>sum+(finite(item.value)?Number(item.value):0),0)),1)*1.12;
  const x=at=>left+(instant(at)-start)/(end-start)*(width-left-right),y=value=>height-bottom-value/maximum*(height-top-bottom);
  return <div className="expense-chart-plot"><svg className="expense-chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}><title>{`${label}。单位 ${unit}；${unit.startsWith('M Token')?'M = 百万 Token':'大刻度 k = 千，M = 百万'}；缺失桶保留间隔，斜线表示部分组成未知。`}</title>
    {[0,.25,.5,.75,1].map(f=><g key={f}><line className="chart-grid-line" x1={left} x2={width-right} y1={y(maximum*f)} y2={y(maximum*f)}/><text className="chart-axis-label" textAnchor="end" x={left-8} y={y(maximum*f)+3}>{axisFormatter(maximum*f)}</text></g>)}
    {[0,.5,1].map(f=><text className="chart-axis-label" key={f} textAnchor={f===0?'start':f===1?'end':'middle'} x={left+(width-left-right)*f} y={height-15}>{dateLabel(start+(end-start)*f,end-start<120000)}</text>)}
    {rows.map((row,index)=>{
      if(instant(row.start_at)===null||instant(row.end_at)===null)return null;
      const barWidth=Math.max(1,x(row.end_at)-x(row.start_at)-2), partial=row.values.some(item=>!finite(item.value));
      const total=row.values.reduce((sum,item)=>sum+(finite(item.value)?Number(item.value):0),0);
      const content={title:`${dateLabel(row.start_at)} — ${dateLabel(row.end_at)}`,lines:[...row.values.map(item=>`${item.label}：${finite(item.value)?`${formatter(item.value)} ${unit}`:'未知'}`),...tipLines(row),...(row.partial?[`部分时间桶：截至 ${dateLabel(row.effective_end_at,true)} UTC+8；速率按实际覆盖分钟计算。`]:[]), ...(partial?['部分组成未知；已知部分不代表完整活动。']:[])]};
      let accumulated=0;
      return <g key={index} tabIndex="0" role="img" className="chart-interactive" aria-label={[content.title,...content.lines].join('；')} {...touchHandlers(content,setTip)}>{row.values.map((item,j)=>{
        if(!finite(item.value)||Number(item.value)===0)return null;
        const base=accumulated;accumulated+=Number(item.value);
        return <rect key={j} x={x(row.start_at)+1} y={y(accumulated)} width={barWidth} height={Math.max(.8,y(base)-y(accumulated))} rx="1" fill={item.color}/>;
      })}{partial&&<line x1={x(row.start_at)+1} x2={x(row.start_at)+barWidth+1} y1={height-bottom+4} y2={height-bottom+1} stroke="#aa8a51" strokeWidth="2"/>}<rect x={x(row.start_at)} y={Math.min(y(total),height-bottom-14)} width={barWidth+2} height={Math.max(14,height-bottom-y(total))} fill="transparent"/><title>{[content.title,...content.lines].join('；')}</title></g>;
    })}
  </svg><Tooltip tip={tip}/></div>;
}

function Annotations({items}) {
  if(!items.length)return null;
  return <details className="expense-chart-annotations"><summary>{items.length} 条口径 / 覆盖 / 账户观察说明</summary><ul>{items.slice(-30).map((item,index)=><li key={index}>{item.at&&`${dateLabel(item.at)} · `}{annotationName(item.kind)}{item.note&&`：${item.note}`}{finite(item.amount_cny)&&`（参考调整 ${money(item.amount_cny)}，不计入新增支出）`}</li>)}</ul>{items.length>30&&<p>仅显示最近 30 条；完整记录见 JSON 导出。</p>}</details>;
}

function CostCurve({cost={},range,annotations=[]}) {
  const anchors=list(cost.anchors),latest=cost.latest_anchor||anchors.at(-1);
  const components=[...new Map(anchors.flatMap(anchor=>list(anchor.components)).map(item=>[item.id,item])).values()];
  const series=components.map((component,index)=>({id:component.id,label:(component.label||component.id)+(anchors.some(anchor=>finite(list(anchor.components).find(row=>row.id===component.id)?.amount_cny))?'':'（未定价）'),color:componentColor(component.id,index),points:anchors.map(anchor=>{
    const item=list(anchor.components).find(row=>row.id===component.id);
    return {at:anchor.at,value:item?.amount_cny,segment:anchor.segment_id,details:[statusName(item?.status),`依据：${readableBasis(item?.basis)}`,`来源记录 ${list(item?.source_ids).length} 项，见计量与数据来源`]};
  })}));
  series.push({id:'total',label:'已知部分合计',color:'#244e48',emphasis:true,points:anchors.map(anchor=>({at:anchor.at,value:anchor.total_cny,segment:anchor.segment_id,details:['对应图表所选快照，标识见计量与数据来源', '所选资源估值；账户参考与实验累计资源混合范围',...(anchor.outside_selected_window?['此为所选时间窗之外最近的真实锚点；未外推到当前时间。']:[]),...list(anchor.break_reasons).map(reason=>`断点：${joined(reason)}`)]}))});
  return <Card title="资源等效累计参考" unit="CNY · 已知部分" description="以当前版本的选定口径记录资源参考值。账户累计读数与实验累计资源具有不同范围，不代表实际账单。">
    <div className="expense-chart-stat">{money(latest?.total_cny)}<small>{latest?.at?`${dateLabel(latest.at)} 最新锚点`:'等待首个锚点'}</small></div>
    <TimePlot label="资源等效累计参考折线图" series={series} range={range} unit="CNY" annotations={annotations}/><Legend items={series}/>
    {anchors.length===1&&<p className="expense-chart-caution">当前有 1 个可比初始点。真实后续快照会逐步形成曲线；旧版高估金额未接入本趋势。</p>}
    {!cost.header_matches_latest&&<p className="expense-chart-caution">页首与此处最新锚点的范围或估值时点不同，不能直接对齐。以上金额仅对应所标锚点。</p>}
    <p className="expense-chart-note">{cost.notice||'价格口径、账户池或覆盖范围变化会断开连线；未定价组成不绘成零。曲线仅表达可比已知部分。'}</p>
  </Card>;
}

function IncrementChart({cost={},range,annotations=[]}) {
  const [mode,setMode]=useState('increment');
  const intervals=list(cost.intervals), key=mode==='rate'?'rate_cny_per_hour':'increment_cny';
  const adjustments=(list(cost.adjustments).length?list(cost.adjustments):intervals.flatMap(row=>list(row.adjustments).map(item=>({...item,at:item.at||row.end_at})))).concat(annotations);
  return <Card title="可归因资源增量" unit={mode==='rate'?'CNY / h':'CNY / 桶'} description="仅显示有事件时间的 Krill / 独立 Embedding 已知参考增量；GPU 与账户配额参考不进入这些柱形。">
    <div className="expense-chart-local-controls"><label>增量视图<select aria-label="费用增量视图" value={mode} onChange={event=>setMode(event.target.value)}><option value="increment">每桶参考增量</option><option value="rate">每小时参考速率</option></select></label></div>
    <Bars label="可归因资源增量柱形图" buckets={intervals} range={range} series={[{key,label:'可归因已知部分',color:palette[0]}]} unit={mode==='rate'?'CNY / h':'CNY'} formatter={value=>number(value,4)} tipLines={row=>[statusName(row.status), ...list(row.components).map(item=>`${item.id}：${money(item.amount_cny)}`), ...list(row.adjustments).map(item=>`${annotationName(item.kind)}：${item.note||'参考调整不计入柱形'}`)]} empty="尚无当前口径激活后的可归因金额增量。初始账户参考值不会被当成这段时间的新支出。"/>
    <Annotations items={adjustments}/><p className="expense-chart-caution">{cost.increment_notice||'仅含有可靠事件时间的 Krill / 独立 Embedding 已知参考；不含 GPU、账户配额参考与初始估值。因此柱形之和不等于累计参考曲线的变化量。'}</p><p className="expense-chart-note">间隔空白表示缺少已证实的活动金额，不能解读为零支出。账户参考额不摊入首个 15 分钟桶。</p>
  </Card>;
}

function Donut({segments=[],subtotal,label='费用组成环形图',centerLabel='已知部分 / CNY',valueFormatter=money,amountKey='amount_cny'}) {
  const [tip,setTip]=useState(null);
  const rows=knownDonutSegments(segments.map(item=>({...item,amount_cny:item[amountKey]})),subtotal);
  if(!finite(subtotal)||Number(subtotal)<=0)return <Empty title={finite(subtotal)?'已知部分暂为零':'已知小计尚不可用'}>零值不生成伪扇区；未知组成保持未定价状态。</Empty>;
  const circumference=2*Math.PI*70;let offset=0;
  return <><div className="expense-chart-donut-layout"><svg className="expense-chart-donut expense-chart-svg" viewBox="0 0 200 200" role="img" aria-label={label}><title>{`${label}。分母仅为已知小计；未知组成没有扇区。`}</title><circle cx="100" cy="100" r="70" fill="none" stroke="#edf2f3" strokeWidth="27"/>{rows.map((item,index)=>{
    const fraction=Math.min(Math.max(item.fraction||0,0),1),dash=fraction*circumference,position=offset;offset+=dash;
    const content={title:item.label||item.id,lines:[`${valueFormatter(item.amount_cny)} · ${percent(item.fraction)} 的已知部分`,`依据：${readableBasis(item.basis)}`,`${statusName(item.status)} · 来源记录 ${list(item.source_ids).length} 项（见计量与数据来源）`]};
    return <circle className="chart-interactive" key={item.id||index} cx="100" cy="100" r="70" fill="none" stroke={item.color} strokeWidth="27" strokeDasharray={`${dash} ${circumference-dash}`} strokeDashoffset={-position} transform="rotate(-90 100 100)" tabIndex="0" role="img" aria-label={[content.title,...content.lines].join('；')} {...touchHandlers(content,setTip)}><title>{[content.title,...content.lines].join('；')}</title></circle>;
  })}<text x="100" y="99" textAnchor="middle">{valueFormatter(subtotal)}</text><text className="donut-subtitle" x="100" y="117" textAnchor="middle">{centerLabel}</text></svg><ul className="expense-chart-donut-list">{rows.map((item,index)=>{
    const content={title:item.label||item.id,lines:[`${valueFormatter(item.amount_cny)} · ${percent(item.fraction)} 的已知部分`,`依据：${readableBasis(item.basis)}`,`${statusName(item.status)} · 来源记录 ${list(item.source_ids).length} 项（见计量与数据来源）`]};
    return <li key={item.id||index}><button type="button" {...touchHandlers(content,setTip)}><i className="expense-chart-swatch" style={{background:item.color}} aria-hidden="true"/><span>{item.label||item.id}<b>{valueFormatter(item.amount_cny)} <em>· {percent(item.fraction)}</em></b></span></button></li>;
  })}</ul></div><Tooltip tip={tip}/></>;
}

function CostComposition({composition={}}) {
  const excluded=list(composition.excluded),segments=list(composition.segments);
  return <Card title="已知费用组成" unit="占已知小计的比例" description="仅包含本快照选定组成。API 比较价不再相加；未知或未定价组成没有扇区。"><Donut segments={segments} subtotal={composition.subtotal_cny}/><div className="expense-chart-exclusions">已知组成 {number(composition.known_components,0)} / 全部组成 {number(composition.total_components,0)} · {excluded.length} 项未完整计价{excluded.length>0&&<ul>{excluded.map((item,index)=><li key={item.id||index}>{item.label||item.id}：{readableBasis(item.reason)}{finite(item.unknown_units)&&` · ${number(item.unknown_units,0)} 个未定价单元`}</li>)}</ul>}</div><p className="expense-chart-note">账户订阅参考、Krill 套餐、独立 Embedding 与 GPU 只按各自选定口径计入一次。</p></Card>;
}

function TokenChart({tokens={},range,query,setQuery}) {
  const [mode,setMode]=useState('rate'),[dimension,setDimension]=useState('model');
  const dimensions=tokens.dimensions||{},buckets=list(tokens.buckets);
  const keys=mode==='total'?[{key:'total_tokens',label:'已知 Token 合计',color:palette[1]}]:mode==='requests'?[{key:'request_count',label:'请求',color:palette[1]}]:mode==='cache'?[{key:'cache_hit_ratio',label:'缓存读取 / 输入',color:palette[2]}]:[{key:'ordinary_input_tokens',label:'普通输入',color:palette[1]},{key:'cached_read_tokens',label:'缓存读取',color:palette[0]},{key:'cache_write_tokens',label:'缓存写入',color:palette[2]},{key:'output_tokens',label:'输出（含推理）',color:palette[3]},{key:'unsplit_input_tokens',label:'输入（未拆分部分）',color:palette[6]},{key:'unclassified_total_tokens',label:'Token（输入/输出未拆分）',color:palette[7]}];
  const unit=mode==='rate'?'M Token / min':mode==='requests'?'请求 / 桶':mode==='cache'?'%':'M Token / 桶';
  const composition=useMemo(()=>{
    const grouped=new Map();
    for(const row of list(tokens.composition)){
      if(!finite(row.total_tokens))continue;
      const id=row[dimension]||'unknown',previous=grouped.get(id)||0;grouped.set(id,previous+Number(row.total_tokens));
    }
    return [...grouped].map(([id,total_tokens])=>({id,label:dimension==='provider'?providerName(id):id,total_tokens,basis:'已知输入 + 输出；缓存与推理不重复加入',status:'observed',source_ids:['事件计量']}));
  },[tokens.composition,dimension]);
  const total=composition.reduce((sum,row)=>sum+row.total_tokens,0);
  const coverage=tokens.coverage||{};
  return <Card title="Token 用量趋势" unit={mode==='composition'?'已知 Token 组成':unit} description="按事件发生时间分桶。缓存读写属于输入，推理已包含在输出；Embedding 保持独立来源。">
    <div className="expense-chart-local-controls"><label>Provider<select aria-label="趋势 Provider" value={query.provider} onChange={event=>setQuery(current=>({...current,provider:event.target.value,model:'all'}))}><option value="all">全部 Provider</option>{list(dimensions.providers).map(item=>{const value=typeof item==='string'?item:item.id||item.provider;return <option key={value} value={value}>{providerName(value)}</option>;})}</select></label><label>模型<select aria-label="趋势模型" value={query.model} onChange={event=>setQuery(current=>({...current,model:event.target.value}))}><option value="all">全部模型</option>{list(dimensions.models).map(item=>{const value=typeof item==='string'?item:item.id||item.model;return <option key={value} value={value}>{value}</option>;})}</select></label><label>计量视图<select aria-label="Token 计量视图" value={mode} onChange={event=>setMode(event.target.value)}><option value="rate">M Token / 分钟</option><option value="interval">M Token / 时间桶</option><option value="total">已知 M Token 合计 / 时间桶</option><option value="requests">请求数 / 时间桶</option><option value="cache">缓存命中比例</option><option value="composition">模型 / Provider 组成</option></select></label>{mode==='composition'&&<label>组成维度<select aria-label="Token 组成维度" value={dimension} onChange={event=>setDimension(event.target.value)}><option value="model">模型</option><option value="provider">Provider</option></select></label>}</div>
    {mode==='composition'?<Donut label="已知 Token 组成环形图" segments={composition} subtotal={total} amountKey="total_tokens" centerLabel="已知 Token" valueFormatter={tokenMillions}/>:<Bars label="Token 用量趋势柱形图" buckets={buckets} range={range} series={keys} unit={unit} formatter={mode==='requests'||mode==='cache'?number:v=>tokenMillions(v,false)} axisFormatter={mode==='requests'||mode==='cache'?axisNumber:v=>tokenMillions(v,false)} getValue={(row,key)=>mode==='cache'?(finite(row[key])?Number(row[key])*100:null):tokenPlotValue(tokenDisplayBucket(row),key,mode,range?.bucket_minutes)} tipLines={row=>[`${statusName(row.status)} · 未知用量 ${number(row.unknown_usage_units,0)} 单元 · 缓存拆分未知 ${number(row.cache_breakdown_unknown_units,0)} 单元`,`输入 ${tokenMillions(row.input_tokens)}；输出 ${tokenMillions(row.output_tokens)}；合计 ${tokenMillions(row.total_tokens)}`,`缓存命中 ${percent(row.cache_hit_ratio)}`]} empty="这个时间范围 / 筛选组合尚无已知用量事件。未知 Usage 不等于没有活动。"/>}
    {mode!=='composition'&&<Legend items={keys.map(item=>({...item,id:item.key}))}/>}<p className="expense-chart-note">{tokens.notice||'普通输入 = 输入 − 缓存读取 − 已知缓存写入。缓存拆分未知时以单独完整输入柱展示，不与缓存子集相加。父子请求与累计计数沿用统一去重结果。'}</p><p className="expense-chart-note">灰色输入为未拆分余量，与已知缓存子集互斥；普通输入仅在缓存读写均已知时标记。已知输入不会因拆分缺失而丢失。</p>{Number(coverage.untimed_accounting_units)>0&&<p className="expense-chart-caution">{number(coverage.untimed_accounting_units,0)} 个单元、{tokenMillions(coverage.untimed_known_tokens)} 已知 Token 缺少可信请求时点，未放入时间桶。来源：{list(coverage.untimed_reasons).map(readableBasis).join('；')}。</p>}<p className="expense-chart-note">用量覆盖：{finite(coverage.known_usage_units)?`${number(coverage.known_usage_units,0)} 已知单元 · `:''}{finite(coverage.unknown_usage_units)?`${number(coverage.unknown_usage_units,0)} 未知单元`:'缺失用量保持未知'}。速率分母为桶起止时间的分钟数；部分桶按实际可用时长。Token 筛选不改动账户费用组成。</p>
  </Card>;
}

function GpuChart({gpu={}}) {
  const [mode,setMode]=useState('hours'),[tip,setTip]=useState(null),groups=list(gpu.groups);
  const valueOf=row=>mode==='cost'?row.amount_cny:row.observed_gpu_hours;
  const maximum=maximumValue(groups.map(row=>finite(valueOf(row))?Number(valueOf(row)):0),mode==='hours'?maximumValue(groups.map(row=>finite(row.estimated_gpu_hours)?Number(row.estimated_gpu_hours):0),1):1);
  return <Card title="GPU 时长与参考费用" unit={mode==='hours'?'GPU·h':'CNY · 市场参考'} description="截至当前快照的累计卡时与参考费用，不受上方时间窗口影响。实际卡型与价格参考卡型分别展示；排队时间不计入。"><div className="expense-chart-local-controls"><label>GPU 视图<select aria-label="GPU 图表视图" value={mode} onChange={event=>setMode(event.target.value)}><option value="hours">每种实际卡型的 GPU 小时</option><option value="cost">已选市场参考费用</option></select></label></div>{groups.length?<div className="expense-chart-horizontal" role="img" aria-label="GPU 时长及市场参考条形图">{groups.map((row,index)=>{
    const value=valueOf(row),estimated=mode==='hours'&&finite(row.estimated_gpu_hours)?Number(row.estimated_gpu_hours):null;
    const content={title:gpuDisplayLabel(row),lines:[`实际硬件：${row.effective_gpu_model==='unknown'?'待确认':row.effective_gpu_model||'未知'}；原始标签：${row.reported_gpu_model==='unknown'?'待确认':row.reported_gpu_model||'未知'}`,`价格参考硬件：${row.reference_gpu_model||'未知'}`,`已观察 ${number(row.observed_gpu_hours,3)} GPU·h；估算 ${number(row.estimated_gpu_hours,3)} GPU·h`,`参考 ${money(row.amount_cny)} · ${statusName(row.status)} · ${number(row.jobs,0)} 个任务`]};
    return <div key={row.id||index} className="expense-chart-horizontal-row" tabIndex="0" role="img" aria-label={[content.title,...content.lines].join('；')} {...touchHandlers(content,setTip)}><div className="expense-chart-horizontal-label"><span>{gpuDisplayLabel(row)}</span><strong>{mode==='cost'?money(value):`${number(value,3)} GPU·h`}</strong></div><div className="expense-chart-horizontal-bar" aria-label={mode==='hours'?'已观察 GPU 小时':'已知参考费用'}>{finite(value)&&<span style={{width:`${Math.min(100,Number(value)/maximum*100)}%`,background:palette[index%palette.length]}}/>}</div>{mode==='hours'&&finite(estimated)&&<div className="expense-chart-horizontal-bar" aria-label="区间估算 GPU 小时"><span className="expense-chart-horizontal-estimate" style={{width:`${Math.min(100,estimated/maximum*100)}%`}}/></div>}<small>原始 {row.reported_gpu_model==='unknown'?'待确认':row.reported_gpu_model||'未知'} → 实际 {row.effective_gpu_model==='unknown'?'待确认':row.effective_gpu_model||'未知'} · 价格参考 {row.reference_gpu_model||'未知'}{row.reference_gpu_model&&row.reference_gpu_model!==row.effective_gpu_model?'（代理卡型）':''}{mode==='hours'&&finite(estimated)?` · 估算 ${number(estimated,3)} GPU·h` :''}</small></div>;
  })}</div>:<Empty>尚无符合条件的实际 GPU 任务回执。</Empty>}<div style={{marginTop:14}}><Tooltip tip={tip} hint="聚焦或悬停每组条形，查看原始卡型、实际硬件与独立参考硬件。"/></div>{mode==='hours'&&<Legend items={[{id:'observed',label:'实色：已观察运行',color:palette[0]},{id:'estimated',label:'条纹：区间估算 / 运行中外推',color:'#e5c6a6'}]}/>}<p className="expense-chart-note">{gpu.notice||'终态任务时间冻结；运行中外推明确标为估算。H100（原始 L20Z，用户确认）与 AutoDL H800 代理参考价保持独立。'}</p><p className="expense-chart-note">已观察值与区间估算为两种计量依据，不能相加；估算可能低于观察值。并发 / 占用率需要可靠起止时间和容量分母；未具备时保留时长视图，不制造连续占用曲线。</p></Card>;
}

function QuotaChart({quota={},range}) {
  const pools=list(quota.pools).map(pool=>({...pool,presentation:quotaPoolPresentation(pool)})).sort((a,b)=>a.presentation.order-b.presentation.order);
  const renderPool=(pool,index)=>{
    const points=list(pool.points),color=palette[index%palette.length],title=pool.presentation.title;
    return <div className="expense-chart-quota-pool" key={pool.id||index}><h4>{title}</h4><TimePlot label={`${title} 周配额观察点图`} pointOnly fixedMax={100} height={170} range={range} unit="%" series={[{id:pool.id,label:title,color,points:points.map(point=>({at:point.at,value:finite(point.used_percent)?point.used_percent:point.reference_percent,details:[`${statusName(point.status)} · ${finite(point.used_percent)?'账户原始百分比读数':'用户近似观察'}`,...(!finite(point.used_percent)&&finite(point.reference_percent)?['近似用户参考点；并非精确配额遥测。']:[]),...(point.outside_selected_window?['此为所选时间窗之前最近的真实观察；不代表该时间窗内新增读数。']:[]),'来源与读数精度见本组计量与数据来源']}))}]} empty="本池 / 本窗口没有该时间范围的真实配额观察。"/>{points.some(point=>point.outside_selected_window)&&<p className="expense-chart-caution">包含所选时间窗之前最近的真实观察作为上下文，保留原始日期；不把它算作窗内新增读数。</p>}<p>账户整体用量，尚不能单独归因于本实验。{pool.provider==='bailian_token_plan'?'缺少实验开始时的基线，可能包含实验前或其他活动。':''}</p><details className="expense-chart-provenance"><summary>计量与数据来源</summary><dl><dt>账户池</dt><dd>{pool.account_pool_id||'未知'}</dd><dt>周窗口</dt><dd>{pool.window_id||'未知'}</dd><dt>原始归因说明</dt><dd>{pool.project_attribution||'unknown'}</dd></dl>{points.map((point,j)=><p key={j}>{dateLabel(point.at,true)} · {point.precision||'unknown'} · {joined(point.source_ids)} · {point.source_basis||''}</p>)}</details></div>;
  };
  const current=pools.filter(pool=>!pool.presentation.legacy),legacy=pools.filter(pool=>pool.presentation.legacy);
  return <Card title="周配额真实观察" unit="% · 账户池 / 周窗口" description="每个账户池与周窗口独立展示原始点。读数间不插值；账户配额百分比不能换成固定每周 Token 上限。">{pools.length?<>{current.map(renderPool)}{legacy.length>0&&<details className="expense-chart-history"><summary>历史窗口 · {legacy.length} 组</summary>{legacy.map((pool,index)=>renderPool(pool,index+current.length))}</details>}</>:<Empty>尚无账户周配额观察；不会使用 Krill 上游配额作为用户 OpenAI 配额。</Empty>}<p className="expense-chart-note">{quota.notice||'当前周与实验开始时的历史周分开。百炼仅有用户约 70% 的日期观察时只画这一点。'}</p></Card>;
}

/**
 * Integration: <ExpenseCharts snapshot={snapshot}/>. Optional `trends`, `loading`,
 * `error`, `onQueryChange` support controlled callers and deterministic SSR tests.
 * No timer: requests follow the existing snapshot refresh and user filter changes.
 */
function ExpenseCharts({snapshot,trends:providedTrends,loading:providedLoading,error:providedError,onQueryChange,section='all'}) {
  const [query,setQuery]=useState({bucketMinutes:15,window:'all',provider:'all',model:'all'});
  const [remote,setRemote]=useState({data:null,loading:false,error:null});
  const queryString=trendsQuery(query),snapshotId=snapshot?.snapshot_id;
  useEffect(()=>{if(onQueryChange)onQueryChange(query);},[queryString,onQueryChange]);
  useEffect(()=>{
    if(providedTrends!==undefined)return;
    const controller=new AbortController();
    setRemote(current=>({...current,loading:true,error:null}));
    const params=new URLSearchParams(queryString);if(snapshotId)params.set('snapshot_id',snapshotId);
    fetch(`/api/expense-trends.json?${params}`,{signal:controller.signal,cache:'no-store'}).then(async response=>{
      if(response.status===409)throw new Error('快照已推进，等待下一次自动更新后对齐图表。');
      if(!response.ok)throw new Error(`趋势读取失败（HTTP ${response.status}）`);
      return response.json();
    }).then(data=>setRemote({data,loading:false,error:null,query:queryString})).catch(error=>{if(error.name!=='AbortError')setRemote(current=>({...current,loading:false,error:error.message}));});
    return()=>controller.abort();
  },[snapshotId,queryString,providedTrends]);
  const trends=providedTrends===undefined?remote.data:providedTrends;
  const loading=providedLoading??remote.loading,error=providedError??remote.error;
  const aligned=trends&&pinnedToSnapshot(trends,snapshot)&&matchesTrendQuery(trends,query)&&(providedTrends!==undefined||remote.query===queryString);
  const pin=trends?.pin||{},display=chartPartition(trends,section);
  const exportParams=new URLSearchParams(queryString);if(snapshotId)exportParams.set('snapshot_id',snapshotId);
  return <section className="expense-charts" aria-label="费用与用量图表" aria-busy={loading}>
    <div className="expense-charts-heading"><div><span className="expense-charts-eyebrow">RESOURCE OBSERVATORY</span><h2>{section==='tokens'?'Token 趋势与配额':'资源费用趋势'}</h2><p>{section==='tokens'?'真实用量与账户观测；配额不按模型推算。':'已知资源参考随时间变化；未定价项不按零填补。'}</p></div><div className="expense-charts-exports"><a href={`/api/expense-trends.json?${exportParams}`} aria-label="导出费用趋势 JSON">JSON ↗</a><a href={`/api/expense-trends.csv?${exportParams}`} aria-label="导出费用趋势 CSV">CSV ↗</a></div></div>
    <div className="expense-charts-controls"><label>时间范围<select aria-label="趋势时间范围" value={query.window} onChange={event=>setQuery(current=>({...current,window:event.target.value}))}><option value="1h">最近 1 小时</option><option value="6h">最近 6 小时</option><option value="24h">最近 24 小时</option><option value="all">全部已记录时间</option></select></label><label>时间桶<select aria-label="趋势时间桶" value={query.bucketMinutes} onChange={event=>setQuery(current=>({...current,bucketMinutes:Number(event.target.value)}))}><option value="5">5 分钟</option><option value="15">15 分钟（默认）</option><option value="60">60 分钟</option></select></label><span className="expense-chart-unit">事件时间 · UTC+8 · 缺失 ≠ 零</span></div>
    {loading&&<div className="expense-chart-loading" role="status">正在对齐选定快照与图表；沿用 Dashboard 自动更新节奏。</div>}{error&&<div className="expense-chart-caution" role="status">{error}</div>}
    {trends&&!aligned&&<div className="expense-chart-caution" role="status">费用快照或筛选条件与图表尚未对齐，暂不展示旧图。读取完成后继续展示；快照推进时随下次更新重试。</div>}
    {trends?<div hidden={!aligned} className="expense-charts-data"><p className="expense-charts-pin">数据截至 {dateLabel(pin.valuation_at,true)} UTC+8 · 同一计价口径 · 已知部分资源参考，账户范围与实验范围不同。</p><details className="expense-chart-provenance expense-charts-metadata"><summary>计量与数据来源</summary><dl><dt>快照</dt><dd>{pin.snapshot_id}</dd><dt>费用版本</dt><dd>{pin.expense_version||'未知'}</dd><dt>价格目录</dt><dd>{pin.catalog_sha256||'未知'}</dd><dt>图表版本</dt><dd>{trends.schema_version||'未知'}</dd><dt>历史策略</dt><dd>{pin.history_basis||'未知'}</dd><dt>覆盖原文</dt><dd>{pin.scope_note||'未知'}</dd></dl>{list(trends.composition?.segments).map((item,index)=><p key={item.id||index}><strong>{item.label||item.id}</strong> · {joined(item.basis)} · {joined(item.source_ids)} · {item.status||'unknown'}</p>)}{list(trends.composition?.excluded).map((item,index)=><p key={`excluded-${index}`}>{item.label||item.id} · {item.reason||'unknown'}</p>)}{list(trends.tokens?.coverage?.untimed_reasons).length>0&&<p>未定位用量原因：{joined(trends.tokens.coverage.untimed_reasons)}</p>}{list(trends.gpu?.groups).map((item,index)=><p key={`gpu-${index}`}>{gpuDisplayLabel(item)} · 原始标签 {item.reported_gpu_model} · 实际硬件 {item.effective_gpu_model} · 参考硬件 {item.reference_gpu_model||'unknown'} · 地域 {item.region||'unknown'} · {joined(item.source_ids)}</p>)}</details><div className="expense-charts-grid">{section!=='tokens'&&<><CostCurve cost={display.cost} range={trends.range} annotations={list(trends.annotations)}/><CostComposition composition={display.composition}/></>}{section!=='resources'&&<>{section==='tokens'&&<><CostCurve cost={display.cost} range={trends.range} annotations={list(trends.annotations)}/><CostComposition composition={display.composition}/></>}<IncrementChart cost={trends.cost} range={trends.range} annotations={list(trends.annotations)}/><TokenChart tokens={trends.tokens} range={trends.range} query={query} setQuery={setQuery}/><QuotaChart quota={trends.quota} range={trends.range}/></>}{section!=='tokens'&&<GpuChart gpu={trends.gpu}/>}</div></div>:!loading&&!error&&!trends&&<Empty title="等待首个同版本趋势快照">当前参考值将成为真实初始点，后续更新自然积累；不使用旧版高估金额或演示数据填充。</Empty>}
  </section>;
}

// The outer page clock does not change chart facts.
export default React.memo(ExpenseCharts);
