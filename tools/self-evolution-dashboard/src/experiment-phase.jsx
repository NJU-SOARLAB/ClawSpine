import React from 'react';
import {displayTime,parseInstant} from './time.mjs';
import {factText} from './fact-presentation.jsx';

const labels={burn_in:'基础设施与完整流程预演',clean:'干净实验'};
const states={planned:'待开始',running:'进行中',passed:'通过',ready:'就绪',failed:'失败',blocked:'待处理',completed:'已完成',finished:'已结束',stopped:'已停止',cancelled:'已取消'};
const text=value=>value==null?'尚无已发布证据':factText(value);
const historyLink=entry=>{if(Number.isInteger(entry.port)&&entry.port>0&&entry.port<65536){const url=new URL('/',globalThis.location?.href||'http://localhost');url.port=String(entry.port);return {...entry,url:url.href};}return entry;};
const links=phase=>[...(Array.isArray(phase.history)?phase.history:Array.isArray(phase.history_links)?phase.history_links:[]),
  ...(phase.previous_url?[{label:'上一阶段记录',url:phase.previous_url}]:[]),
  ...(phase.next_url?[{label:'下一阶段',url:phase.next_url}]:[])].map(historyLink).filter(x=>typeof x.url==='string'&&(/^(https?:\/\/|\/[^/])/.test(x.url)));

export default function ExperimentPhase({phase,readiness,now=Date.now()}){
  if(!phase?.id)return null;
  const start=parseInstant(phase.started_at),end=parseInstant(phase.scheduled_end);
  const hours=Number.isFinite(start)&&Number.isFinite(end)?(end-start)/3600000:null;
  const remaining=Number.isFinite(end)?Math.max(0,(end-now)/3600000):null;
  const ready=readiness||phase.readiness;
  const checks=Array.isArray(ready?.checks)?ready.checks:[];
  return <section className="panel" aria-label="实验阶段与准备状态">
    <div className="section-head"><h3>{phase.sequence?'阶段 '+phase.sequence+' · ':''}{labels[phase.id]||phase.label||phase.id}{hours!==null?' · '+hours.toFixed(1)+' 小时':''}</h3><span className="pill">{states[phase.state]||phase.state||'等待阶段状态回执'}</span></div>
    <p>{phase.role==='rehearsal_excluded_from_clean'?'本阶段完整预演提案、DEV 与同条件配对复测；成绩保留在预演运行，不计入后续干净实验成绩。':phase.role==='infrastructure_only'?'本阶段验证基础设施、原生执行与资源释放；不计入后续干净实验成绩。':phase.role==='scored_evolution'?'本阶段使用独立运行记录、候选谱系与固定测评；前期基础设施结果不混入成绩。':phase.role||'阶段计分范围尚未声明。'}</p>
    <p>开始 {displayTime(phase.started_at)} · 本阶段计划截止 {displayTime(phase.scheduled_end)} · 整体截止 {displayTime(phase.experiment_deadline)}{remaining!==null?' · 距阶段计划截止 '+remaining.toFixed(1)+' h':''}</p>
    <p className="subtle">阶段切换以 controller 记录为准，时间到达不代表基础设施验证通过。下方各阶段进度按实际任务与回执展示。</p>
    <p>准备状态：{states[ready?.state||ready?.status]||ready?.state||ready?.status||'尚无核验回执'}{ready?.summary?' · '+ready.summary:''}{ready?.updated_at?' · '+displayTime(ready.updated_at):''}</p>
    {checks.length>0&&<div className="table-wrap"><table><thead><tr><th>检查项</th><th>状态</th><th>证据</th></tr></thead><tbody>{checks.map((check,index)=><tr key={check.id||index}><td>{check.label||check.id||'检查项'}</td><td>{states[check.state||check.status]||check.state||check.status||'未知'}</td><td>{text(check.summary||check.evidence)}</td></tr>)}</tbody></table></div>}
    {links(phase).length>0&&<div className="links">{links(phase).map(link=><a key={link.url} href={link.url}>{link.label||link.run_id||'历史运行'} ↗</a>)}</div>}
  </section>;
}
