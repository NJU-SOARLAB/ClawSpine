/** Read-only configuration discovery. It never opens SQLite or calls a model.
 * Cache refresh reads the declared profile/credential source only; no default login. */
import fs from 'node:fs';
import path from 'node:path';
const cache=new Map();
export function controllerDetectionConfig(root,snapshot={}){
 let config={};try{config=JSON.parse(fs.readFileSync(path.join(root,'evolution.json'),'utf8'));}catch{}
 let current=snapshot;
 if(!snapshot.native_controller)try{current=JSON.parse(fs.readFileSync(path.join(root,'reports/evolution.json'),'utf8'));}catch{}
 const matching=current.integrity_matching||config.integrity_monitor||{};
 const owner=current.native_controller||current.conversation?.controller||{};
 const execution=owner.execution||owner.execution_model||config.agent_native?.execution||config.native_controller?.execution||config.controller?.execution||config.conversation?.execution||{};
 return {profile:execution.profile||config.agent_native?.profile||config.native_controller?.profile||config.conversation?.profile||null,
  model:execution.model||config.agent_native?.model,model_provider:execution.provider||execution.model_provider||config.agent_native?.provider,
  reasoning_effort:execution.reasoning_effort||config.agent_native?.reasoning_effort,allow_model_override:true,modeltrace_policy:{accepted_models:matching.accepted_models,min_probability:matching.min_match_probability}};
}
export async function discoverIntegrityCapabilities(root,snapshot={},dependencies={}){
 const binding=controllerDetectionConfig(root,snapshot);
 if(!binding.profile)return {status:'NOT_CONFIGURED',reason:'CONTROLLER_PROFILE_NOT_PUBLISHED',checked_at:new Date().toISOString(),model_calls:0};
 try{
  const cfg=dependencies.config||JSON.parse(fs.readFileSync(new URL('../integrity.config.json',import.meta.url),'utf8'));
  const discover=dependencies.discover||(await import('./codex-integrity-route.mjs')).discoverExplicitCodexRoute;
  const value=discover(binding,cfg.codex_profile_discovery),route=value.route;
  const bank=JSON.parse(fs.readFileSync(new URL('../vendor/modeltrace/unified_bank.json',import.meta.url),'utf8'));
  const bankModels=Array.isArray(bank.models)?bank.models.map(x=>typeof x==='string'?x:x.id||x.model||x.name).filter(Boolean):Object.keys(bank.models||{});
  let aigAvailability='NOT_PROBED';
  if(cfg.aig.enabled===true){try{const {privateCheckerUrl}=await import('./aig-adapter.mjs');const response=await (dependencies.fetcher||fetch)(privateCheckerUrl(cfg.aig.base_url)+'/openapi.json',{method:'GET',signal:AbortSignal.timeout(2000),redirect:'error'});const schema=response.ok?await response.json():{};aigAvailability=schema.paths?.['/api/v1/relay/check/stream']?'AVAILABLE':'API_CONTRACT_UNAVAILABLE';}catch{aigAvailability='UNAVAILABLE';}}
  return {status:'CONFIGURED',checked_at:new Date().toISOString(),profile:binding.profile,provider:route.provider,model:route.model,
   protocol:route.protocol,endpoint:route.base_url,reasoning_effort:route.reasoning_effort||null,route_config_hash:route.route_config_hash,
   route_fingerprint:value.provenance.route_fingerprint,credential_available:true,model_calls:0,
   modeltrace:{available:fs.existsSync(new URL('../vendor/modeltrace/bridge.py',import.meta.url)),reference_models:bankModels,exact_reference_covered:bankModels.includes(route.model),note:'Closed-set attribution; missing reference is inconclusive, not proof of substitution.'},
   aig:{configured:cfg.aig.enabled===true,availability:aigAvailability,endpoint:cfg.aig.base_url,capabilities:['quick','full']},
   capability_canary:{available:true,version:'controller-capability-v1',cases:3,status:'NOT_RUN'}};
 }catch(error){return {status:'UNAVAILABLE',profile:binding.profile,reason:/^[A-Z_]+$/.test(error.message)?error.message:'CONFIGURATION_DISCOVERY_FAILED',checked_at:new Date().toISOString(),model_calls:0};}
}
export function cachedIntegrityCapabilities(root,snapshot={}){
 const binding=controllerDetectionConfig(root,snapshot),key=root+JSON.stringify(binding),old=cache.get(key);
 if(!old||Date.now()-old.at>60000){
  const entry={at:Date.now(),value:old?.value||{status:binding.profile?'DISCOVERING':'NOT_CONFIGURED',reason:binding.profile?null:'CONTROLLER_PROFILE_NOT_PUBLISHED',model_calls:0}};
  cache.set(key,entry);discoverIntegrityCapabilities(root,snapshot).then(value=>{entry.value=value;});
 }
 return cache.get(key).value;
}
