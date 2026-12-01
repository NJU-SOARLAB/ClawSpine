import React from 'react';
import {displayTime} from './time.mjs';

const when=value=>displayTime(typeof value==='number'?new Date(value<1e12?value*1000:value).toISOString():value);
export default function ControllerResearchPane({research,onNavigate}) {
  const review=research.review;
  return <details className="architecture-research-evidence" data-research-status={research.status}>
    <summary>方案评审依据与独立会话{review?.task_id?' · 已有回执':''}</summary>
    <p>{research.summary}</p>
    <dl><dt>评审模型</dt><dd>{research.executionLabel||'尚未发布配置'}</dd><dt>研究范围</dt><dd>全局历史结果与方案；长期经验由 Hindsight 提供。</dd><dt>独立任务</dt><dd><code>{research.taskId||'尚未派发'}</code></dd><dt>独立会话</dt><dd><code>{research.sessionId||'尚无会话回执'}</code></dd><dt>长期经验库</dt><dd>{research.banks.length?research.banks.join('、'):research.memoryConfigured?'已配置，经验库标识未发布':'尚未发布连接配置'}<small>{research.memoryRecent?'近期已有记忆调用回执':'配置可用不代表已经检索'}</small></dd></dl>
    {review&&<div className="architecture-research-review"><strong>最近方案摘要{research.reviewAt?` · ${when(research.reviewAt)}`:''}</strong><p>{typeof review.summary==='string'?review.summary:'方案摘要尚未发布。'}</p></div>}
    {review?.artifacts&&Object.values(review.artifacts).some(value=>typeof value==='string')&&<details><summary>方案产物记录</summary>{Object.entries(review.artifacts).filter(([,value])=>typeof value==='string').map(([name,value])=><p key={name}><code>{value}</code></p>)}</details>}
    <div className="architecture-research-links"><button type="button" onClick={()=>onNavigate?.('codex')}>评审执行记录 ↗</button><button type="button" onClick={()=>onNavigate?.('reports')}>历史与长期记忆 ↗</button></div>
  </details>;
}
