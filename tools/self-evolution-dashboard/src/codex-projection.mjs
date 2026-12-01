/** Serve only the supervisor's bounded, sanitized, public Codex projections. */
import fs from 'node:fs';
import path from 'node:path';
import {buildUsageFacts} from './usage-sources.mjs';
import {projectUsage,USAGE_VERSION} from './usage.mjs';

const idPattern=/^[a-zA-Z0-9_-]{1,120}$/;
const string=(v,max=2000)=>typeof v==='string'?v.slice(0,max):null;
const finite=v=>Number.isFinite(v)&&v>=0?v:null;
function publicText(v,max=2000){const value=string(v,max);return value===null?null:value.replace(/\bsk-[A-Za-z0-9._-]{10,}/g,'[redacted]').replace(/(\bBearer\s+)[A-Za-z0-9._~-]+/gi,'$1[redacted]').replace(/([?&](?:token|api_key|access_token)=)[^\s&#"']+/gi,'$1[redacted]').replace(/(\b[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)\s*=\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s;]+)/g,'$1[redacted]');}
function usage(value){if(!value||typeof value!=='object')return null;return Object.fromEntries(['input_tokens','output_tokens','total_tokens','cached_input_tokens','cached_tokens','reasoning_output_tokens','reasoning_tokens'].filter(k=>value[k]!==undefined).map(k=>[k,finite(value[k])]));}
function visible(value,revealed){return value?.visibility!=='private'&&(revealed||!(value?.split==='holdout'||value?.holdout===true));}
function safeRead(root,name,maxBytes=8*1024*1024){
  const directory=path.resolve(root,'reports/codex');const file=path.join(directory,name);
  try{if(fs.realpathSync(directory)!==directory)return{error:'Public projection directory cannot be a symlink'};const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>maxBytes)return{error:'Public projection unavailable'};const data=JSON.parse(fs.readFileSync(file,'utf8'));return{data};}catch(e){return e.code==='ENOENT'?{missing:true}:{error:'Public projection not ready'};}
}
function meta(row,revealed,checkpoints=[]){const masked=!visible(row,revealed);return{review_id:row.review_id,session_id:string(row.session_id,180),model:string(row.model,100),reasoning_effort:string(row.reasoning_effort,50),profile:publicText(row.profile,100),model_provider:publicText(row.model_provider,100),provider_config_source:publicText(row.provider_config_source,240),provider_verification:publicText(row.provider_verification,100),status:string(row.status,60),stage:string(row.stage,160),started_at:string(row.started_at,80),ended_at:string(row.ended_at,80),next_checkpoint_at:string(row.next_checkpoint_at,80),execution_mode:string(row.execution_mode,80),usage:usage(row.usage),usage_basis:row.usage_basis||((row.session_id&&/persistent|maintenance/.test(row.execution_mode||''))?'session_cumulative_checkpoint':'legacy_single_review_or_unknown'),accounting_version:USAGE_VERSION,session_usage:usage(checkpoints.find(c=>c.session_id===row.session_id)),session_usage_at:string(checkpoints.find(c=>c.session_id===row.session_id)?.checkpoint_at,80),transcript_available:!masked&&row.transcript_available===true,transcript_masked:masked,...(typeof row.updated_at==='string'?{updated_at:string(row.updated_at,80)}:{}),...(typeof row.message_count==='number'?{message_count:finite(row.message_count)}:{})};}

export function readCodexIndex(root,{revealed=false,accounting:publishedAccounting=null}={}){
  const read=safeRead(root,'index.json',2*1024*1024);
  if(!read.data)return{schema_version:1,sessions:[],status:read.missing?'not_started':'unavailable',limitations:[read.missing?'尚无已发布的 Codex 执行记录。':read.error]};
  const data=read.data,accounting=publishedAccounting||projectUsage([],[],buildUsageFacts(root));
  return{schema_version:1,generated_at:string(data.generated_at,80),status:string(data.status,50)||'available',accounting_version:USAGE_VERSION,usage_facts_id:accounting.facts_id,sessions:(Array.isArray(data.sessions)?data.sessions:[]).filter(row=>idPattern.test(row?.review_id||'')).slice(0,512).map(row=>meta(row,revealed,accounting.session_checkpoints||[])),limitations:(Array.isArray(data.limitations)?data.limitations:[]).slice(0,12).map(x=>publicText(x,1500)).filter(Boolean)};
}

export function readCodexSession(root,reviewId,{revealed=false,accounting=null}={}){
  if(!idPattern.test(reviewId))return null;
  const index=readCodexIndex(root,{revealed,accounting});const metadata=index.sessions.find(s=>s.review_id===reviewId);if(!metadata)return null;
  const read=safeRead(root,reviewId+'.json');
  if(!read.data)return{schema_version:1,...metadata,messages:[],limitations:[read.missing?'本次审阅的会话内容尚未发布；旧会话可能没有保留完整记录。':read.error],transcript_available:false};
  const data=read.data;if(data.review_id!==reviewId)return null;
  const masked=metadata.transcript_masked||!visible(data,revealed);
  const messages=masked?[]:(Array.isArray(data.messages)?data.messages:[]).filter(m=>visible(m,revealed)).slice(-1500).map((m,i)=>({id:string(m.id,180)||String(i),at:string(m.at,80),role:string(m.role,40),type:string(m.type,60),text:publicText(m.text,20000),tool_name:string(m.tool_name,120),command:publicText(m.command,10000),output:publicText(m.output,20000),status:string(m.status,60),usage:usage(m.usage),truncated:m.truncated===true||[m.text,m.output].some(v=>typeof v==='string'&&v.length>20000)||(typeof m.command==='string'&&m.command.length>10000)}));
  return{schema_version:1,usage_facts_id:index.usage_facts_id,...metadata,transcript_available:!masked&&data.transcript_available!==false&&messages.length>0,transcript_masked:masked,messages,limitations:[...(Array.isArray(data.limitations)?data.limitations:[]).slice(0,12).map(x=>publicText(x,1500)).filter(Boolean),...(masked?['封存阶段仅展示运行状态与费用，会话内容暂不展示。']:[])]};
}
