/** Discover ONLY the experiment supervisor's explicit profile. Never use default login. */
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {routeCredential} from './integrity-credentials.mjs';
import {provenance} from './integrity.mjs';
const sha=v=>createHash('sha256').update(v).digest('hex');
export function discoverCodexRoute(root,config){
  const supervisor=JSON.parse(fs.readFileSync(path.join(root,'control/supervisor.json'),'utf8'));
  return discoverExplicitCodexRoute(supervisor,config);
}
/** Explicit named profile, also usable by a controller-owned manual check. */
export function discoverExplicitCodexRoute(supervisor,config){
  if(!/^[a-zA-Z0-9_-]{1,64}$/.test(supervisor.profile||''))throw new Error('SUPERVISOR_PROFILE_REQUIRED');
  const file=path.join(config.codex_home,supervisor.profile+'.config.toml');
  const python=`import json,sys,tomllib\nc=tomllib.load(open(sys.argv[1],'rb'));p=c.get('model_providers',{}).get(c.get('model_provider'),{});a=p.get('auth',{});print(json.dumps({'model':c.get('model'),'provider':c.get('model_provider'),'base_url':p.get('base_url'),'protocol':p.get('wire_api'),'auth_command':a.get('command'),'auth_args':a.get('args',[]),'env_key':p.get('env_key'),'requires_openai_auth':p.get('requires_openai_auth',False)}))`;
  const p=spawnSync(config.python_executable||'python3',['-c',python,file],{encoding:'utf8',timeout:5000,maxBuffer:65536});
  if(p.status!==0)throw new Error('PROFILE_READ_FAILED');
  const r=JSON.parse(p.stdout);
  if(supervisor.model&&r.model!==supervisor.model&&!supervisor.allow_model_override||supervisor.model_provider&&r.provider!==supervisor.model_provider||r.protocol!=='responses'||r.requires_openai_auth)throw new Error('PROFILE_ROUTE_MISMATCH');
  const url=new URL(r.base_url);if(url.protocol!=='https:'||url.username||url.password||url.search||url.hash)throw new Error('INVALID_PROVIDER_URL');
  const actualModel=supervisor.allow_model_override&&supervisor.model?supervisor.model:r.model;
  const route={id:'supervisor-'+supervisor.profile,base_url:r.base_url,model:actualModel,protocol:r.protocol,provider:r.provider,reasoning_effort:supervisor.reasoning_effort,verification_mode:'strict',profile_config_path:file,route_config_hash:sha(Buffer.concat([fs.readFileSync(file),Buffer.from(JSON.stringify({model:actualModel,effort:supervisor.reasoning_effort||null}))])),source_binding:'explicit_supervisor_profile'};
  if(r.auth_command==='/usr/bin/cat'&&r.auth_args.length===1&&path.isAbsolute(r.auth_args[0]))route.api_key_file=r.auth_args[0];
  else if(r.env_key&&!r.auth_command)route.api_key_env=r.env_key;
  else throw new Error('UNSUPPORTED_PROFILE_CREDENTIAL_SOURCE');
  // Resolve now to ensure this is a usable route. The secret is not part of the return value.
  const pmeta=provenance({base_url:route.base_url,api_key:routeCredential(route),requested_model:route.model,protocol:route.protocol,provider:route.provider,route_config_hash:route.route_config_hash});
  return {route,provenance:pmeta};
}
export function syncCodexRoute(guard,root){
  if(!guard.config.codex_profile_discovery?.enabled)return;
  try{
    const {route,provenance:p}=discoverCodexRoute(root,guard.config.codex_profile_discovery);
    if(!guard.inScope(route.model))return;
    guard.config.routes=guard.config.routes.filter(r=>r.source_binding!=='explicit_supervisor_profile');guard.config.routes.push(route);
    const epoch=guard.registerRoute(p,'configured:'+route.id);
    guard.routeDiscovery={status:'BOUND',profile:route.id,provider:route.provider,model:route.model,protocol:route.protocol,epoch_id:epoch.epoch_id,bound_since:epoch.start_time,evidence:'supervisor.json + explicit profile + current credential digest',historical_usage_rebound:false};
  }catch{
    guard.config.routes=guard.config.routes.filter(r=>r.source_binding!=='explicit_supervisor_profile');
    guard.routeDiscovery={status:'UNAVAILABLE',reason:'EXPLICIT_PROFILE_OR_CREDENTIAL_UNAVAILABLE'};
  }
}

/** Bind only new, own-thread provider response receipts. No retrospective backfill. */
export function ingestCodexResponseProvenance(guard,root,facts){
  const binding=guard.routeDiscovery;if(binding?.status!=='BOUND')return;
  const route=guard.config.routes.find(r=>r.id===binding.profile);if(!route)return;
  const p=provenance({base_url:route.base_url,api_key:routeCredential(route),requested_model:route.model,protocol:route.protocol,provider:route.provider,route_config_hash:route.route_config_hash});
  const epoch=guard.epoch(binding.epoch_id);if(!epoch||p.route_fingerprint!==epoch.route_fingerprint)return;
  for(const checkpoint of facts.checkpoints||[]){
    const r=checkpoint.request,s=r?.settings_at_request;
    if(!r?.response_key||!s||s.actual_provider_id!==route.provider||s.model!==route.model||!Number.isFinite(Date.parse(r.occurred_at))||Date.parse(r.occurred_at)<Date.parse(binding.bound_since))continue;
    guard.observe('codex-response:'+checkpoint.session_id+':'+r.response_key,{...p,...r.usage,timestamp:r.occurred_at,experiment_id:path.basename(root),run_id:checkpoint.session_id,agent_id:'outer_codex',reasoning_effort:route.reasoning_effort,provider_reported_total_tokens:r.usage.total_tokens,cached_input_tokens:r.usage.cached_tokens,provider:route.provider,response_observed:true,provenance_basis:'registered_own_response_and_observed_profile',response_id:null},'configured:'+route.id);
  }
}
