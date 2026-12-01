import React,{useState} from 'react';
import {displayTime} from './time.mjs';
import MessageContent from './message-content.jsx';
import {FactTable,parsedFact,factText} from './fact-presentation.jsx';

const modeNames={steer:'引导',side:'旁聊咨询',queue:'排队'};
const toolNames={exec_command:'执行命令',write_stdin:'读取命令进展',view_image:'查看图片',apply_patch:'修改文件',read_file:'读取文件',list_dir:'查看目录',web_search:'搜索资料',ops_snapshot:'核对运行状态',ops_read:'查看证据',ops_remember:'更新备忘',ops_dispatch:'派发任务'};
const states={running:'执行中',streaming:'本轮进展',completed:'已完成',failed:'失败',recorded:'已记录',cancelled:'已取消',interrupted:'已中断'};
const short=(value,n=150)=>String(value||'').replace(/\s+/g,' ').slice(0,n);
export function coalesceToolMessages(messages=[]){
 const result=[],calls=new Map();
 for(const m of messages){
  const output=m.tool_phase==='result'||String(m.record_type||m.type).endsWith('_output');
  if(m.call_id&&output&&calls.has(m.call_id)){
   const index=calls.get(m.call_id),call=result[index];
   result[index]={...call,output:m.output??m.text,status:m.status||'completed',completed_at:m.at,attachments:[...(call.attachments||[]),...(m.attachments||[])],truncated:call.truncated||m.truncated};
  }else{if(m.call_id&&!output)calls.set(m.call_id,result.length);result.push(m);}
 }
 return result;
}
function toolDescription(m,args){
 let name=m.tool_name||m.tool||'工具记录',summary=typeof args==='object'&&args?(args.description||args.title||args.cmd||args.command||args.path||factText(args)):args;
 if(name.split('.').at(-1)==='exec'&&typeof args==='string'){
  const nested=args.match(/tools\.([a-zA-Z0-9_]+)\(/)?.[1];if(nested)name=nested;
  const command=args.match(/\b(?:cmd|path|title|description)\s*:\s*("(?:[^"\\]|\\.)*")/);
  if(command)try{summary=JSON.parse(command[1]);}catch{}
 }
 const label=toolNames[name.split(/[.:]/).at(-1)]||name;
 return {label,summary:short(summary)};
}
function Attachment({attachment:a}){
 const [failed,setFailed]=useState(false),available=a.status!=='unavailable'&&a.url&&!failed;
 return <figure className="agent-attachment">{available?<a href={a.url} target="_blank" rel="noreferrer" aria-label={'查看原图：'+(a.name||a.alt||'图片')}><img src={a.url} alt={a.alt||a.name||'任务附图'} loading="lazy" onError={()=>setFailed(true)}/></a>:<div className="agent-attachment-missing">图片暂不可用</div>}<figcaption>{a.name||a.alt||'任务附图'}{available&&<span>点击查看原图 ↗</span>}</figcaption></figure>;
}
function TaskText({text}){
 const [expanded,setExpanded]=useState(false),long=text.length>1000;
 const split=text.search(/(?:最终|最后)(?:只)?输出\s*JSON\s*[：:]/i);
 const prose=split>=0?text.slice(0,split):text,contract=split>=0?text.slice(split):null;
 return <><MessageContent text={long&&!expanded?prose.slice(0,650)+(prose.length>650?'…':''):prose}/>{long&&(!contract||prose.length>650)&&<button className="text-button agent-expand" onClick={()=>setExpanded(!expanded)}>{expanded?'收起任务说明':`展开完整任务说明 · ${text.length.toLocaleString()} 字符`}</button>}{contract&&<details className="agent-contract"><summary>要求的输出格式</summary><MessageContent text={contract}/></details>}</>;
}
function ToolBody({message:m}){
 const args=parsedFact(m.arguments??m.command),output=parsedFact(m.output),legacy=m.text&&!m.arguments&&!m.command&&m.output==null?m.text:null;
 const {label,summary}=toolDescription(m,args||((typeof output==='object'&&output)?output.message||output.summary:legacy));
 return <details className="agent-tool"><summary><span className="agent-tool-icon">⌘</span><strong>{label}</strong><span className="agent-tool-summary">{summary||'查看调用参数与返回结果'}</span><span className={'agent-tool-state '+(m.status==='failed'?'failed':'')}>{m.status==='completed'?'已返回':states[m.status]||'已记录'}</span></summary><div className="agent-tool-content"><small>{displayTime(m.at)}{m.call_id?' · '+m.call_id:''}</small>{args!=null&&<section><h4>调用参数</h4>{typeof args==='object'?<FactTable value={args}/>:<pre>{String(args)}</pre>}</section>}{output!=null&&<section><h4>返回结果</h4>{typeof output==='object'?<FactTable value={output}/>:<MessageContent text={String(output)}/>}</section>}{legacy&&<MessageContent text={legacy}/>}<Attachments attachments={m.attachments}/></div></details>;
}
function Attachments({attachments}){return attachments?.length?<div className="agent-attachments">{attachments.map((a,i)=><Attachment key={a.id||a.url||i} attachment={a}/>)}</div>:null;}

/** The same public-message renderer serves operator chat and native transcripts. */
export default function AgentMessage({message:m,userLabel='你',assistantLabel='Codex Controller',className='',children}){
 const tool=m.role==='tool'||m.type==='tool'||/^(?:tool|function_call|custom_tool_call)/.test(m.type||'')||m.command||m.output!=null;
 if(tool)return <article className={'agent-message agent-tool-message '+className}><ToolBody message={m}/>{children}</article>;
 const role=m.role||'system',text=String(m.text||m.content||'正在输出…');
 return <article className={`oversight-message agent-message ${role}${m.mode==='side'?' side-talk':''} ${className}`}><header><strong>{role==='user'?userLabel:role==='assistant'?m.mode==='side'?'Codex · 旁聊咨询':assistantLabel:'运行记录'}</strong>{m.mode&&<span className="message-mode">{modeNames[m.mode]||m.mode}</span>}<span>{m.status==='streaming'?'本轮进展 · ':''}{displayTime(m.at)}</span></header><Attachments attachments={m.attachments}/>{role==='user'?<TaskText text={text}/>:<MessageContent text={text}/>}<footer className="agent-message-footer">{m.truncated&&<small>当前为有界读取片段</small>}{children}</footer></article>;
}
