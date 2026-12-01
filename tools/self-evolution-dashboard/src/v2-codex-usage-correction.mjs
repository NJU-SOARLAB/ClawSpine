/** Read-only repair of legacy Codex turn receipts that recorded a session counter
 * as a turn increment. Every changed row must match its bound rollout checkpoint;
 * original SQLite rows and ordinary per-request receipts remain untouched. */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
const fields=['input_tokens','cached_input_tokens','output_tokens'];
const known=v=>Number.isSafeInteger(v)&&v>=0;
const parse=v=>{try{return typeof v==='string'?JSON.parse(v):v||{};}catch{return {};}};
const equal=(a,b)=>fields.every(key=>known(a?.[key])&&a[key]===b?.[key]);
const cache=new Map();
const digest=value=>createHash('sha256').update(value).digest('hex');

export function readCodexUsageCheckpoints(home,sid,startedAt){
 if(!/^[a-f0-9-]{36}$/i.test(sid)||!Number.isFinite(startedAt))return {checkpoints:[],reason:'SESSION_ID_OR_START_UNAVAILABLE'};
 let file;
 for(const shift of [-1,0,1]){
  const day=new Date(startedAt+shift*86400000).toISOString().slice(0,10).replaceAll('-','/'),dir=path.join(home,'sessions',day);
  let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{continue;}
  const entry=entries.find(e=>e.isFile()&&e.name.endsWith(`-${sid}.jsonl`));if(!entry)continue;
  try{const real=fs.realpathSync(path.join(dir,entry.name));if(real.startsWith(fs.realpathSync(path.join(home,'sessions'))+path.sep)){file=real;break;}}catch{}
 }
 if(!file)return {checkpoints:[],reason:'BOUND_ROLLOUT_UNAVAILABLE'};
 const stat=fs.statSync(file),key=`${stat.dev}:${stat.ino}`;
 let state=cache.get(file);
 if(!state||state.key!==key||state.offset>stat.size||state.mtimeMs!==stat.mtimeMs&&state.offset===stat.size)state={key,offset:0,carry:'',skipping:false,checkpoints:[],sessionStart:null};
 const fd=fs.openSync(file,'r'),buffer=Buffer.alloc(256*1024);
 const consume=line=>{
  if(!line.includes('"token_count"')&&!line.includes('"session_meta"'))return;
  const row=parse(line),at=Date.parse(row.timestamp);if(!Number.isFinite(at))return;
  if(row.type==='session_meta'&&row.payload?.id===sid){state.sessionStart=at;return;}
  if(row.type!=='event_msg'||row.payload?.type!=='token_count')return;
  const totals=row.payload.info?.total_token_usage;if(!totals||!fields.every(key=>known(totals[key])))return;
  // Repeated counters remain boundary evidence. They yield zero increments;
  // retaining their times proves a completed turn did not add another charge.
  state.checkpoints.push({at,usage:Object.fromEntries(fields.map(key=>[key,totals[key]])),sha256:digest(line)});
 };
 try{
  while(state.offset<stat.size){
   const length=fs.readSync(fd,buffer,0,Math.min(buffer.length,stat.size-state.offset),state.offset);if(!length)break;state.offset+=length;
   const chunk=buffer.toString('utf8',0,length),lines=chunk.split('\n');
   if(lines.length===1){if(!state.skipping)state.carry+=chunk;if(state.carry.length>1024*1024){state.carry='';state.skipping=true;}continue;}
   if(!state.skipping)consume(state.carry+lines[0]);state.carry='';state.skipping=false;
   for(const line of lines.slice(1,-1))consume(line);
   state.carry=lines.at(-1);if(state.carry.length>1024*1024){state.carry='';state.skipping=true;}
  }
 }finally{fs.closeSync(fd);}
 state.mtimeMs=stat.mtimeMs;cache.set(file,state);if(cache.size>32)cache.delete(cache.keys().next().value);
 return {checkpoints:state.checkpoints,session_start:state.sessionStart,source_path:file};
}

export function correctCodexTurnUsage({usage=[],attempts=[],usageMetadata=new Map(),codexHome,readCheckpoints=readCodexUsageCheckpoints}={}){
 const attemptMap=new Map(attempts.map(a=>[a.id,{...a,result:parse(a.result),process:parse(a.process)}])),groups=new Map(),diagnostics=[],blockedSessions=new Map();
 const rows=usage.map(row=>({...row}));
 for(const row of rows){
  const attempt=attemptMap.get(row.attempt_id),result=attempt?.result,metadata=usageMetadata.get(row.id)||{};
  // A cancelled worker may persist no turn.completed counters. Its durable
  // launched-process binding plus rollout boundaries still prove consumed usage.
  const cancelledSources=(result?.usage||[]).filter(item=>item.source==='not_observed'&&item.provider===row.provider&&item.model===row.model&&fields.every(key=>item[key]==null&&row[key]==null));
  const cancelledSource=cancelledSources.length===1?cancelledSources[0]:null;
  const processBinding=attempt?.process;
  if(result?.outcome==='cancelled'&&cancelledSource&&cancelledSource.session_id&&processBinding?.session_id===cancelledSource.session_id&&processBinding.provider===row.provider&&processBinding.model===row.model){
   const sid=cancelledSource.session_id;if(!groups.has(sid))groups.set(sid,[]);groups.get(sid).push({row,attempt,recovered:true});continue;
  }
  const matches=(result?.usage||[]).filter(item=>item.source==='codex_json_turn'&&item.provider===row.provider&&item.model===row.model&&equal(item,row));
  const source=matches.length===1?matches[0]:null;
  if(metadata.source!=='codex_json_turn'&&!source)continue;
  const binding=result?.execution_model;
  const sid=source?.session_id||metadata.session_id;
  if(!source||!sid||binding?.session_id!==sid||binding.provider!==row.provider||binding.model!==row.model||metadata.session_id&&metadata.session_id!==sid||metadata.source&&metadata.source!=='codex_json_turn'){
   if(sid)blockedSessions.set(sid,Math.min(blockedSessions.get(sid)??Infinity,attempt?.started_at??-Infinity));diagnostics.push({id:row.id,reason:'CODEX_COUNTER_BINDING_UNCONFIRMED',action:'original_receipt_preserved'});continue;
  }
  if(!groups.has(sid))groups.set(sid,[]);groups.get(sid).push({row,attempt});
 }
 let correctedRows=0,recoveredRows=0,recoveredTokens=0;
 for(const [sid,group] of groups){
  group.sort((a,b)=>a.attempt.started_at-b.attempt.started_at||a.attempt.ended_at-b.attempt.ended_at);
  if(new Set(group.map(x=>`${x.row.provider}|${x.row.model}`)).size!==1){diagnostics.push({session_id:sid,reason:'SESSION_ROUTE_CHANGED',action:'original_receipts_preserved'});continue;}
  let evidence;try{evidence=readCheckpoints(codexHome,sid,group[0].attempt.started_at*1000);}catch{evidence={checkpoints:[],reason:'ROLLOUT_READ_FAILED'};}
  const checkpoints=evidence.checkpoints||[],corrections=[];let priorEnd=null,priorAttemptEnd=null,reason=evidence.reason;
  for(const {row,attempt,recovered} of group){
   if(attempt.started_at>= (blockedSessions.get(sid)??Infinity)){reason='SESSION_HAS_UNCONFIRMED_COUNTER_RECEIPTS';break;}
   const start=attempt.started_at*1000,end=attempt.ended_at*1000;
   if(!Number.isFinite(start)||!Number.isFinite(end)||end<start){reason='ATTEMPT_TIME_BOUNDARY_UNAVAILABLE';break;}
   if(priorAttemptEnd!==null&&start<priorAttemptEnd){reason='OVERLAPPING_ATTEMPT_COUNTER_WINDOWS';break;}
   const before=checkpoints.filter(point=>point.at<start).at(-1),last=checkpoints.filter(point=>point.at>=start&&point.at<=end).at(-1);
   if(!last||!recovered&&!equal(last.usage,row)){reason='TERMINAL_COUNTER_NOT_MATCHED';break;}
   if(priorEnd&&(!before||!equal(before.usage,priorEnd.usage))){reason='COUNTER_CONTINUITY_UNCONFIRMED';break;}
   if(!before&&!(Number.isFinite(evidence.session_start)&&evidence.session_start>=start&&evidence.session_start<=last.at)){reason='INITIAL_COUNTER_BOUNDARY_UNCONFIRMED';break;}
   const baseline=before?.usage||Object.fromEntries(fields.map(key=>[key,0]));
   if(fields.some(key=>last.usage[key]<baseline[key])){reason='COUNTER_RESET_WITHIN_ATTEMPT';break;}
   const delta=Object.fromEntries(fields.map(key=>[key,last.usage[key]-baseline[key]]));
   if(delta.cached_input_tokens>delta.input_tokens){reason='INVALID_COUNTER_DELTA';break;}
   corrections.push({row,delta,before,last,recovered});priorEnd=last;priorAttemptEnd=end;
  }
  // A later unconfirmed/cancelled turn cannot revoke earlier proven intervals.
  // Stop at that boundary; do not difference across an unexplained gap.
  if(reason||corrections.length!==group.length)diagnostics.push({session_id:sid,reason:reason||'INCOMPLETE_COUNTER_CHAIN',action:corrections.length?'verified_prefix_preserved_unconfirmed_suffix_unchanged':'original_receipts_preserved',verified_prefix_receipts:corrections.length,receipts:group.length});
  for(const {row,delta,before,last,recovered} of corrections){
   const original=Object.fromEntries(fields.map(key=>[key,row[key]]));
   row.usage_correction={version:'codex-turn-cumulative-v1',basis:recovered?'cancelled_attempt_process_binding_and_rollout_counter_boundaries':'execution_model_and_codex_json_turn_matched_rollout_cumulative_boundaries',session_id:sid,source:recovered?'not_observed_recovered_from_rollout':'codex_json_turn',original,derived:delta,
    start_checkpoint:before?{at:new Date(before.at).toISOString(),sha256:before.sha256,usage:before.usage}:{at:new Date(evidence.session_start).toISOString(),basis:'new_bound_session_zero_counter',usage:Object.fromEntries(fields.map(key=>[key,0]))},
    end_checkpoint:{at:new Date(last.at).toISOString(),sha256:last.sha256,usage:last.usage},source_path:evidence.source_path,ledger_unchanged:true};
   Object.assign(row,delta);row.session_id=sid;row.accounting_basis='verified_session_counter_delta';correctedRows++;
   if(recovered){recoveredRows++;recoveredTokens+=delta.input_tokens+delta.output_tokens;}
  }
 }
 const total=(rs,key)=>rs.some(r=>known(r[key]))?rs.reduce((n,r)=>n+(known(r[key])?r[key]:0),0):null;
 const raw=Object.fromEntries(fields.map(key=>[key,total(usage,key)])),derived=Object.fromEntries(fields.map(key=>[key,total(rows,key)]));
 return {rows,audit:{version:'codex-turn-cumulative-v1',corrected_receipts:correctedRows,recovered_cancelled_receipts:recoveredRows,recovered_cancelled_tokens:recoveredTokens,corrected_sessions:new Set(rows.filter(r=>r.usage_correction).map(r=>r.session_id)).size,raw,derived,
  removed_duplicate_tokens:(raw.input_tokens||0)+(raw.output_tokens||0)-(derived.input_tokens||0)-(derived.output_tokens||0),diagnostics,ledger_unchanged:true}};
}

export function aggregateUsageReceipts(rows){
 const groups=new Map();
 for(const row of rows){
  const key=JSON.stringify([row.provider,row.model]);if(!groups.has(key))groups.set(key,{provider:row.provider,model:row.model,rows:[]});groups.get(key).rows.push(row);
 }
 return [...groups.values()].map(({rows,...group})=>{
  const sum=key=>rows.some(r=>known(r[key]))?rows.reduce((n,r)=>n+(known(r[key])?r[key]:0),0):null;
  const knownCost=rows.filter(r=>typeof r.cost_cny==='number'&&Number.isFinite(r.cost_cny));
  return {...group,...Object.fromEntries(fields.map(key=>[key,sum(key)])),requests:rows.length,unknown_requests:rows.filter(r=>!known(r.input_tokens)||!known(r.output_tokens)).length,unpriced_requests:rows.length-knownCost.length,
   cost_cny:knownCost.length===rows.length?knownCost.reduce((n,r)=>n+r.cost_cny,0):null,known_cost_cny:knownCost.reduce((n,r)=>n+r.cost_cny,0),...Object.fromEntries(fields.map(key=>['missing_'+key+'_requests',rows.filter(r=>!known(r[key])).length]))};
 });
}
