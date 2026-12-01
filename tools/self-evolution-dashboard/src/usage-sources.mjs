/** Registered Codex roots and proven descendants; numerical metadata only. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {numericUsage,USAGE_VERSION} from './usage.mjs';
import {parseInstant} from './time.mjs';
import {subscriptionObservationConfig} from './quota-observations.mjs';
const caches=new Map(),headers=new Map(),MAX_SOURCE_CACHES=256,MAX_HEADER_CACHES=2048;
const sidPattern=/^[0-9a-f]{8}-[0-9a-f-]{27}$/i;
const read=file=>{try{return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}};
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);
const safeString=v=>typeof v==='string'&&v.length<160?v:null;
const usage=value=>{const out=numericUsage(value);if(Number.isSafeInteger(value?.cache_write_input_tokens)&&value.cache_write_input_tokens>=0)out.cache_write_tokens=value.cache_write_input_tokens;return out;};
function keepBounded(map,key,value,limit){map.delete(key);map.set(key,value);while(map.size>limit)map.delete(map.keys().next().value);}
function sessionFiles(root){
  const files=[];
  const walk=(dir,depth)=>{if(depth>4)return;let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch{return;}for(const e of entries){if(e.isSymbolicLink())continue;const p=path.join(dir,e.name);if(e.isFile()&&/rollout-.*\.jsonl$/.test(e.name))files.push(p);else if(e.isDirectory()&&/^\d+$/.test(e.name))walk(p,depth+1);}};
  walk(root,0);return files.sort();
}
function firstLineMetadata(file){
  // Discovery reads only the first line, bounded at 64 KiB. Unrelated histories
  // are never scanned, and no prompt/cwd/agent nickname is retained in this index.
  const st=fs.statSync(file),version=st.ino+'|'+st.size+'|'+st.mtimeMs,previous=headers.get(file);
  // Rollouts are immutable append-only sources; an append cannot change line 1.
  if(previous&&(previous.version===version||(previous.ino===st.ino&&st.size>previous.size))){keepBounded(headers,file,previous,MAX_HEADER_CACHES);return previous.metadata;}
  const fd=fs.openSync(file,'r');let text='';
  try{const bytes=Buffer.alloc(Math.min(st.size,65536));let count=0,end=-1;
    // Buffer only to the first newline; trailing bytes from the final filesystem
    // chunk are discarded unread. No later line is decoded, parsed or indexed.
    while(count<bytes.length){const n=fs.readSync(fd,bytes,count,Math.min(4096,bytes.length-count),count);if(!n)break;const newline=bytes.subarray(count,count+n).indexOf(10);if(newline>=0){end=count+newline;break;}count+=n;}
    if(end<0&&count===65536)return null;text=bytes.subarray(0,end<0?count:end).toString('utf8');
  }finally{fs.closeSync(fd);}
  let metadata=null;
  try{const e=JSON.parse(text),p=e.payload||{},spawn=p.source?.subagent?.thread_spawn,parent=spawn?.parent_thread_id;
    if(e.type==='session_meta'&&sidPattern.test(p.id||'')&&path.basename(file).endsWith('-'+p.id+'.jsonl'))metadata={session_id:p.id,parent_thread_id:sidPattern.test(parent||'')?parent:null,forked_from_id:sidPattern.test(p.forked_from_id||'')?p.forked_from_id:null,model_provider:safeString(p.model_provider),started_at:e.timestamp||p.timestamp||null};
  }catch{/* Invalid first-line metadata never permits a full history scan. */}
  keepBounded(headers,file,{version,ino:st.ino,size:st.size,metadata},MAX_HEADER_CACHES);return metadata;
}
function addSetting(cache,sid,timestamp,values,origin){
  if(!Number.isFinite(parseInstant(timestamp))){cache.invalidTimestamp=true;return;}
  const previous=cache.current||{},next={...previous,...Object.fromEntries(Object.entries(values).filter(([,v])=>v!==null&&v!==undefined))};
  if(JSON.stringify(previous)===JSON.stringify(next))return;
  cache.current=next;const setting={session_id:sid,occurred_at:timestamp,...next,origin};setting.setting_id=hash(setting);cache.settings.push(setting);
}
function quotaMetadata(value){
  if(!value||typeof value!=='object')return null;
  const out={plan_type:safeString(value.plan_type),limit_id:safeString(value.limit_id)};
  for(const k of ['primary','secondary']){const w=value[k];if(w&&Number.isFinite(w.used_percent)&&Number.isFinite(w.window_minutes)&&Number.isFinite(w.resets_at))out[k]={used_percent:w.used_percent,window_minutes:w.window_minutes,resets_at:w.resets_at};}
  return out.primary||out.secondary?out:null;
}
function scan(file,sid,cache){
  const stat=fs.statSync(file);if(cache.ino!==stat.ino||cache.offset>stat.size){Object.assign(cache,{offset:0,checkpoints:[],settings:[],quota_snapshots:[],requests:new Map(),turnContexts:new Map(),boundTurnSettings:new Set(),verified:false,lastUsage:null,lastQuota:null,quotaSeen:new Set(),current:null,invalidTimestamp:false,ino:stat.ino,isChild:false,ownSettingsStarted:false});}
  const fd=fs.openSync(file,'r');let position=cache.offset,pending=Buffer.alloc(0);
  try{while(position<stat.size){const b=Buffer.alloc(Math.min(1024*1024,stat.size-position));const count=fs.readSync(fd,b,0,b.length,position);if(!count)break;position+=count;const combined=Buffer.concat([pending,b.subarray(0,count)]),end=combined.lastIndexOf(10);if(end<0){pending=combined;if(pending.length>32*1024*1024)throw Error('oversized metadata line');continue;}pending=combined.subarray(end+1);
    for(const line of combined.subarray(0,end+1).toString('utf8').split('\n')){
      if(!cache.verified){if(!line.trim())continue;const header=JSON.parse(line);if(header.type!=='session_meta'||header.payload?.id!==sid)throw Error('registered session identity mismatch');cache.verified=true;cache.isChild=Boolean(header.payload.source?.subagent?.thread_spawn?.parent_thread_id);addSetting(cache,sid,header.timestamp||header.payload.timestamp,{actual_provider_id:safeString(header.payload.model_provider)},'session_meta');continue;}
      // Parse only allowlisted structural records, then copy allowlisted metadata fields.
      const payloadStart=line.indexOf('"payload"');if(payloadStart<0)continue;const prefix=line.slice(0,payloadStart);
      if(!/"type"\s*:\s*"(?:event_msg|turn_context|token_usage_record)"/.test(prefix))continue;
      if(/"type"\s*:\s*"event_msg"/.test(prefix)&&!/"type"\s*:\s*"(?:token_count|thread_settings_applied)"/.test(line))continue;
      let e;try{e=JSON.parse(line);}catch{continue;}const p=e.payload||{};
      if(!Number.isFinite(parseInstant(e.timestamp))){cache.invalidTimestamp=true;continue;}
      if(e.type==='turn_context'){
        const values={model:safeString(p.model),actual_provider_id:safeString(p.model_provider||p.model_provider_id),service_tier:safeString(p.service_tier),turn_id:safeString(p.turn_id)};
        if(cache.isChild){
          // Do not publish copied parent contexts. A later own-thread response
          // with this exact turn_id is required before this setting is evidence.
          if(values.turn_id)keepBounded(cache.turnContexts,values.turn_id,{session_id:sid,occurred_at:e.timestamp,...cache.current,...Object.fromEntries(Object.entries(values).filter(([,v])=>v!==null)),origin:'turn_context',ownership_evidence:'own_token_usage_record.thread_id_and_turn_id'},256);
        }else addSetting(cache,sid,e.timestamp,values,'turn_context');
        continue;
      }
      if(e.type==='event_msg'&&p.type==='thread_settings_applied'){if(p.thread_id&&p.thread_id!==sid)continue;if(cache.isChild&&p.thread_id!==sid)continue;cache.ownSettingsStarted=true;const s=p.thread_settings||{};addSetting(cache,sid,e.timestamp,{model:safeString(s.model),actual_provider_id:safeString(s.model_provider_id||s.model_provider),service_tier:safeString(s.service_tier)},'thread_settings_applied');continue;}
      if(e.type==='token_usage_record'){
        // Child records retain their parent's session_id; thread_id owns this cumulative counter.
        if(p.thread_id!==sid)continue;
        const total=usage(p.thread_token_usage),own=usage(p.usage);if(!Object.keys(total).length||!Object.keys(own).length)continue;
        const identity=JSON.stringify(total),id=hash([sid,p.response_id||p.turn_id,e.timestamp,total]);
        let boundTurn=cache.isChild?cache.turnContexts.get(p.turn_id):null;
        if(boundTurn&&parseInstant(boundTurn.occurred_at)>parseInstant(e.timestamp))boundTurn=null;
        if(boundTurn){boundTurn={...boundTurn,setting_id:hash(boundTurn)};if(!cache.boundTurnSettings.has(boundTurn.setting_id)){cache.settings.push(boundTurn);cache.boundTurnSettings.add(boundTurn.setting_id);}}
        // The cumulative identity links this request to a checkpoint without summing duplicate response records.
        const request={request_id:id,response_key:p.response_id?hash([sid,p.response_id]):null,occurred_at:e.timestamp,usage:own,thread_token_usage:total,turn_id:safeString(p.turn_id),settings_at_request:{...(boundTurn||cache.current)},origin:'token_usage_record'};
        cache.requests.set(identity,request);
        // A fork replays the parent's token_count with the new timestamp. Only
        // child thread_id owns its counter; session_id deliberately stays root.
        if(cache.isChild&&cache.lastUsage!==identity){cache.lastUsage=identity;cache.checkpoints.push({session_id:sid,occurred_at:e.timestamp,checkpoint_id:hash([sid,e.timestamp,total]),usage:total,last_token_usage:own,settings_at_checkpoint:{...cache.current},request,quota_plan_type:null,origin:'registered_descendant_token_usage_record'});}
        continue;
      }
      if(e.type!=='event_msg'||p.type!=='token_count')continue;
      const total=usage(p.info?.total_token_usage);if(!Object.keys(total).length)continue;
      if(cache.isChild&&!cache.requests.has(JSON.stringify(total)))continue;
      const quota=quotaMetadata(p.rate_limits);
      if(quota){const quotaKey=JSON.stringify([e.timestamp,cache.current?.actual_provider_id,quota]);cache.quotaSeen??=new Set();if(!cache.quotaSeen.has(quotaKey)){cache.quotaSeen.add(quotaKey);cache.quota_snapshots.push({session_id:sid,occurred_at:e.timestamp,...quota,usage:total,actual_provider_id:cache.current?.actual_provider_id||'unknown',account_identity:'unknown',origin:'registered_rollout_token_count'});}}
      const usageIdentity=JSON.stringify(total);if(cache.lastUsage===usageIdentity)continue;cache.lastUsage=usageIdentity;
      const identity=hash([sid,e.timestamp,total]);if(cache.checkpoints.at(-1)?.checkpoint_id===identity)continue;
      const request=cache.requests.get(usageIdentity);
      cache.checkpoints.push({session_id:sid,occurred_at:e.timestamp,checkpoint_id:identity,usage:total,last_token_usage:usage(p.info?.last_token_usage),settings_at_checkpoint:{...cache.current},request:request||null,quota_plan_type:quota?.plan_type||null});
    }cache.offset=position-pending.length;
  }}finally{fs.closeSync(fd);}
}
function foregroundFacts(root,sessionsRoot,errors){
  const evidencePath=path.join(root,'control/maintenance/usage-pricing-20260918T060241Z/VERIFIED_FOREGROUND_USAGE_SOURCE.json'),evidence=read(evidencePath);
  if(!evidence)return {foreground_allocations:[],foreground_coverage:{status:'not_authorized',global_account_activity:'unknown'}};
  const sid=evidence.session_id,t0=read(path.join(root,'run.json'))?.t0,start=parseInstant(t0||'');
  if(!sidPattern.test(sid||'')||!Number.isFinite(start)){errors.push({error:'Authorized foreground identity or experiment T0 is invalid; no usage was attributed.'});return {foreground_allocations:[],foreground_coverage:{status:'invalid_evidence',global_account_activity:'unknown'}};}
  const requests=new Map(),quota=[],settings=[],conflicts=new Set();let verifiedFiles=0,duplicateRecords=0,unidentified=0;
  for(const item of evidence.rollouts||[]){
    try{
      const file=fs.realpathSync(item.path),allowedRoot=fs.realpathSync(sessionsRoot);
      if(!file.startsWith(allowedRoot+path.sep)||!file.endsWith('.jsonl')||item.session_meta_id!==sid)throw Error('foreground source scope mismatch');
      const key=path.resolve(root)+'|foreground|'+file;let cache=caches.get(key);
      if(!cache)cache={file,offset:0,checkpoints:[],settings:[],quota_snapshots:[]};
      keepBounded(caches,key,cache,MAX_SOURCE_CACHES);scan(file,sid,cache);verifiedFiles++;
      settings.push(...cache.settings);quota.push(...cache.quota_snapshots);
      for(const r of cache.requests.values()){
        if(!r.response_key){unidentified++;continue;}
        const prior=requests.get(r.response_key);
        if(prior){duplicateRecords++;if(JSON.stringify(prior.usage)!==JSON.stringify(r.usage)||JSON.stringify(prior.thread_token_usage)!==JSON.stringify(r.thread_token_usage)){conflicts.add(r.response_key);continue;}if(parseInstant(r.occurred_at)<parseInstant(prior.occurred_at))requests.set(r.response_key,r);}
        else requests.set(r.response_key,r);
      }
    }catch{errors.push({session_id:sid,error:'An authorized foreground source failed exact-header verification or was unavailable; its usage remains unknown.'});}
  }
  const ordered=[...requests.values()].sort((a,b)=>parseInstant(a.occurred_at)-parseInstant(b.occurred_at));
  settings.sort((a,b)=>parseInstant(a.occurred_at)-parseInstant(b.occurred_at));quota.sort((a,b)=>parseInstant(a.occurred_at)-parseInstant(b.occurred_at));
  const fields=['input_tokens','cached_tokens','cache_write_tokens','output_tokens','reasoning_tokens','total_tokens'];
  let previous={},preT0Omitted=0,matched=0,unmatched=0;const allocations=[],diagnostics=[];
  for(const r of ordered){
    const total=r.thread_token_usage,delta={};for(const k of fields)if(Number.isSafeInteger(total[k]))delta[k]=total[k]-(previous[k]||0);
    const exact=fields.every(k=>r.usage[k]===undefined||delta[k]===r.usage[k]);if(exact)matched++;else unmatched++;
    // Response IDs own requests. A cumulative anomaly is visible evidence, never
    // permission to sum a rollover's whole counter or invent a suffix epoch.
    previous=total;
    if(parseInstant(r.occurred_at)<start){preT0Omitted++;continue;}
    if(conflicts.has(r.response_key)){diagnostics.push({kind:'conflicting_foreground_response',response_key:r.response_key});continue;}
    if(!exact)diagnostics.push({kind:'foreground_counter_increment_mismatch',response_key:r.response_key,occurred_at:r.occurred_at});
    const timestamp=parseInstant(r.occurred_at),turn=settings.filter(s=>s.origin==='turn_context'&&s.turn_id===r.turn_id&&parseInstant(s.occurred_at)<=timestamp).at(-1),setting=turn||r.settings_at_request||{};
    const nativeProvider=setting.actual_provider_id||'unknown';
    // The same response's token_count quota observation follows its response by
    // milliseconds, so matching cumulative usage is stronger than timestamp-only.
    const matchingQuota=quota.find(q=>q.actual_provider_id===nativeProvider&&JSON.stringify(q.usage)===JSON.stringify(total));
    const plan=(matchingQuota||quota.filter(q=>q.actual_provider_id===nativeProvider&&parseInstant(q.occurred_at)<=timestamp).at(-1))?.plan_type;
    const subscription=nativeProvider==='openai'&&['pro','plus','team','business','enterprise','edu','free'].includes(plan),provider=nativeProvider==='krill'?'krill':subscription?'openai_codex_subscription':nativeProvider;
    const model=setting.model||'unknown';
    const row={...r.usage,model,actual_model:model,agent_model:model,provider,provider_mode:provider,actual_provider_id:nativeProvider,model_provider:nativeProvider,billing_account:'unknown',account_identity:'unknown',account_type:subscription?'chatgpt_'+plan:'unknown',account_scope:provider,service:'codex',service_tier:setting.service_tier||'unknown',role:'foreground_codex',phase:'foreground',session_id:sid,occurred_at:r.occurred_at,request_id:r.response_key,request_count_known:true,actual_calls_known:1,request_input_tokens:r.usage.input_tokens??null,accounting_basis:'verified_foreground_response_after_experiment_t0',attribution:'own_thread_response_id_deduplicated_across_exact_header_sources',provenance:{source:'authorized_foreground_token_usage_record',evidence:'control/maintenance/usage-pricing-20260918T060241Z/VERIFIED_FOREGROUND_USAGE_SOURCE.json',response_key:r.response_key,counter_delta_matches_request:exact,setting_id:setting.setting_id||null,account_identity:'not_observed'}};
    for(const [subset,parent] of [['cached_tokens','input_tokens'],['reasoning_tokens','output_tokens'],['cache_write_tokens','input_tokens']])if(row[subset]>row[parent])delete row[subset];
    allocations.push(row);
  }
  const latestQuota=quota.at(-1);
  return {foreground_allocations:allocations,foreground_quota_snapshots:quota.map(q=>({...q,origin:'authorized_foreground_token_count'})),foreground_coverage:{status:'partial',session_id:sid,experiment_t0:t0,verified_rollouts:verifiedFiles,expected_rollouts:(evidence.rollouts||[]).length,response_records_unique:ordered.length,post_t0_request_count:allocations.length,pre_t0_requests_omitted:preT0Omitted,duplicate_response_records:duplicateRecords,requests_without_response_id:unidentified,conflicting_response_records:conflicts.size,counter_reconciliation:{all_observed_increments_match:unmatched===0&&ordered.length>0,matched_increments:matched,unmatched_increments:unmatched,policy:'Own response increments are deduplicated across exact-header files; suffixes are not counter epochs.'},first_request_at:allocations[0]?.occurred_at||null,last_request_at:allocations.at(-1)?.occurred_at||null,latest_quota_observation:latestQuota?{occurred_at:latestQuota.occurred_at,plan_type:latestQuota.plan_type,actual_provider_id:latestQuota.actual_provider_id,primary:latestQuota.primary,secondary:latestQuota.secondary}:null,diagnostics,global_account_activity:'unknown',limitations:['Only authorized foreground own-thread responses after T0; unrelated foreground sessions and unreported in-flight responses remain unknown.','Foreground response timestamps, not delayed token_count timestamps, determine the T0 boundary.']}};
}
export function buildUsageFacts(root,{sessionsRoot=path.join(os.homedir(),'.codex/sessions')}={}){
  const index=read(path.join(root,'reports/codex/index.json')),errors=[];
  const registry=(index?.sessions||[]).filter(r=>typeof r.review_id==='string').map(r=>({review_id:r.review_id,session_id:sidPattern.test(r.session_id||'')?r.session_id:null,model:r.model,stage:r.stage,execution_mode:r.execution_mode,status:r.status,started_at:r.started_at,ended_at:r.ended_at,usage:r.usage?usage(r.usage):null,usage_basis:r.usage_basis,counter_epoch:r.counter_epoch,profile:safeString(r.profile),model_provider:safeString(r.model_provider),provider_verification:safeString(r.provider_verification)}));
  const files=new Map(),metadata=new Map(),registeredRoots=new Set(registry.map(r=>r.session_id).filter(Boolean));
  for(const file of registeredRoots.size?sessionFiles(sessionsRoot):[]){try{const item=firstLineMetadata(file);if(item&&!files.has(item.session_id)){files.set(item.session_id,file);metadata.set(item.session_id,item);}}catch{/* Unrelated or unavailable header is not evidence. */}}
  const related=new Map(),allowed=new Set(registeredRoots);
  // A source.thread_spawn edge proves delegation. forked_from_id alone is not
  // enough: a user-created fork must not be silently charged to this experiment.
  let changed=true;while(changed){changed=false;for(const [sid,m] of metadata){if(allowed.has(sid)||!m.parent_thread_id||!allowed.has(m.parent_thread_id))continue;allowed.add(sid);const ancestor=related.get(m.parent_thread_id);related.set(sid,{...m,root_session_id:ancestor?.root_session_id||m.parent_thread_id,relationship_depth:(ancestor?.relationship_depth||0)+1,provenance:'first_line_session_meta.source.subagent.thread_spawn.parent_thread_id'});changed=true;}}
  const descendant_sessions=[...related.values()].sort((a,b)=>a.session_id.localeCompare(b.session_id));
  for(const d of descendant_sessions)registry.push({review_id:'related-descendant:'+d.session_id,session_id:d.session_id,model:'unknown',stage:'related_descendant',execution_mode:'registered-descendant',status:'observed',started_at:d.started_at,model_provider:d.model_provider,provider_verification:'session_meta',usage:null,usage_basis:'session_cumulative_checkpoint',parent_thread_id:d.parent_thread_id,root_session_id:d.root_session_id,virtual_registry:true});
  const checkpoints=[],settings=[],quota_snapshots=[];
  for(const sid of new Set(registry.map(r=>r.session_id).filter(Boolean))){
    const key=path.resolve(root)+'|'+sessionsRoot+'|'+sid;let cache=caches.get(key);if(!cache){cache={file:files.get(sid),offset:0,checkpoints:[],settings:[],quota_snapshots:[]};}cache.file=files.get(sid)||cache.file;keepBounded(caches,key,cache,MAX_SOURCE_CACHES);
    if(cache.file){try{scan(cache.file,sid,cache);}catch{errors.push({session_id:sid,error:'Registered numerical checkpoint source unavailable; using published review checkpoints.'});}}else errors.push({session_id:sid,error:'Registered rollout unavailable; using published review checkpoints.'});
    checkpoints.push(...cache.checkpoints);settings.push(...cache.settings);quota_snapshots.push(...cache.quota_snapshots);
    if(cache.invalidTimestamp)errors.push({session_id:sid,error:'Naive or invalid metadata timestamps were excluded.'});
  }
  // A running review's aggregate is observed now, not at session start. Bind
  // it to its exact native cumulative checkpoint before using it as a fallback.
  for(const r of registry){
    if(!r.usage||r.ended_at)continue;
    const match=checkpoints.filter(c=>c.session_id===r.session_id&&c.usage.total_tokens===r.usage.total_tokens&&Object.entries(r.usage).every(([k,v])=>c.usage[k]===v)).sort((a,b)=>parseInstant(a.occurred_at)-parseInstant(b.occurred_at)).at(-1);
    if(match)r.usage_observed_at=match.occurred_at;
  }
  const foreground=foregroundFacts(root,sessionsRoot,errors);
  const stable={accounting_version:USAGE_VERSION,experiment_t0:read(path.join(root,'run.json'))?.t0||null,subscription_observation_config:subscriptionObservationConfig,registry,checkpoints,settings,quota_snapshots,descendant_sessions,...foreground,errors};return{...stable,facts_id:'usage-'+hash(stable).slice(0,20)};
}
