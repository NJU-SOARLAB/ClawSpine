/** Local admission policy; upstream AIG evidence remains immutable. */
export function evaluateAIGPolicy(aig,policy={}){
  if(!aig)return {serving_integrity_status:'UNKNOWN',warnings:[],effective_probes:{}};
  const limited=policy.token_delta_warning_only===true?interpretAIGCoverage({last_aig:aig}):null;
  if(limited)return {...limited,policy_version:limited.version,upstream_serving_integrity_status:aig.serving_integrity_status||'UNKNOWN'};
  const findings=aig.detail?.findings||[],failed=findings.filter(f=>String(f.severity).toLowerCase()==='failed');
  const allow=policy.token_delta_warning_only===true;
  const tokenEstimate=f=>f.probe==='token_delta'&&['Prompt token delta risk check','隐藏提示词注入检查','提示词 Token 增量风险检查'].includes(f.title);
  const tokenTransportPass=findings.some(f=>f.probe==='token_delta'&&String(f.severity).toLowerCase()==='passed');
  const othersPassed=['models','liveness','identity','glitch_fingerprint','echo_rewrite','stream_integrity','context_canary'].every(k=>aig.probes?.[k]==='VERIFIED');
  const warningOnly=allow&&aig.complete===true&&!aig.error&&failed.length>0&&failed.every(tokenEstimate)&&tokenTransportPass&&othersPassed;
  return {policy_version:policy.version||'strict-v1',serving_integrity_status:warningOnly?'VERIFIED':aig.serving_integrity_status||'UNKNOWN',effective_probes:{...aig.probes,...(warningOnly?{token_delta:'WARNING'}:{})},warnings:warningOnly?[{code:'TOKEN_ACCOUNTING_ESTIMATE_DELTA',message:'输入 token 高于上游粗估值；仅计量提示，不表示模型身份或能力下降。',blocking:false}]:[],upstream_serving_integrity_status:aig.serving_integrity_status||'UNKNOWN'};
}

/** Read-time interpretation only: never rewrites an epoch or probe receipt. */
export function interpretAIGCoverage(epoch){
  const aig=epoch?.last_aig;
  if(aig?.algorithm!=='quick'||aig.complete!==true||aig.error)return null;
  const findings=aig.detail?.findings||[],failed=findings.filter(f=>String(f.severity).toLowerCase()==='failed');
  const titles=['Prompt token delta risk check','隐藏提示词注入检查','提示词 Token 增量风险检查'];
  const required=['models','liveness','identity','glitch_fingerprint','echo_rewrite','stream_integrity'];
  if(!failed.length||!failed.every(f=>f.probe==='token_delta'&&titles.includes(f.title))||
    !findings.some(f=>f.probe==='token_delta'&&String(f.severity).toLowerCase()==='passed')||
    !required.every(k=>aig.probes?.[k]==='VERIFIED')||aig.probes?.context_canary!=='UNKNOWN'||
    findings.some(f=>f.probe==='context_canary'))return null;
  // Preserve a real ModelTrace mismatch or provenance anomaly independently.
  const state=epoch.identity_status==='FAILED'?'QUARANTINED':epoch.identity_status==='SUSPECT'||epoch.provenance_status==='ANOMALOUS'?'SUSPECT':'PROBATIONARY';
  return {version:'quick-coverage-token-advisory-v1',basis:'complete_quick_receipt_isolated_token_estimate',
    identity_status:epoch.identity_status,serving_integrity_status:'UNKNOWN',integrity_state:state,
    effective_probes:{...aig.probes,token_delta:'WARNING',context_canary:'NOT_TESTED'},
    coverage:{algorithm:'quick',tested_probes:[...required,'token_delta'],not_tested:['context_canary'],tested_checks_passed:true,full_serving_verified:false},
    warnings:[{code:'TOKEN_ACCOUNTING_ESTIMATE_DELTA',message:'Quick 已测服务项通过；Token 粗估差异仅作提示。context_canary 未执行，完整服务验证仍未知。',blocking:false}],
    original:{integrity_state:epoch.integrity_state,serving_integrity_status:epoch.serving_integrity_status,upstream_serving_integrity_status:aig.serving_integrity_status},
    evidence_unchanged:true};
}
