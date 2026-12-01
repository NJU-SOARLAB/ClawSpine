import AgentMessage,{coalesceToolMessages} from './agent-message.jsx';
import React,{useEffect,useState} from 'react';
import {displayTime} from './time.mjs';

const kinds={research:'方案评审与新方案',proposal:'候选提案',repair:'部署修复',smoke:'原生接入检查',smoke_review:'接入审阅',evaluate:'导航评测',integrity:'模型检测'};
const states={running:'运行中',ready:'待执行',done:'已完成',failed:'失败',unavailable:'不可执行',cancelled:'已取消',waiting_external:'等待外部条件',completed:'已完成'};
function SessionEvidence({session}){
 const [open,setOpen]=useState(false),[detail,setDetail]=useState(null),[error,setError]=useState('');
 useEffect(()=>{
  if(!open)return;const abort=new AbortController();setError('');
  const refresh=()=>fetch('/api/codex/'+encodeURIComponent(session.id),{signal:abort.signal}).then(async r=>{
   if(!r.ok)throw new Error('会话证据读取失败 '+r.status);return r.json();
  }).then(setDetail).catch(e=>{if(e.name!=='AbortError')setError(e.message);});
  refresh();const timer=session.status==='running'?setInterval(refresh,10000):null;
  return()=>{abort.abort();if(timer)clearInterval(timer);};
 },[open,session.id,session.status,session.ended_at]);
 const messages=detail?.messages||detail?.items||[];
 return <details className="oversight-native-session" onToggle={e=>setOpen(e.currentTarget.open)}>
  <summary>{kinds[session.kind]||session.kind} · {session.model||'模型未记录'} · 查看真实会话</summary>
  <p className="subtle">{session.provider||'Provider 未记录'} · {session.effort||'推理档位未记录'} · {states[session.status]||session.status}<br/>Session {session.id}</p>
  {error&&<p role="alert">{error}</p>}
  {!detail&&!error&&open&&<p className="subtle">正在读取已保存的会话…</p>}
  {messages.length>0&&<div className="oversight-native-transcript">{coalesceToolMessages(messages).map((m,i)=><AgentMessage key={m.id||i} message={m} userLabel="任务输入" assistantLabel="Codex"/>)}</div>}
  {detail&&!messages.length&&<p className="subtle">该会话暂无可读消息；保留真实 Session 绑定。</p>}
  {detail?.previous_cursor!=null&&<button onClick={async()=>{const r=await fetch('/api/codex/'+encodeURIComponent(session.id)+'?before='+detail.previous_cursor);if(r.ok){const prior=await r.json();setDetail({...prior,messages:[...(prior.messages||prior.items||[]),...messages]});}}}>读取更早记录</button>}
 </details>;
}

export default function OversightActivity({activity}){
 const [expanded,setExpanded]=useState(false);if(!activity)return null;
 const items=activity.items||[],visible=expanded?items:items.slice(0,8);
 return <section className="panel oversight-activity" aria-label="控制器真实活动">
  <div className="section-head"><h3>控制器活动与原生会话</h3><span className="pill">{activity.running||0} 项运行中 · {activity.total||0} 项记录</span></div>
  <p className="subtle">自动展示任务表中的提案、审阅和评测记录。展开会话查看实际 Codex 输入、输出与工具记录；本页读取不调用模型。手动对话保留在下方。</p>
  {!items.length&&<p className="subtle">当前运行尚无控制器工作项。</p>}
  {visible.map(item=><article className="oversight-activity-item" key={item.id}>
   <header><strong>{kinds[item.kind]||item.kind} · {item.scope}</strong><span>{states[item.status]||item.status}</span></header>
   <small>{displayTime(item.at)} · {item.id}{item.candidate_id?' · '+item.candidate_id:''}</small>
   {item.blocked_reason&&<p>{item.blocked_reason}</p>}{item.failure&&<p className="oversight-warning">{item.failure}</p>}
   {item.sessions?.map(session=><SessionEvidence key={session.id} session={session}/>)}
   {!item.sessions?.length&&<p className="subtle">{item.kind==='evaluate'?'原生导航工作项；模型与动作证据见任务运行记录。':'尚无已发布的 Codex Session 绑定。'}</p>}
  </article>)}
  {items.length>8&&<button className="text-button" onClick={()=>setExpanded(!expanded)}>{expanded?'收起较早活动':'查看较早活动（'+items.length+'）'}</button>}
  {activity.truncated&&<p className="subtle">显示最近 60 个工作项，完整历史见任务页。</p>}
 </section>;
}
