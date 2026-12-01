import React,{useState,useEffect} from 'react';
import {displayTime} from './time.mjs';
import './media-pane.css';
const num=value=>value===null||value===undefined?'—':Number(value).toLocaleString('zh-CN',{maximumFractionDigits:2});
const splitNames={smoke:'接入冒烟 · 不计分',dev:'开发集',selection:'选择集',holdout:'封存评估集'};
const resultInfo=d=>d.split==='smoke' ? ({pass:['接入检查通过','success'],fail:['接入检查失败','failure'],uncertain:['接入检查待确认','pending']}[d.smoke_verdict] || ['接入检查未定','pending']) : d.task_success===true||d.task_success===1?['任务成功','success']:d.task_success===false||d.task_success===0?['任务未成功','failure']:['infra_error','infra_failure'].includes(d.outcome)?['执行异常','failure']:['仅观察证据','pending'];
const metricLabels={spl:'路径效率 SPL',distance_to_goal:'距目标 / 米',steps_taken:'动作步数',path_length:'路径长度 / 米',ndtw:'路径相似度 nDTW'};
function RecordingNote({demo:d}){
  if(d.type==='image')return <span>真实观察帧</span>;
  if(d.recording_kind==='observation_frame_timelapse')return <span>观察帧回放 · {num(d.source_frame_count)} 帧 · {num(d.duration_seconds)} 秒</span>;
  return <span>录像 · {num(d.duration_seconds)} 秒{d.playback_speed?` · ${num(d.playback_speed)}×`:''}{d.edited?' · 已剪辑':''}</span>;
}
function SourceDetails({demo:d}){
  const source=d.source_evidence||{},rows=[['任务标识',d.task_id],['场景任务',d.episode_id||d.trial_id],['执行批次',d.attempt_id],['开始时间',source.source_started_at?displayTime(source.source_started_at):null],['结束时间',source.source_finished_at?displayTime(source.source_finished_at):null],['原始任务来源',source.task_instruction_source],['评分 / 执行回执',source.receipt_path],['回执校验',source.receipt_sha256],['原始帧索引',source.source_frame_manifest]].filter(([,v])=>v);
  return <details className="media-source"><summary>查看任务绑定与影像来源</summary><dl>{rows.map(([label,value])=><React.Fragment key={label}><dt>{label}</dt><dd>{value}</dd></React.Fragment>)}</dl>
    {Array.isArray(source.frames)&&source.frames.length>0&&<div className="table-wrap"><table><thead><tr><th>观察帧</th><th>采集时间</th><th>动作步数</th></tr></thead><tbody>{source.frames.map((f,i)=><tr key={i}><td>{f.frame_id??f.id??i+1}</td><td>{f.timestamp??f.at??num(f.elapsed_seconds??f.relative_time_seconds)}</td><td>{num(f.primitive_steps??f.steps)}</td></tr>)}</tbody></table></div>}
  </details>;
}
export default function MediaPane({demos=[],status,selectedId}){
  const [model,setModel]=useState('all'),[suite,setSuite]=useState('all'),[outcome,setOutcome]=useState('all');
  useEffect(()=>{if(selectedId){setModel('all');setSuite('all');setOutcome('all');}},[selectedId]);
  useEffect(()=>{if(selectedId)document.getElementById(selectedId)?.scrollIntoView({block:'center'});},[selectedId,model,suite,outcome]);
  const filtered=demos.filter(d=>(model==='all'||d.model===model)&&(suite==='all'||d.suite===suite)&&(outcome==='all'||resultInfo(d)[1]===outcome));
  return <section className="panel media-pane"><div className="section-head"><div><p className="media-eyebrow">TASK DEMOS</p><h3>从任务到真实画面</h3><p className="subtle">先读原始任务，再观察执行结果。每条影像关联同一次任务的模型、回执和来源。</p></div><span className="pill">{demos.length} 条影像</span></div>
    <div className="media-summary"><div><strong>{num(status?.task_instruction_count??demos.filter(d=>d.task_instruction).length)}</strong><span>已关联原始任务</span></div><div><strong>{num(status?.observation_replay_count??demos.filter(d=>d.recording_kind==='observation_frame_timelapse').length)}</strong><span>观察帧回放</span></div><div><strong>{num(status?.image_count??demos.filter(d=>d.type==='image').length)}</strong><span>真实观察帧</span></div><div><strong>{num(status?.continuous_recording_count)}</strong><span>连续录像</span></div></div>
    <div className="filters media-filters"><label>模型<select value={model} onChange={e=>setModel(e.target.value)}><option value="all">全部模型</option>{[...new Set(demos.map(d=>d.model).filter(Boolean))].map(m=><option key={m}>{m}</option>)}</select></label><label>任务套件<select value={suite} onChange={e=>setSuite(e.target.value)}><option value="all">全部套件</option>{[...new Set(demos.map(d=>d.suite).filter(Boolean))].map(m=><option key={m}>{m}</option>)}</select></label><label>结果<select value={outcome} onChange={e=>setOutcome(e.target.value)}><option value="all">全部结果</option><option value="success">成功 / 接入通过</option><option value="failure">未成功 / 执行异常</option><option value="pending">待确认 / 仅观察</option></select></label><span className="subtle">显示 {filtered.length} / {demos.length}</span></div>
    {(status?.gaps||[]).map((g,i)=><p className="media-note" key={g.scope||i}>{g.detail}</p>)}
    {filtered.length?<div className="demo-grid media-grid">{filtered.map(d=>{const [result,tone]=resultInfo(d);return <article className={'media-card'+(selectedId===d.media_id?' is-selected':'')} key={d.media_id} id={d.media_id}>
      <div className="media-card-heading"><span className="media-suite">{d.suite||'未标记套件'}<small>{splitNames[d.split]||d.split||'划分未记录'}</small></span><span className={'media-result '+tone}>{result}</span></div>
      <div className="media-task"><span className="media-eyebrow">原始任务</span>{d.task_instruction?<blockquote>{d.task_instruction}</blockquote>:<p className="subtle">当前回执未关联原始任务文本，保留影像供核验。</p>}</div>
      <div className="media-visual">{d.type==='image'?<img loading="lazy" src={d.url||'/media/'+encodeURIComponent(d.media_id)} alt={`${d.title||'真实观测画面'}${d.task_instruction?'：'+d.task_instruction:''}`}/>:<video controls playsInline preload="none" src={d.url||'/media/'+encodeURIComponent(d.media_id)} aria-label={d.task_instruction||d.title||'任务影像'}/>}<span className="media-caption">{d.title}</span></div>
      <div className="media-card-body">{d.source_images?.length>0&&<div className="media-source-images">{d.source_images.map(frame=><a href={frame.url} target="_blank" rel="noreferrer" key={frame.id}><img src={frame.url} loading="lazy" alt={`${{before:'执行前',initial:'初始画面',after:'执行后',final:'最终画面'}[frame.label]||'原始观察帧'}：${d.task_instruction||d.title}`}/><span>{{before:'执行前',initial:'初始画面',after:'执行后',final:'最终画面'}[frame.label]||frame.label}</span></a>)}</div>}<div className="media-identity"><div><span>执行模型</span><strong>{d.model}</strong></div><div><span>候选版本</span><strong>{d.candidate_id||'未绑定候选'}</strong></div></div>
      <p className="media-recording"><RecordingNote demo={d}/></p>
      {d.split==='smoke'&&d.smoke_summary&&<p className="media-review">{d.smoke_summary}</p>}
      {d.split!=='smoke'&&Object.keys(d.metrics||{}).length>0&&<dl className="media-metrics">{Object.entries(d.metrics).filter(([k])=>metricLabels[k]).map(([k,v])=><div key={k}><dt>{metricLabels[k]}</dt><dd>{num(v)}</dd></div>)}</dl>}
      {(d.limitations||[]).map((text,index)=><p className="footnote" key={index}>{text}</p>)}<SourceDetails demo={d}/></div>
    </article>;})}</div>:<div className="empty">{demos.length?'当前筛选条件没有匹配影像。':'暂无已归档影像；任务回执到达后会自动显示。'}</div>}
    {status?.incremental_index&&<details className="media-source"><summary>媒体索引覆盖 · {status.incremental_index.last_run_at}</summary><p>已发现公开任务 {status.incremental_index.eligible_public_trials} · 本轮新增 {status.incremental_index.new_this_run}</p><div className="table-wrap"><table><thead><tr><th>套件</th><th>模型</th><th>划分</th><th>索引结果</th></tr></thead><tbody>{(status.incremental_index.coverage||[]).map((c,i)=><tr key={i}><td>{c.suite}</td><td>{c.model}</td><td>{c.split}</td><td>{c.status}</td></tr>)}</tbody></table></div></details>}
  </section>;
}
