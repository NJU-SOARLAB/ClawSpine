/** Missingness is metadata, never a numeric zero or an inferred paid account. */
const numeric=v=>Number.isSafeInteger(v)&&v>=0;
export function fieldReason(row,field){
  if(field==='embedding_tokens')return row.role!=='embedding'?'not_applicable':numeric(row.total_tokens)?'observed':'unreported';
  if(numeric(row[field]))return 'observed';
  if(field==='uncached_input_tokens')return numeric(row.input_tokens)&&numeric(row.cached_tokens)?'derived_from_observed':numeric(row.input_tokens)?'cache_not_exposed':'unreported';
  if(row.role==='embedding'&&['reasoning_tokens','cached_tokens','cache_write_tokens'].includes(field))return 'not_applicable';
  if(['cached_tokens','cache_write_tokens'].includes(field)&&numeric(row.input_tokens))return 'cache_not_exposed';
  return 'unreported';
}
export function usageSemantics(rows){
  const fields=['input_tokens','output_tokens','total_tokens','cached_tokens','reasoning_tokens','cache_write_tokens','uncached_input_tokens','embedding_tokens'];
  return Object.fromEntries(fields.map(field=>{
    const reasons={};for(const row of rows){const reason=fieldReason(row,field);reasons[reason]=(reasons[reason]||0)+1;}
    const applicable=rows.length-(reasons.not_applicable||0),observed=(reasons.observed||0)+(reasons.derived_from_observed||0);
    const reason=Object.keys(reasons).length===1?Object.keys(reasons)[0]:observed===applicable&&applicable>0?'observed_applicable_subset':'partial';
    return [field,{reason,reasons,applicable_units:applicable,observed_units:observed,coverage:applicable?observed/applicable:null,...(field==='output_tokens'&&rows.some(r=>r.role==='embedding')?{category:'provider_reported_embedding_output',interpretation:'Preserved API usage.output_tokens; generation semantics and billing meaning are not established.'}:{})}];
  }));
}
export function attributionAudit(rows){
  const unresolved=rows.filter(r=>r.provider==='unknown'||r.model==='unknown').map(r=>({request_id:r.request_id||null,checkpoint_id:r.checkpoint_id||null,source_id:r.source_id||null,session_id:r.session_id||null,model:r.model,provider:r.provider,known_total_tokens:r.total_tokens??null,reason:r.attribution==='unallocated_switch_interval'?'ambiguous_settings_transition':r.attribution==='historical_subset_coverage_unknown'?'historical_subset_coverage_unknown':'source_provider_metadata_unreported',source:r.attribution_evidence||r.provenance||null}));
  const accounts={};for(const r of rows){const reason=r.provider==='openai'?'billing_scope_unresolved':r.account_identity&&r.account_identity!=='unknown'?'observed':'paid_account_identity_unreported';accounts[reason]=(accounts[reason]||0)+1;}
  return {version:'usage-attribution-v1',accounting_units:rows.length,provider_known_units:rows.filter(r=>r.provider!=='unknown').length,model_known_units:rows.filter(r=>r.model!=='unknown').length,unresolved_units:unresolved.length,unresolved,account_identity_reasons:accounts,field_semantics:usageSemantics(rows),policy:'Credential/config aliases are not proof of paid account identity or shared subscription pool. Unreported counters remain null; observed embedding output remains unchanged.'};
}
