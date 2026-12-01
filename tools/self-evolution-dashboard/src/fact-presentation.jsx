import React from 'react';
import {displayTime} from './time.mjs';

const names={state:'状态',status:'状态',mode:'方式',reason:'说明',summary:'摘要',message:'说明',error:'错误',failure:'失败原因',code:'诊断代码',kind:'任务类型',scope:'范围',model:'模型',provider:'服务商',reasoning_effort:'推理档位',session_id:'会话',task_id:'任务',task_ids:'关联任务',attempt_id:'执行批次',outcome:'结果',phase:'阶段',target:'对象',source:'来源',path:'文件',receipt:'回执',controller_id:'负责人',checks:'接入检查',reviewer:'检查者',observation:'画面',tools:'工具',action:'动作',memory:'记忆',evaluator:'评分',stop_release:'停止与释放',completed:'已完成',running:'运行中',queued:'排队中',failed:'失败',pending:'待处理',ready:'就绪',done:'已完成',waiting:'等待事件',wait:'等待',pass:'通过',passed:'通过',fail:'失败',true:'是',false:'否',acknowledged:'已接收',research:'方案评审与新方案',engineering:'工程',navigation:'导航',excluded_after_correction:'已按纠正记录排除',unverified_synthesis:'综合内容待验证',controller:'负责人',smoke:'冒烟检查',evaluate:'测评',baseline:'基线',analysis:'分析',proposal:'提出假设',development:'开发',repair:'修复',integrity:'模型检测',deployment:'发布',conversation:'对话',recorded_at:'记录时间',event_cutoff:'事件游标',fingerprint:'版本指纹',loaded_source:'已加载源码',returncode:'退出码',waiting_external:'等待外部条件',cancelled:'已取消',unavailable:'暂不可用',dsh:'DSH 能力',orchestrator:'编排系统',integrity_check:'模型检测'};
export const factLabel=value=>names[value]||String(value).replaceAll('_',' ');
export function parsedFact(value){if(typeof value==='string'&&/^[\s]*[\[{]/.test(value)){try{return JSON.parse(value);}catch{}}return value;}
export function factText(value){
 const item=parsedFact(value);
 if(item==null)return '未记录';
 if(typeof item!=='object')return typeof item==='string'?(names[item]||item):String(item);
 if(Array.isArray(item))return item.map(factText).join('、')||'无';
 return Object.entries(item).filter(([,v])=>v!=null).map(([k,v])=>`${factLabel(k)}：${factText(v)}`).join('；')||'无附加记录';
}
export function FactTable({value}){
 const item=parsedFact(value);
 if(!item||typeof item!=='object')return <p className="fact-prose">{factText(item)}</p>;
 return <dl className="fact-table">{Object.entries(item).filter(([,v])=>v!=null).map(([k,v])=><React.Fragment key={k}><dt>{factLabel(k)}</dt><dd>{factText(v)}</dd></React.Fragment>)}</dl>;
}
const eventNames={task_created:'任务已登记',task_started:'开始执行',task_finished:'执行结束',task_unavailable:'执行暂不可用',native_handoff:'负责人交接',native_turn_queued:'负责人准备接续',native_turn_finished:'负责人本轮结束',native_wake:'负责人被唤醒',smoke_phase:'冒烟检查进展',native_message:'收到操作员消息',candidate_created:'新候选已登记',remote_reconciliation:'资源状态核对',dashboard_incident:'界面运行检查',native_deployment_loaded:'新版本已加载',native_session_bound:'原生会话已绑定',native_tools:'负责人调用工具',memory_operation:'记忆操作'};
export function EventNote({note,compact=false}){
 const [type,...suffix]=String(note.title||'').split(' · '),detail=parsedFact(note.body);
 const summary=detail&&typeof detail==='object'?(detail.summary||detail.reason||detail.message||detail.failure?.message||[detail.state&&factLabel(detail.state),detail.kind&&factLabel(detail.kind),detail.scope,detail.phase&&factLabel(detail.phase)].filter(Boolean).join(' · ')||'已记录执行回执'):detail;
 return <article className={'note event-note'+(compact?' compact':'')}><div className="note-date">{displayTime(note.at)}</div><strong>{eventNames[type]||factLabel(type)}</strong>{summary&&<p className={compact?'event-summary':''}>{factText(summary)}</p>}<details><summary>记录详情{suffix.length?' · '+suffix.join(' · '):''}</summary><FactTable value={detail}/></details></article>;
}
