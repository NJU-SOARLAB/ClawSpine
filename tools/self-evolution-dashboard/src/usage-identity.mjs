import fs from 'node:fs';
const bindings=JSON.parse(fs.readFileSync(new URL('../pricing/provider-bindings-2026-09-18.json',import.meta.url),'utf8'));
/** Raw agent labels and billing hints are evidence, not provider identity. */
export function usageIdentity(e,extra={}){
  const p=e.payload||{},role=p.role||'unknown',agent_model=extra.instance_model||e.model||'unknown';
  let model=extra.response_model||p.actual_model||p.provider_model||extra.configured_model||e.model||'unknown';
  let provider='unknown',service='unknown',account_scope='unknown',mode='unknown',basis='unattributed';
  // billing_account historically contains product labels (e.g. TokenPlan), not
  // a credential/pool identity. Only explicit pool fields or a separately
  // attested billing-account identity can distinguish another account pool.
  const billingIdentityProven=p.billing_account_identity_verified===true&&typeof p.billing_account_provenance==='string'&&p.billing_account_provenance.trim().length>0;
  const declaredPool=p.account_pool_alias||p.account_pool_id||(billingIdentityProven?p.billing_account:null);
  const productLabel=typeof declaredPool==='string'?declaredPool.toLowerCase().replace(/[^a-z0-9]/g,''):'';
  const account_pool_id=typeof declaredPool==='string'&&/^[a-zA-Z0-9_.:-]{1,100}$/.test(declaredPool)&&!declaredPool.startsWith('sk-')&&!['unknown','tokenplan','bailiantokenplan','bailianembeddingworkspace','bailian','codex','openai','openaicodexsubscription','chatgpt','pro'].includes(productLabel)?declaredPool:null;
  const account_pool_provenance=account_pool_id?(p.account_pool_alias?'explicit_request_account_pool_alias':p.account_pool_id?'explicit_request_account_pool_id':'explicitly_verified_billing_account_identity'):null;
  const memory=e.source_id?.startsWith('memory-provider-')&&p.provider_model;
  const native=bindings.native_source_ids.includes(e.source_id)&&bindings.models.includes(model)&&role.startsWith('native_');
  if(memory){
    const embedding=p.provider_model===bindings.embedding_model;
    provider=embedding?'bailian_embedding_workspace':'bailian_token_plan';service=embedding?'multimodal_embedding':'openai_compatible_generation';account_scope=provider;
    basis='provider-bindings-2026-09-18-v1 + event.provider_model + source-ledger allowlisted metadata';
    mode=embedding?'embedding':Number(p.reasoning_tokens)>0?'thinking':extra.enable_thinking===true?'thinking':extra.enable_thinking===false?'nonthinking':role.includes('nonthinking')||role.startsWith('memory.')?'nonthinking':'unknown';
  }else if(native){provider='bailian_token_plan';service='native_dsh_generation';account_scope=provider;mode='nonthinking';basis='provider-bindings-2026-09-18-v1 retained native model profile and registered source contract';}
  if(role==='embedding'&&!(p.provider_model||extra.configured_model||extra.response_model)){model='unknown';basis='embedding actual model unavailable; parent model is agent_model only';}
  if(extra.actual_provider){provider=extra.actual_provider;service='native_dsh_generation';account_scope=provider;mode=extra.enable_thinking===true?'thinking':extra.enable_thinking===false?'nonthinking':'unknown';basis=extra.attribution_evidence?.basis||'verified_request_metadata';}
  if(p.actual_provider&&p.actual_provider!==provider){provider=p.actual_provider;service=p.service||'unknown';account_scope=p.account_scope||'unknown';mode=p.mode||'unknown';basis='explicit request actual_provider; prior inferred service/account binding invalidated';}
  return {source_id:e.source_id,attribution_evidence:extra.attribution_evidence||null,credential_alias:provider===extra.actual_provider?extra.credential_alias||null:null,credential_alias_kind:provider===extra.actual_provider?extra.credential_alias_kind||null:null,account_pool_id,account_pool_provenance,model,actual_model:model,agent_model,provider,actual_provider_id:provider.startsWith('bailian_')?'bailian':provider,service,account_scope,billing_account:'unknown',account_identity:'unknown',billing_label_raw:p.billing_account||'unknown',mode,region:provider.startsWith('bailian_')?'cn-beijing':'unknown',attribution_basis:basis,request_count_known:role!=='outer_codex',actual_calls_known:role==='outer_codex'?null:1,request_input_tokens:role==='outer_codex'?null:p.input_tokens,request_id:p.request_id||e.event_id,occurred_at:e.occurred_at,request_status:extra.status||extra.request_status||p.request_status||null,timestamp_kind:p.timestamp_kind||'provider_observation',cache_write_tokens:p.cache_write_tokens??p.cache_write_input_tokens,...(Number.isInteger(extra.image_items)?{image_items:extra.image_items,text_items:extra.text_items}:{}),pricing_context_basis:role==='outer_codex'?'aggregate_unknown':'individual_request'};
}
