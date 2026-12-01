import React from 'react';
import {displayTime} from './time.mjs';
export default function ConnectionPanel({snapshot:s}){
 const facts=s.connection_facts||{},checks=s.dashboard_checks?.results||[];
 const rows=[
  ['负责人会话',!!s.native_controller?.current_session_id,s.native_controller?.execution?.model||'等待原生会话绑定','原生 Controller 会话'],
  ['任务与执行',facts.tasks>0,`${facts.tasks??'—'} 项任务 · ${facts.workers??'—'} 条执行记录`,'任务表与执行回执'],
  ['真实媒体与任务',facts.media>0,`${facts.media??'—'} 条媒体 · 原始任务 ${facts.task_instructions??'—'} 条`,'任务说明与原始画面'],
  ['模型与 Token',s.usage?.requests>0,`${s.usage?.requests??'—'} 条计量回执`,'原生模型调用回执'],
  ['实时完整性观测',!!s.integrity?.passive_monitor, s.integrity?.passive_monitor?'已接入现有调用与当前会话':'等待真实计量回执','Model Integrity 实时观测'],
  ['主动质量检测',s.integrity?.manual_check?.status==='COMPLETED',s.integrity?.manual_check?.status==='NOT_RUN'?'本轮尚未发起检测':s.integrity?.manual_check?.status||'等待检测回执','ModelTrace / AIG 检测任务'],
  ['长期记忆',s.memory?.service?.available===true,`${s.memory?.banks?.length??0} 个经验库 · ${s.memory?.calls?.count??'—'} 次记录调用`,'Hindsight 服务与调用记录'],
  ['报告文件',s.current_reports?.length>0,`${s.current_reports?.length??0} 份已发布记录`,'本轮公开报告'],
  ['飞书同步',!!s.sync?.last_synced_at,s.sync?.last_synced_at?'最近同步 '+displayTime(s.sync.last_synced_at):s.links?.progress?'已配置目标，尚无发布回执':'尚未配置同步目标','Controller 报告任务'],
  ['界面持续检查',checks.some(r=>r.status==='passed'),checks.map(r=>`${r.kind} ${r.status==='passed'?'通过':r.status==='failed'?'待处理':r.status}`).join(' · ')||'尚无检查回执','API 与浏览器回归'],
 ];
 return <section className="panel connection-panel"><div className="section-head"><h3>数据接入一览</h3><span className="pill">{rows.filter(r=>r[1]).length} / {rows.length} 有实际回执</span></div><p className="subtle">每项列出实际来源和当前缺口；未发生的操作保留为待记录。</p><div className="table-wrap"><table><thead><tr><th>能力</th><th>接入状态</th><th>当前记录</th><th>数据来源</th></tr></thead><tbody>{rows.map(([label,ready,detail,source])=><tr key={label}><td><strong>{label}</strong></td><td><span className={'pill '+(ready?'blue':'')}>{ready?'已有回执':'待记录'}</span></td><td>{detail}</td><td>{source}</td></tr>)}</tbody></table></div></section>;
}
