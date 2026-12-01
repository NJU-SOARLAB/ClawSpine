/** Bounded metadata only; never mutate the supervisor's run/session producers. */
import fs from 'node:fs';
import path from 'node:path';
import {isIP} from 'node:net';
const text=(value,max=180)=>typeof value==='string'?value.slice(0,max):null;
function readMetadata(root,relative){
  const file=path.resolve(root,relative);
  try{const stat=fs.lstatSync(file);if(!stat.isFile()||stat.isSymbolicLink()||stat.size>128*1024||fs.realpathSync(file)!==file)return null;return JSON.parse(fs.readFileSync(file,'utf8'));}catch{return null;}
}
export function primaryReviewMetadata(state){
  if(!state||!/^[a-zA-Z0-9_-]{1,120}$/.test(state.review_id||''))return null;
  return Object.fromEntries(['review_id','session_id','model','reasoning_effort','profile','model_provider','provider_config_source','provider_verification','stage','status','started_at','ended_at','next_checkpoint_at','next_review_at','execution_mode'].map(key=>[key,text(state[key]) ]));
}
export function derivePresentationRun(run,state,config,{loadedServerConfig=false}={}){
  const primary=primaryReviewMetadata(state),old=run.monitoring||{};
  const running=primary&&['starting','running'].includes(primary.status);
  const monitoring={...old,status:primary?(running?'outer-codex-working':'outer-codex-idle'):'authoritative-review-unavailable',review_id:primary?.review_id??null,session_id:primary?.session_id??null,model:primary?.model??null,reasoning_effort:primary?.reasoning_effort??null,profile:primary?.profile??null,model_provider:primary?.model_provider??null,provider_config_source:primary?.provider_config_source??null,provider_verification:primary?.provider_verification??null,next_review_at:running?primary.next_checkpoint_at:primary?.next_review_at??null,review_status:primary?.status??null,execution_mode:primary?.execution_mode??null,primary_review:primary,source:'control/active-review.json',source_status:primary?'available':'unavailable',stage_matches_run:primary?primary.stage===run.stage_id:null,stale_run_monitoring_fields:['review_id','session_id','model','reasoning_effort','profile','model_provider','provider_config_source','provider_verification'].filter(key=>primary&&old[key]!==undefined&&old[key]!==primary[key])};
  const listeners=(Array.isArray(config?.listeners)?config.listeners:[]).filter(listener=>{const [a,b]=String(listener?.bind_ip||'').split('.').map(Number);return isIP(listener?.bind_ip||'')===4&&(listener.bind_ip==='0.0.0.0'||a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127)&&Number.isInteger(listener.port)&&listener.port>0&&listener.port<=65535;}).map(({bind_ip,port})=>({bind_ip,port}));
  return{...run,monitoring,dashboard:{source:'dashboard/config.json',configuration_scope:loadedServerConfig?'loaded_server_config':'configured_listeners',source_status:listeners.length?'available':'unavailable',listeners,bind_ips:listeners.map(x=>x.bind_ip),urls:listeners.map(x=>`http://${x.bind_ip}:${x.port}`),authentication:'none',source_restrictions:false,read_only:true,reachability:'Configured IPv4 listeners; wildcard binds all interfaces. Remote reachability requires independent verification.'}};
}
export function readPresentationRun(root,run,options={}){
  const config=options.dashboardConfig??readMetadata(root,'dashboard/config.json');
  return derivePresentationRun(run,readMetadata(root,'control/active-review.json'),config,{loadedServerConfig:options.dashboardConfig!==undefined});
}
