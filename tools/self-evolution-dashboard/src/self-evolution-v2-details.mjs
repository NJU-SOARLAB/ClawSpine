/** Read-only, revision-matched views of current-run facts. No legacy controllers. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {priceUsageRows} from './pricing.mjs';
import {correctCodexTurnUsage,aggregateUsageReceipts} from './v2-codex-usage-correction.mjs';
import {normalizeOperations} from './operations.mjs';
import {reportFacts,reportInputStamp} from './v2-report-facts.mjs';
import {schedulerFact} from './v2-resource-facts.mjs';
import {publicMediaFacts} from './v2-media-facts.mjs';
import {createFileDigestReader} from './file-digest-cache.mjs';
const require = createRequire(import.meta.url);
const good = n => typeof n === 'number' && Number.isFinite(n);
const parse = (value, fallback = {}) => {try {return JSON.parse(value) ?? fallback;} catch {return fallback;}};
const iso = n => good(n) ? new Date(n * 1000).toISOString() : null;
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const sum = values => values.some(good) ? values.filter(good).reduce((a,b) => a+b, 0) : null;
export function confined(root, file) {
  try {const base = fs.realpathSync(root), target = fs.realpathSync(file); return target.startsWith(base + path.sep) ? target : null;} catch {return null;}
}
function readBounded(file, limit = 4 * 1024 * 1024) {
  if (!file || fs.statSync(file).size > limit) return null;
  return fs.readFileSync(file, 'utf8');
}
export function redact(text) {
  return String(text).replace(/\b(?:sk|rk)-[A-Za-z0-9._-]{10,}/g, '[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, '$1[REDACTED]')
    .replace(/((?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|password|secret)\s*["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi, '$1[REDACTED]');
}

/**
 * Turns immutable integrity probe rows into canonical ordinary-usage facts.
 * The terminal controller receipt is the cardinality and total guard; an epoch
 * is eligible only when all of its probe timestamps are inside that attempt.
 * This intentionally does not consult the mutable/latest integrity projection.
 */
export function integrityUsageFacts({runId='unknown',tasks=[],attempts=[],probes=[],epochs=[]}={}) {
  const taskMap=new Map(tasks.map(task=>[task.id,task])), epochMap=new Map(epochs.map(row=>[row.id,typeof row.body==='string'?parse(row.body,null):row.body]).filter(([,body])=>body&&typeof body==='object'));
  const parsed=probes.map(row=>({...row,payload:typeof row.body==='string'?parse(row.body,null):row.body})).filter(row=>row.payload?.request_purpose==='integrity_probe'&&Number.isFinite(Date.parse(row.at)));
  const rows=[],diagnostics=[];
  for(const attempt of attempts){
    const task=taskMap.get(attempt.task_id),result=parse(attempt.result,{}),receipt=result?.artifacts?.integrity_probe_usage;
    const start=Number(attempt.started_at)*1000,end=Number(attempt.ended_at)*1000;
    if(task?.kind!=='integrity'||!receipt||receipt.request_purpose!=='integrity_probe'||!Number.isFinite(start)||!Number.isFinite(end)||end<start)continue;
    const candidates=[];
    for(const [epochId,epoch] of epochMap){
      const facts=parsed.filter(row=>row.epoch_id===epochId&&Date.parse(row.at)>=start&&Date.parse(row.at)<=end);
      const modeltrace=facts.filter(row=>row.payload.kind==='modeltrace'),aig=facts.filter(row=>row.payload.kind==='aig');
      const modeltraceMatches=modeltrace.length===receipt.modeltrace_requests&&sum(modeltrace.map(row=>row.payload.input_tokens))===receipt.input_tokens&&sum(modeltrace.map(row=>row.payload.output_tokens))===receipt.output_tokens;
      const aigRow=aig.length===1?aig[0]:null,aigCost=aigRow?.payload?.cost||{};
      const aigMatches=!!aigRow&&aigCost.aig_checker_requests===receipt.aig?.aig_checker_requests&&aigCost.aig_probe_requests===receipt.aig?.aig_probe_requests&&aigCost.aig_input_tokens===receipt.aig?.aig_input_tokens&&aigCost.aig_output_tokens===receipt.aig?.aig_output_tokens;
      if(modeltraceMatches&&aigMatches)candidates.push({epoch,facts,modeltrace,aigRow});
    }
    if(candidates.length!==1){diagnostics.push({attempt_id:attempt.id,kind:'integrity_probe_receipt_unbound',candidate_epochs:candidates.length,policy:'Terminal receipt must match exactly one epoch within the attempt window; no probe usage is inferred.'});continue;}
    const {epoch,modeltrace,aigRow}=candidates[0],routeKnown=typeof epoch.provider==='string'&&epoch.provider&&epoch.provider!=='unknown'&&typeof epoch.requested_model==='string'&&epoch.requested_model&&epoch.requested_model===epoch.returned_model;
    const provider=routeKnown?epoch.provider:'unknown',model=routeKnown?epoch.returned_model:'unknown',base={attempt_id:attempt.id,provider,actual_provider_id:provider,model,actual_model:model,agent_model:model,role:'integrity_probe',request_purpose:'integrity_probe',integrity_route_binding:routeKnown?'integrity_epoch_probe_window_and_terminal_receipt':'terminal_receipt_bound_route_unreported',cost_cny:null};
    for(const probe of modeltrace)rows.push({...base,id:`integrity:${runId}:${probe.id}`,occurred_at:probe.at,service:'modeltrace_integrity_probe',integrity_probe_kind:'modeltrace',input_tokens:probe.payload.input_tokens,output_tokens:probe.payload.output_tokens,cached_input_tokens:null,request_count_known:true,actual_calls_known:1,integrity_probe_id:probe.id});
    const aigCost=aigRow.payload.cost,cache=aigRow.payload?.detail?.test_info?.cache_read_tokens;
    rows.push({...base,id:`integrity:${runId}:${aigRow.id}`,occurred_at:aigRow.at,service:'aig_integrity_probe',integrity_probe_kind:'aig_aggregate',input_tokens:aigCost.aig_input_tokens,output_tokens:aigCost.aig_output_tokens,cached_input_tokens:good(cache)&&cache<=aigCost.aig_input_tokens?cache:null,request_count_known:true,actual_calls_known:aigCost.aig_probe_requests,aig_checker_requests:aigCost.aig_checker_requests,integrity_probe_id:aigRow.id,aig_cache_binding:'same_persisted_aig_probe'});
  }
  return {rows,diagnostics};
}
function list(dir, limit = 5000) {try {return fs.readdirSync(dir, {withFileTypes:true}).slice(0,limit);} catch {return [];}}
function sessionFile(home, sid, at) {
  if (!/^[a-f0-9-]{36}$/i.test(sid)) return null;
  const date = Date.parse(at); if (!Number.isFinite(date)) return null;
  for (const shift of [-1,0,1]) {
    const day = new Date(date + shift * 86400000).toISOString().slice(0,10).replaceAll('-', '/');
    const dir = path.join(home, 'sessions', day);
    for (const entry of list(dir)) if (entry.isFile() && entry.name.endsWith(`-${sid}.jsonl`)) return confined(path.join(home,'sessions'),path.join(dir,entry.name));
  }
  return null;
}
const boundedValue=(value,limit=12000)=>{
  if(value===undefined)return undefined;
  const raw=typeof value==='string'?value:JSON.stringify(value),clean=redact(raw??'');
  if(clean.length>limit)return clean.slice(0,limit)+'…';
  return typeof value==='string'?parse(clean,clean):parse(clean,clean);
};
function visibleImages(text,registerImage) {
  const attachments=[];
  const cleaned=String(text).replace(/<image\b([^>]{0,8192})>\s*(?:<\/image>)?/gi,(_tag,attributes)=>{
    const attribute=name=>{const match=attributes.match(new RegExp('(?:^|\\s)'+name+'=(?:"([^"]*)"|\'([^\']*)\'|(\\[[^\\]]*\\])|([^\\s]+))','i'));return match?.slice(1).find(v=>v!==undefined)?.replaceAll('&amp;','&').replaceAll('&quot;','"');};
    const name=redact(attribute('name')||'任务观察图').slice(0,200),file=attribute('path');
    const image=attachments.length<20&&file?registerImage?.({file,name}):null;
    if(attachments.length<20)attachments.push(image||{type:'image',name,alt:name,status:'unavailable'});
    return image?'':`[图片暂不可用：${name}]`;
  });
  return {text:cleaned,attachments};
}
export function readSession(session, codexHome, {before,registerImage}={}) {
  const file = sessionFile(codexHome, session.id, session.started_at);
  if (!file) return {id:session.id,metadata:session,items:[],note:'会话文件暂不可用；会话标识来自已持久化执行事实。'};
  const fd = fs.openSync(file,'r'); let buffer,start,end,size;
  try {size=fs.fstatSync(fd).size;end=Number.isSafeInteger(before)&&before>=0?Math.min(before,size):size;start=Math.max(0,end-4*1024*1024);buffer=Buffer.alloc(end-start);fs.readSync(fd,buffer,0,buffer.length,start);} finally {fs.closeSync(fd);}
  const rows = buffer.toString('utf8').split('\n');if(start)rows.shift();const items = [],calls=new Map();
  for (const [index,line] of rows.entries()) {
    const row = parse(line,null); if (!row) continue;
    const p = row.payload || {},id=hash([session.id,row.timestamp,index,line].join(':'));
    // Whitelist visible messages and tool records; never reasoning or metadata.
    if (row.type === 'response_item' && p.type === 'message' && ['user','assistant'].includes(p.role) && p.channel !== 'analysis') {
      const text = (p.content || []).filter(c => ['input_text','output_text','text'].includes(c.type)).map(c => c.text || '').join('\n');
      if (text && !/^(?:<recommended_plugins>|<environment_context>|# AGENTS\.md instructions)/.test(text.trim())) {
        const visible=visibleImages(text.slice(0,20000),registerImage);
        items.push({id,at:row.timestamp,type:'message',role:p.role,text:redact(visible.text),attachments:visible.attachments,truncated:text.length>20000});
      }
    } else if (row.type === 'response_item' && ['function_call','function_call_output','custom_tool_call','custom_tool_call_output'].includes(p.type)) {
      const isOutput=p.type.endsWith('_output'),callId=typeof p.call_id==='string'?redact(p.call_id).slice(0,300):null;
      const argument=p.arguments??p.input,output=p.output;
      const raw=[p.name,typeof argument==='string'?argument:argument===undefined?'':JSON.stringify(argument),typeof output==='string'?output:output===undefined?'':JSON.stringify(output)].filter(Boolean).join('\n');
      const visible=visibleImages(raw.slice(0,12000),registerImage),prior=callId?calls.get(callId):null;
      const outputValue=boundedValue(output),status=isOutput?(p.isError===true||outputValue?.isError===true||outputValue?.error||outputValue?.status==='error'||outputValue?.status==='failed'?'failed':'completed'):'recorded';
      const item={id,at:row.timestamp,type:p.type,role:'tool',text:redact(visible.text),attachments:visible.attachments,truncated:raw.length>12000,
        tool_name:typeof p.name==='string'?redact(p.name).slice(0,200):prior?.tool_name||null,call_id:callId,
        arguments:boundedValue(argument),output:outputValue,status,tool_phase:isOutput?'result':'call'};
      if(isOutput&&prior)prior.status=status;
      if(!isOutput&&callId)calls.set(callId,item);
      items.push(item);
    }
  }
  return {id:session.id,metadata:session,items,previous_cursor:start||null,next_cursor:end,truncated:start>0,
    note:'默认读取最新公开记录，每页最多4 MiB；previous_cursor可读取更早内容，密钥已遮蔽。图片仅显示本轮目录内已验证的附件。'};
}

function activeSession(root, home, attempt) {
  const jobFile=confined(root,path.join(root,'attempts',attempt.id,'job.json'));
  let job;try {job=parse(readBounded(jobFile,256*1024));} catch {return null;}
  if(job?.kind!=='codex' || typeof job.prompt!=='string' || job.prompt.length<80) return null;
  const files=[];
  for(const shift of [-1,0,1]) {
    const day=new Date((attempt.started_at+shift*86400)*1000).toISOString().slice(0,10).replaceAll('-','/');
    const dir=path.join(home,'sessions',day);
    for(const e of list(dir)) if(e.isFile() && e.name.endsWith('.jsonl'))files.push(path.join(dir,e.name));
  }
  for(const candidate of files.sort().reverse().slice(0,64)) {
    const file=confined(path.join(home,'sessions'),candidate);if(!file)continue;
    const stat=fs.statSync(file);if(stat.mtimeMs<attempt.started_at*1000)continue;
    const fd=fs.openSync(file,'r'),buffer=Buffer.alloc(Math.min(stat.size,256*1024));
    try {fs.readSync(fd,buffer,0,buffer.length,0);} finally {fs.closeSync(fd);}
    const rows=buffer.toString('utf8').split('\n').map(line=>parse(line,null)).filter(Boolean);
    const meta=rows.find(r=>r.type==='session_meta')?.payload;
    if(!meta?.id || Math.abs(Date.parse(meta.timestamp)-attempt.started_at*1000)>120000)continue;
    const matched=rows.some(r=>r.type==='response_item' && r.payload?.type==='message' && r.payload.role==='user' && (r.payload.content || []).some(c=>c.type==='input_text' && c.text?.trim().startsWith(job.prompt.trim())));
    if(matched)return {session_id:meta.id,model:job.model,provider:job.provider,reasoning_effort:job.reasoning_effort};
  }
  return null;
}

export function createDetailReader({root, packageRoot, codexHome = path.join(os.homedir(),'.codex')}) {
  let cachedKey, cached; const assets = new Map(), sessions = new Map(), sessionAssets=new Map(), receiptSessions=new Map();
  let sealedAttemptPaths=[];
  const fileDigest=createFileDigestReader();
  function project(snapshot) {
    const replayIndex=confined(root,path.join(root,'reports/dashboard-replay-index.json'));
    const replayStat=replayIndex?fs.statSync(replayIndex):null;
    const operationsFile=confined(root,path.join(root,'reports/infrastructure-status.json'));
    const operationsStat=operationsFile?fs.statSync(operationsFile):null;
    const journalStamp=(snapshot.tasks||[]).filter(t=>t.state==='running').map(t=>{const dir=path.join(root,'attempts',t.id+'-'+t.attempts);return ['scheduler.json','body/scheduler.json'].map(name=>{try{return fs.statSync(path.join(dir,name)).mtimeMs;}catch{return 0;}}).join(':');}).join('|');
    const integrityFile=confined(root,path.join(root,'reports/integrity-current.json'));
    const integrityStamp=integrityFile?fs.statSync(integrityFile).mtimeMs:0;
    const activeCodex=(snapshot.tasks||[]).some(t=>t.state==='running'&&['proposal','repair','conversation','integrity'].includes(t.kind));
    const projectionKey=[snapshot.snapshot_id,replayStat?.mtimeMs,replayStat?.size,operationsStat?.mtimeMs,journalStamp,integrityStamp,activeCodex?Math.floor(Date.now()/10000):0,reportInputStamp(root,snapshot)].join(':');
    if (cachedKey === projectionKey && cached) return cached;
    const dbFile = confined(root,path.join(root,'state.sqlite'));
    if (!dbFile) return snapshot;
    const {DatabaseSync} = require('node:sqlite');
    const db = new DatabaseSync(dbFile,{readOnly:true}); let attempts, usage, evaluations, taskSpecs=[], rawTaskSpecs=new Map(), integrityProbes=[], integrityEpochs=[], usageMetadata=new Map();
    try {
      db.exec('PRAGMA query_only=ON; BEGIN');
      const revision = db.prepare('SELECT MAX(id) AS revision FROM events').get().revision || 0;
      const expected = Math.max(0,...(snapshot.events || []).map(e => Number(e.id) || 0));
      if (revision !== expected) return {...snapshot,dashboard:{status:'awaiting_projection',note:'等待控制器发布同一事件版本的完整投影。',archive_port:8896}};
      if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").get())taskSpecs=db.prepare('SELECT id,spec FROM tasks').all().map(t=>{const spec=parse(t.spec);rawTaskSpecs.set(t.id,spec);return {id:t.id,split:spec.split||null,units_count:Array.isArray(spec.units)?spec.units.length:null};});
      attempts = db.prepare('SELECT * FROM attempts ORDER BY started_at LIMIT 10000').all();
      usage = db.prepare('SELECT u.*,a.ended_at,a.started_at FROM usage u JOIN attempts a ON a.id=u.attempt_id ORDER BY COALESCE(a.ended_at,a.started_at),u.id LIMIT 100000').all();
      if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='usage_metadata'").get())usageMetadata=new Map(db.prepare('SELECT id,body FROM usage_metadata').all().map(row=>[row.id,parse(row.body)]));
      evaluations = db.prepare('SELECT * FROM evaluations ORDER BY created_at,id LIMIT 100000').all();
      if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='integrity_probes'").get()&&db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='integrity_epochs'").get()){
        integrityProbes=db.prepare('SELECT id,epoch_id,at,body FROM integrity_probes ORDER BY id LIMIT 10000').all();
        integrityEpochs=db.prepare('SELECT id,body FROM integrity_epochs LIMIT 1000').all();
      }
    } finally {try {db.exec('ROLLBACK');} finally {db.close();}}
    // A single projection uses the same immutable DB receipt in several views.
    // Parse it once per row/rebuild; never reuse across fact revisions.
    const results=new Map(attempts.map(a=>[a.id,parse(a.result)]));
    const usageCorrection=correctCodexTurnUsage({usage,attempts,usageMetadata,codexHome});
    usage=usageCorrection.rows;
    assets.clear(); sessions.clear(); receiptSessions.clear();
    const taskMap = new Map((snapshot.tasks || []).map(t=>[t.id,t]));
    const attemptMap=new Map(attempts.map(a=>[a.id,{...a,result:results.get(a.id)}]));
    sealedAttemptPaths=attempts.filter(a=>rawTaskSpecs.get(a.task_id)?.split==='selection'||rawTaskSpecs.get(a.task_id)?.split==='holdout'&&snapshot.run?.holdout_revealed!==true).map(a=>path.join(root,'attempts',a.id)+path.sep);
    const dashboard = {task_specs:snapshot.task_specs||taskSpecs,status:'ready',snapshot_id:snapshot.snapshot_id,archive_port:8896,sessions:[],workers:[],media:[],reports:[],metrics:[],usage_timeline:[],expenses:{},
      truncation:{attempts:attempts.length>=10000,usage:usage.length>=100000,evaluations:evaluations.length>=100000}};
    dashboard.usage_correction=usageCorrection.audit;
    if(operationsFile){
      const operations=parse(readBounded(operationsFile));
      dashboard.infrastructure_operations=normalizeOperations(operations);
      if(dashboard.infrastructure_operations.availability==='available'&&operations?.observer?.kind==='deterministic')dashboard.observer=operations.observer;
    }
    function media(file, info) {
      const attempt=attemptMap.get(info.attempt_id)||{},task=taskMap.get(info.task_id||attempt.task_id)||{};
      info=publicMediaFacts({media:info,task,spec:rawTaskSpecs.get(task.id)||{},attempt,evaluations,holdoutRevealed:snapshot.run?.holdout_revealed===true});
      if(!info)return;
      const target = typeof file === 'string' && confined(root,file); if (!target || !/\.(png|jpe?g|webp|mp4|webm)$/i.test(target)) return;
      const id=hash(target); if(assets.has(id)) {const indexed=dashboard.media.find(m=>m.id===id);if(indexed)Object.assign(indexed,info);return;}
      assets.set(id,{file:target,type:/\.(mp4|webm)$/i.test(target)?'video/'+path.extname(target).slice(1):'image/'+(path.extname(target).slice(1)==='jpg'?'jpeg':path.extname(target).slice(1))});
      dashboard.media.push({id,...info,type:/\.(mp4|webm)$/i.test(target)?'video':'image',url:'/api/media/'+id});
    }
    function addSession(binding,a,t,role) {
      const sid=binding?.session_id; if (!sid || !/^[a-f0-9-]{36}$/i.test(sid)) return;
      const matching=usage.filter(u=>u.attempt_id===a.id && u.provider===binding.provider && u.model===binding.model);
      const item={id:sid,task_id:a.task_id,attempt_id:a.id,kind:role || t.kind,scope:t.scope,provider:binding.provider,model:binding.model,status:a.ended_at?(results.get(a.id).outcome || 'completed'):t.state,started_at:iso(a.started_at),ended_at:iso(a.ended_at),input_tokens:sum(matching.map(u=>u.input_tokens)),cached_input_tokens:sum(matching.map(u=>u.cached_input_tokens)),output_tokens:sum(matching.map(u=>u.output_tokens)),detail_url:'/api/codex/'+sid};
      item.reasoning_effort=binding.reasoning_effort || binding.effort || null;
      item.transcript_available=Boolean(sessionFile(codexHome,sid,item.started_at));
      const taskSpec=rawTaskSpecs.get(t.id)||{},receipt=results.get(a.id);
      if(t.kind==='conversation'&&!taskSpec.native_message){
        const rows=[['user',taskSpec.message_text,iso(a.started_at)],['assistant',receipt.response,iso(a.ended_at)]].filter(([,text])=>typeof text==='string'&&text.trim()).map(([role,text,at])=>({id:hash(a.id+':receipt:'+role),at,type:'message',role,text:redact(text).slice(0,20000),truncated:text.length>20000,source:'task_receipt',attachments:[]}));
        if(rows.length)receiptSessions.set(sid,[...(receiptSessions.get(sid)||[]),...rows].slice(-40));
      }
      item.transcript_source=item.transcript_available?'codex_rollout':receiptSessions.has(sid)?'task_receipt':null;
      item.transcript_complete=item.transcript_available;
      item.transcript_available=item.transcript_available||receiptSessions.has(sid);
      if(sessions.has(sid)){
        const old=sessions.get(sid);if(old.attempt_id===a.id)return;
        for(const key of ['input_tokens','cached_input_tokens','output_tokens'])item[key]=Number.isFinite(old[key])&&Number.isFinite(item[key])?old[key]+item[key]:null;
        item.started_at=old.started_at;item.execution_mode='persistent-controller-conversation';
        Object.assign(old,item);return;
      }
      sessions.set(sid,item); dashboard.sessions.push(item);
    }
    for (const a of attempts) {
      const t=taskMap.get(a.task_id); if(!t) continue;
      const result=results.get(a.id),process=parse(a.process);
      let hardware=null,hardwareEvidence=null,journal={};
      for(const relative of ['scheduler.json','body/scheduler.json']){try{const value=parse(readBounded(confined(root,path.join(root,'attempts',a.id,relative))));if(value.job_id)journal=value;}catch{}}
      for(const relative of ['remote-output/bootstrap-receipt.json','body/remote-output/bootstrap-receipt.json']) {try {const file=confined(root,path.join(root,'attempts',a.id,relative));const receipt=parse(readBounded(file));if(receipt.gpu_query){hardware=String(receipt.gpu_query).split(',')[0].trim();hardwareEvidence=path.relative(root,file);}} catch {}}
      dashboard.workers.push(schedulerFact({attempt:a,task:t,result,process,journal,hardware,hardwareEvidence}));
      addSession(result.execution_model,a,t);
      if(!result.execution_model?.session_id && usage.some(u=>u.attempt_id===a.id && u.usage_correction?.source==='not_observed_recovered_from_rollout'))addSession(process,a,t);
      if(!a.ended_at && !result.execution_model?.session_id) addSession(process.session_id?process:activeSession(root,codexHome,a),a,t); addSession(result.smoke_review?.reviewer,a,t,'smoke_review');
      for (const [index,episode] of (result.episodes || []).entries()) {
        const evidence=episode.integration_evidence || {}, episodeId=evidence.evaluation?.episode_id || episode.binding?.episode_id;
        for(const label of ['before','after']) media(evidence.observation?.[label]?.path,{task_id:a.task_id,attempt_id:a.id,episode_id:episodeId,label});
        const episodeDir=result.artifacts?.episodes?.[index];
        const dir=typeof episodeDir==='string' && confined(root,episodeDir);
        if(dir) {
          for(const label of ['initial','final']) media(path.join(dir,'native-evidence',`input-${label}-rgb.png`),{task_id:a.task_id,attempt_id:a.id,episode_id:episodeId,label});
          for(const entry of [...list(dir,100),...list(path.join(dir,'native-evidence'),100).map(e=>({name:'native-evidence/'+e.name,isFile:()=>e.isFile()}))]) if(entry.isFile() && /\.(mp4|webm)$/i.test(entry.name)) media(path.join(dir,entry.name),{task_id:a.task_id,attempt_id:a.id,episode_id:episodeId,label:entry.name});
        }
      }
      for (const evidence of result.smoke_evidence || []) for(const label of ['before','after']) media(evidence.observation?.[label]?.path,{task_id:a.task_id,attempt_id:a.id,episode_id:evidence.binding?.episode_id || evidence.native_binding?.episode_id,label});
    }
    // Replay generation belongs to the outer developer. This server only indexes
    // explicitly published, current-run MP4 files and retains their limitations.
    if(replayIndex) {
      const index=parse(readBounded(replayIndex),[]),rows=Array.isArray(index)?index:index.media||index.manifest||[];
      const replayKeys=new Set();
      for(const row of Array.isArray(rows)?rows.slice(0,5000):[]) {
        if(!row||typeof row.file_path!=='string'||!/\.mp4$/i.test(row.file_path)||row.split==='selection'||row.split==='holdout'&&snapshot.run?.holdout_revealed!==true)continue;
        const file=confined(root,path.resolve(root,row.file_path));if(!file)continue;
        const info={};
        for(const key of ['media_id','label','title','model','candidate_id','scope','suite','split','episode_id','attempt_id','task_id','recording_kind','source_frame_count','duration_seconds','original_duration_seconds','playback_speed','edited','source_time_range','limitations','source_evidence','task_success','scored','outcome'])if(row[key]!==undefined)info[key]=row[key];
        media(file,info);
        // Reuse the replay's published, receipt-bound frame manifest. Only the
        // first/last authentic frames become operator previews; no private receipt
        // content, oracle state or unverified arbitrary file is published.
        const source=row.source_evidence||{},manifestFile=confined(root,source.source_frame_manifest||'');
        const frameManifest=manifestFile?parse(readBounded(manifestFile)):null;
        if(frameManifest?.receipt_sha256 && frameManifest.receipt_sha256===source.receipt_sha256 && frameManifest.receipt===source.receipt_path && Array.isArray(frameManifest.frames)) {
          const frames=frameManifest.frames,ends=frames.length>1?[frames[0],frames.at(-1)]:frames.slice(0,1);
          for(const [i,frame] of ends.entries()) {
            const frameFile=confined(root,frame?.file||'');
            if(!frameFile || !/^[a-f0-9]{64}$/i.test(frame.sha256||'') || fs.statSync(frameFile).size>16*1024*1024)continue;
            if(fileDigest(frameFile)!==frame.sha256)continue;
            media(frameFile,{task_id:row.task_id,attempt_id:row.attempt_id,episode_id:row.episode_id,split:row.split,label:i===0?'首个观察帧':'最后观察帧',source_evidence:{receipt_path:source.receipt_path,receipt_sha256:source.receipt_sha256,source_frame_manifest:source.source_frame_manifest,frame_sha256:[frame.sha256]}});
          }
        }
        if(row.attempt_id&&row.episode_id)replayKeys.add(JSON.stringify([row.attempt_id,row.episode_id]));
      }
      for(const replay of dashboard.media.filter(m=>m.type==='video')) {
        replay.source_images=dashboard.media.filter(m=>m.type==='image'&&m.attempt_id===replay.attempt_id&&m.episode_id===replay.episode_id).map(({id,url,label})=>({id,url,label}));
      }
      dashboard.media=dashboard.media.filter(m=>m.type!=='image'||!replayKeys.has(JSON.stringify([m.attempt_id,m.episode_id])));
    }
    dashboard.candidate_artifacts=(snapshot.candidates||[]).map(c=>{
      const file=typeof c.artifact==='string'?confined(root,path.join(c.artifact,'prompt.md')):null;
      try {
        const text=readBounded(file,1024*1024);if(text===null)return {candidate_id:c.id};
        const sha256=createHash('sha256').update(text).digest('hex');
        const manifestFile=confined(root,path.join(c.artifact,'candidate.json'));
        const candidate=manifestFile?parse(readBounded(manifestFile,256*1024)):null;
        const moduleEvidence=[];
        for(const attempt of attempts.filter(a=>taskMap.get(a.task_id)?.candidate_id===c.id)){
          const result=results.get(attempt.id);
          for(const episode of result.episodes||[]){
            const file=confined(root,episode.artifacts?.native_result||'');
            const native=file?parse(readBounded(file)):null;
            if(native?.artifacts?.candidate_manifest)moduleEvidence.push({attempt_id:attempt.id,
              loaded:native.artifacts.module_loads||[],tool_calls:native.artifacts.module_tool_calls||[],
              context_observations:native.artifacts.context_observations||null});
          }
        }
        return {candidate_id:c.id,research:candidate?.research??null,mechanism:candidate?.mechanism??null,
          module_evidence:moduleEvidence,
          modules:candidate?.plugins??[],prediction:candidate?.prediction??null,falsification:candidate?.falsification??null,
          prompt_hash:sha256,prompt_bytes:Buffer.byteLength(text),prompt_chars:[...text].length,prompt:{verified:true,length_source:'current_candidate_artifact_bytes',source_path:file,sha256},artifact_provenance:[{path:file,sha256}]};
      }catch{return {candidate_id:c.id};}
    });
    const uniqueEval=new Map();
    for(const e of evaluations) {const key=JSON.stringify([e.candidate_id,e.scope,e.model,e.split,e.episode_id]);if(e.valid && !uniqueEval.has(key)) uniqueEval.set(key,e);}
    // Public measured facts only: no task instructions, oracle routes or private goals.
    // Keep failures and repeated attempts for audit; metrics consume first-valid rows.
    dashboard.evaluations=evaluations.filter(e=>e.split!=='holdout'||snapshot.run?.holdout_revealed===true).map(e=>({
      id:e.id,task_id:e.task_id,attempt_id:e.attempt_id,candidate_id:e.candidate_id,scope:e.scope,model:e.model,split:e.split,
      episode_id:e.episode_id,valid:!!e.valid,success:e.valid?!!e.success:null,metrics:parse(e.metrics),
      failure:parse(e.failure,null),created_at:iso(e.created_at),
      selected_first_valid:uniqueEval.get(JSON.stringify([e.candidate_id,e.scope,e.model,e.split,e.episode_id]))?.id===e.id,
    }));
    const groups=new Map();
    for(const e of uniqueEval.values()) {const key=JSON.stringify([e.candidate_id,e.scope,e.model,e.split]);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(e);}
    for(const group of groups.values()) {const e=group[0], row={candidate_id:e.candidate_id,scope:e.scope,model:e.model,split:e.split,valid:group.length,metrics:{}};for(const name of ['spl','distance_to_goal','ndtw','path_length','steps_taken','oracle_success']) {const vals=group.map(e=>parse(e.metrics)[name]).filter(good);row.metrics[name]=vals.length?vals.reduce((a,b)=>a+b,0)/vals.length:null;row.metrics[name+'_count']=vals.length;} dashboard.metrics.push(row);}
    // Integrity work is paid work. It has a canonical row ID even before the
    // controller mirrors it into `usage`; once mirrored, retain the immutable
    // probe metadata and count the exact same canonical fact only once.
    const integrity=integrityUsageFacts({runId:snapshot.run?.id||snapshot.run_id||'unknown',tasks:snapshot.tasks||[],attempts,probes:integrityProbes,epochs:integrityEpochs});
    const integrityById=new Map(integrity.rows.map(row=>[row.id,row]));
    const canonicalUsageId=row=>{
      const id=String(row.id||'');if(integrityById.has(id))return id;
      const prefix=String(row.attempt_id||'')+':';const stripped=id.startsWith(prefix)?id.slice(prefix.length):'';
      return integrityById.has(stripped)?stripped:null;
    };
    const ordinaryUsage=[];const mirrored=new Set();
    for(const row of usage){const canonical=canonicalUsageId(row);if(canonical){mirrored.add(canonical);continue;}const metadata=usageMetadata.get(row.id)||{};ordinaryUsage.push({...row,cached_tokens:row.cached_input_tokens,occurred_at:metadata.ended_at||metadata.started_at||iso(row.ended_at || row.started_at),request_count_known:!!metadata.request_id,actual_calls_known:metadata.request_id?1:null,request_id:metadata.request_id,role:metadata.purpose||taskMap.get(attemptMap.get(row.attempt_id)?.task_id)?.kind||'unknown',task_kind:taskMap.get(attemptMap.get(row.attempt_id)?.task_id)?.kind||null});}
    const integrityRows=integrity.rows.map(row=>({...row,ledger_source:mirrored.has(row.id)?'controller_usage_mirror_enriched_from_integrity_probe':'integrity_probe_table_pending_usage_mirror'}));
    const priced=priceUsageRows([...ordinaryUsage,...integrityRows]);
    dashboard.usage_timeline=priced.map(u=>({id:u.id,request_count_known:u.request_count_known===true,actual_calls_known:u.actual_calls_known??null,timestamp_kind:u.role==='integrity_probe'?'integrity_probe_aggregate':'attempt_completion',at:u.occurred_at,attempt_id:u.attempt_id,provider:u.provider,actual_provider_id:u.actual_provider_id??u.provider,model:u.model,actual_model:u.actual_model??u.model,agent_model:u.agent_model??u.model,role:u.role||'unknown',task_kind:u.task_kind||null,service:u.service??null,request_purpose:u.request_purpose??null,integrity_probe_kind:u.integrity_probe_kind??null,integrity_route_binding:u.integrity_route_binding??null,ledger_source:u.ledger_source??'controller_usage_table',accounting_basis:u.accounting_basis??'attempt_usage_receipt',usage_correction:u.usage_correction??null,session_id:u.session_id??null,input_tokens:u.input_tokens,cached_input_tokens:u.cached_input_tokens,output_tokens:u.output_tokens,cost_cny:u.cost_cny,reference_cost:u.price_reference.base ?? null,reference_currency:u.price_reference.currency ?? null,reference_lower:u.price_reference.lower ?? null,reference_upper:u.price_reference.upper ?? null,selected_cost_cny:u.provider==='krill' && good(u.price_reference.base)?u.price_reference.base*190/840:null}));
    const components=[];
    for(const key of new Set(priced.map(u=>u.provider+'|'+u.model))) {
      const rows=priced.filter(u=>u.provider+'|'+u.model===key), p=rows[0],krill=p.provider==='krill', factor=krill?190/840:1;
      components.push({id:hash(key),label:p.provider+' / '+p.model,currency:krill?'CNY':p.price_reference.currency,amount:sum(rows.map(u=>good(u.price_reference.base)?u.price_reference.base*factor:null)),lower:sum(rows.map(u=>good(u.price_reference.lower)?u.price_reference.lower*factor:null)),upper:sum(rows.map(u=>good(u.price_reference.upper)?u.price_reference.upper*factor:null)),basis:krill?'Krill 官方 API 参考 × 190/840 的配额消耗估算；非账单':'标准 API 对照估算；不代表订阅实付',selected:krill,unknown_requests:rows.filter(u=>!good(u.price_reference.base)).length});
    }
    dashboard.integrity_usage={rows:integrityRows.length,mirrored_rows:mirrored.size,diagnostics:integrity.diagnostics};
    dashboard.expenses={components,known_actual_cny:sum(usage.map(u=>u.cost_cny)),unknown_cost_requests:usage.filter(u=>!good(u.cost_cny)).length,note:'币种分别展示。百炼订阅本轮扣减及 GPU 实付未知；历史账户配额不归入本轮。Krill 仅按已记录用量估算，不代表实际账单。'};
    for(const entry of list(path.join(root,'reports'),100)) if(entry.isFile() && /\.md$/i.test(entry.name)) {
      const file=confined(root,path.join(root,'reports',entry.name));if(!file)continue;const id=hash(file);assets.set(id,{file,type:'text/plain; charset=utf-8'});dashboard.reports.push({id,title:entry.name,url:'/api/reports/'+id});
    }
    const addReport=(file,title,base=root)=>{const target=confined(base,file);if(!target)return;const id=hash(target);assets.set(id,{file:target,root:base,type:'text/plain; charset=utf-8'});dashboard.reports.push({id,title,url:'/api/reports/'+id});};
    const reportData=reportFacts({root,packageRoot,snapshot,addReport});
    dashboard.reports.push(...reportData.reports);
    dashboard.report_delivery=reportData.report_delivery;
    for(const name of ['final-summary.json','continuation-summary.json']) addReport(path.join(root,'launch-support',name),name);
    dashboard.reports.push(...[
      ['existing-plan','既有方案（飞书）','https://example.feishu.cn/wiki/XmNdw6RS6ihImmkgCy4cb08FnWh'],
      ['historical-retrospective','历史复盘（飞书）','https://example.feishu.cn/wiki/GJcNwR9X6iwecSkQU4icbYzbnOc'],
      ['retrospective-parent','历史复盘目录（飞书）','https://example.feishu.cn/wiki/HqP2wCUOQi5aVekCYBXcwiotnFf'],
    ].map(([id,title,url])=>({id,title,url,external:true,current_run_synced:false})));
    dashboard.report_sync=reportData.report_sync;
    dashboard.integrity=(snapshot.smoke_checks || []).map(check=>({type:'configured_model_evidence',task_id:check.task_id,scope:check.scope,model:check.model,reviewer:check.reviewer,model_check:check.checks?.model ?? null,summary:check.summary,note:'持久化冒烟证据中的模型接入核验，不是新的模型身份探测或 canary 测试。'}));
    dashboard.detail_revision=hash(projectionKey);
    cachedKey=projectionKey;cached={...snapshot,usage:aggregateUsageReceipts(usage),dashboard};return cached;
  }
  function sessionImage(sessionId,{file,name}) {
    const target=confined(root,path.resolve(root,file));
    if(!target || !/\.(?:png|jpe?g|webp)$/i.test(target) || sealedAttemptPaths.some(prefix=>target.startsWith(prefix)))return null;
    const stat=fs.statSync(target);if(!stat.isFile()||stat.size>16*1024*1024||stat.size<12)return null;
    const fd=fs.openSync(target,'r'),header=Buffer.alloc(12);try{fs.readSync(fd,header,0,12,0);}finally{fs.closeSync(fd);}
    const type=header.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))?'image/png':header[0]===255&&header[1]===216&&header[2]===255?'image/jpeg':header.toString('ascii',0,4)==='RIFF'&&header.toString('ascii',8,12)==='WEBP'?'image/webp':null;
    if(!type)return null;
    const id=hash('session-image:'+sessionId+':'+target);
    sessionAssets.set(id,{file:target,type,sessionId});
    while(sessionAssets.size>2048)sessionAssets.delete(sessionAssets.keys().next().value);
    return {type:'image',id,url:'/api/media/'+id,name,alt:name,status:'available'};
  }
  return {project,asset:id=>assets.get(id)||(sessions.has(sessionAssets.get(id)?.sessionId)&&!sealedAttemptPaths.some(prefix=>sessionAssets.get(id)?.file.startsWith(prefix))?sessionAssets.get(id):undefined),
    session:(id,options)=>{
      if(!sessions.has(id))return null;
      const metadata=sessions.get(id);
      if(!sessionFile(codexHome,id,metadata.started_at)&&receiptSessions.has(id))return {id,metadata,items:receiptSessions.get(id),source:'task_receipt',transcript_complete:false,previous_cursor:null,next_cursor:null,truncated:false,note:'会话临时文件已释放；以下为任务回执中保存的操作人员消息与最终回答，不是完整执行记录。'};
      return readSession(metadata,codexHome,{...options,registerImage:info=>sessionImage(id,info)});
    }};
}
