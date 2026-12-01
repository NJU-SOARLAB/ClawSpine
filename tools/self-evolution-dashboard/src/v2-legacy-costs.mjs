/** Current-run facts in the original dashboard's cost/usage contracts.
 * Pure projections only: no collectors, quota probes, database or history writes.
 */
import fs from 'node:fs';
import {modelBilling,applyModelBilling} from './model-billing.mjs';
import {projectUsage} from './usage.mjs';
import {buildExpenses} from './expenses.mjs';
import {buildExpenseTrends,compactExpenseAnchor} from './expense-trends.mjs';
const resourceCatalog=JSON.parse(fs.readFileSync(new URL('../pricing/resources-2026-09-28.json',import.meta.url),'utf8'));
const good=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const sum=values=>values.some(good)?values.filter(good).reduce((a,b)=>a+b,0):null;
const canonicalProvider=(provider,model)=>provider==='bailian-token-plan'?'bailian_token_plan':['bailian-native','bailian-workspace'].includes(provider)&&model?.startsWith('tongyi-embedding-')?'bailian_embedding_workspace':provider;
const validTime=v=>typeof v==='string'&&/(Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v));
const value=v=>v===undefined||v===null?null:v;

// `dashboard.workers` is the detail-reader fallback.  New controller/resource
// receipts can be attached at the projection root without asking this display
// adapter to interpret the four-field `resources` summary as a worker ledger.
// Merge rather than concatenate: details and resource receipts often describe
// the same allocation, and double counting it would make a GPU charge false.
const workerKey=w=>{
  const job=value(w?.job_id),scheduler=value(w?.scheduler_task_id),task=value(w?.task_id),id=value(w?.id);
  // Scheduler task IDs may be absent from detail rows and later appear in the
  // resource receipt. A controller job ID is the stable allocation identity.
  if(job!==null)return `job:${job}`;
  if(scheduler!==null)return `scheduler:${scheduler}`;
  return `task:${task??id??'unknown'}`;
};
function mergedWorkers(snapshot={}){
  const sources=[
    snapshot.dashboard?.workers,
    snapshot.workers,
    snapshot.resources?.workers,
    snapshot.resource_workers,
  ];
  const merged=new Map();
  for(const source of sources)for(const row of Array.isArray(source)?source:[]){
    if(!row||typeof row!=='object')continue;
    const key=workerKey(row),prior=merged.get(key)||{};
    // A higher-priority receipt may deliberately report false or 0, but a
    // missing field must never erase a usable detail-reader fact.
    const next={...prior};for(const [k,v] of Object.entries(row))if(v!==undefined&&v!==null)next[k]=v;
    merged.set(key,next);
  }
  return [...merged.values()];
}

function receiptWorkers(snapshot={}){
  return mergedWorkers(snapshot).filter(w=>
    w.job_id!=null||w.scheduler_task_id!=null||w.hardware||w.gpu_model||good(w.gpu_hours)||good(w.gpu_hours_lifecycle_upper)
  ).map(w=>{
    const schedulerStatus=w.scheduler_status??w.status??w.state??'UNKNOWN';
    const terminal=typeof w.terminal==='boolean'?w.terminal:!!w.ended_at;
    return {
      ...w,
      job_id:w.job_id??w.id,
      scheduler_task_id:w.scheduler_task_id??w.task_id??w.id,
      gpu_model:w.gpu_model??w.hardware??'unknown',
      hardware_basis:w.hardware_basis??'unobserved',
      status:schedulerStatus,
      terminal,
      gpus:good(w.gpus)?w.gpus:good(w.gpu_count)?w.gpu_count:null,
      gpu_hours:good(w.gpu_hours)?w.gpu_hours:null,
      gpu_hours_basis:w.gpu_hours_basis??(good(w.gpu_hours)?'measured_current_run_receipt':'running_duration_unknown'),
      gpu_hours_as_of:w.gpu_hours_as_of??w.last_seen??w.ended_at??snapshot.generated_at,
      last_seen:w.last_seen??w.gpu_hours_as_of??w.ended_at??snapshot.generated_at,
    };
  });
}

export function legacyCosts(snapshot,config={}) {
  const timeline=[...new Map((snapshot.dashboard?.usage_timeline||[]).map((r,i)=>[r.id??r.usage_id??`row:${i}`,r])).values()];
  const rows=timeline.filter(r=>r.provider!=='receipt_reconciliation').map((r,i)=>{
    const reportedProvider=typeof r.provider==='string'?r.provider:'unknown';
    const actualModel=r.actual_model??r.provider_model??r.model??'unknown';
    const provider=canonicalProvider(reportedProvider,actualModel)||'unknown',embedding=provider==='bailian_embedding_workspace';
    const integrity=r.role==='integrity_probe'||r.request_purpose==='integrity_probe';
    const callsKnown=r.request_count_known===true&&Number.isSafeInteger(r.actual_calls_known)&&r.actual_calls_known>=0;
    return {request_id:String(r.id??r.usage_id??`${r.attempt_id}:${i}`),occurred_at:r.at??r.occurred_at??r.ended_at??null,
      provider,actual_provider_id:r.actual_provider_id??(provider.startsWith('bailian_')?'bailian':provider),reported_provider:reportedProvider,
      model:actualModel,actual_model:actualModel,agent_model:r.agent_model??r.configured_model??r.model??actualModel,
      role:embedding?'embedding':r.role??'unknown',owner_role:r.role??null,task_kind:r.task_kind??null,service:r.service??(embedding?'multimodal_embedding':integrity?'integrity_probe':'native_dsh_generation'),
      account_scope:provider,account_identity:'unknown',billing_account:'unknown',
      input_tokens:r.input_tokens??r.prompt_tokens??null,output_tokens:r.output_tokens??r.completion_tokens??null,cached_tokens:r.cached_tokens??r.cached_input_tokens??null,
      total_tokens:r.total_tokens??(good(r.input_tokens??r.prompt_tokens)&&good(r.output_tokens??r.completion_tokens)?(r.input_tokens??r.prompt_tokens)+(r.output_tokens??r.completion_tokens):null),
      cache_write_tokens:r.cache_write_tokens??r.cache_write_input_tokens??null,reasoning_tokens:r.reasoning_tokens??r.reasoning_output_tokens??null,cost_cny:r.cost_cny??null,
      request_count_known:callsKnown,
      actual_calls_known:callsKnown?r.actual_calls_known:null,
      request_input_tokens:r.timestamp_kind==='request_response'?(r.input_tokens??r.prompt_tokens??null):null,
      timestamp_kind:r.timestamp_kind==='request_response'?'request_response':integrity?'integrity_probe_aggregate':'attempt_completion',
      accounting_basis:r.accounting_basis|| (r.timestamp_kind==='request_response'?'provider_request':integrity?'persisted_integrity_probe':'attempt_usage_receipt'),
      attribution_basis:r.usage_correction?'rollout_verified_session_counter_delta':'current_run_persisted_usage_receipt',usage_correction:r.usage_correction??null,session_id:r.session_id??null,attempt_id:r.attempt_id};
  });
  let accountingRows=[];
  const usage=projectUsage([],[],{foreground_allocations:rows,facts_id:snapshot.snapshot_id},{cutoff:snapshot.generated_at,onAccountingRows:rs=>{accountingRows=rs;}});
  usage.subscription_accounts={version:'self-evolution-subscriptions.v2',as_of:null,openai:null,bailian:null,source_catalog:[],selected_basis:'current_run_account_observations_unavailable',project_cost_status:'unknown_account_attribution'};
  usage.foreground_codex_usage='unknown';usage.foreground_coverage=null;
  usage.accounting_unit='Persisted current-run usage receipt; attempt completion is booking time, not individual request time';
  usage.coverage_scope='仅本轮持久化用量回执；时间图按尝试完成时点记入，不代表逐请求发生时间或实时吞吐。未报告字段保持未知。';
  usage.correction={...usage.correction,raw_ledger_known_total_tokens:usage.known_total_tokens,net_correction_tokens:0,raw_ledger_requests:rows.length,policy:'Current-run persisted receipt identities only; cache and reasoning are subsets, never added twice.'};
  const receiptCorrection=snapshot.dashboard?.usage_correction;
  if(receiptCorrection?.corrected_receipts){
    usage.correction={...usage.correction,raw_ledger_known_total_tokens:usage.known_total_tokens+receiptCorrection.removed_duplicate_tokens,net_correction_tokens:-receiptCorrection.removed_duplicate_tokens,
      source:receiptCorrection.version,corrected_receipts:receiptCorrection.corrected_receipts,corrected_sessions:receiptCorrection.corrected_sessions,receipt_audit:receiptCorrection,
      policy:'Only codex_json_turn receipts with exact bound rollout cumulative checkpoints are differenced. SQLite receipts remain unchanged.'};
    usage.coverage_scope+=' 已由原始会话 checkpoint 确认的 Codex 累计回执按边界差分，历史台账原值保留。';
  }
  // No historical account observations or historical empirical capacity fit are
  // evidence for this run. Keep official catalog constraints and API comparisons.
  for(const pricing of [usage.pricing,...['by_model_provider','by_provider','by_model','by_role','by_agent_model','by_billing_account'].flatMap(k=>usage[k].map(r=>r.pricing))]) {
    pricing.bailian_pro=null;pricing.chatgpt_pro=null;
    pricing.subscription_selected_basis='current_run_account_observations_unavailable';
  }
  const workers=receiptWorkers(snapshot);
  const cfg=structuredClone(config.resourceCatalog||resourceCatalog);
  // The user reconfirmed this hardware mapping for the current workers.
  // Preserve the reported name and explicit confirmation in separate fields.
  cfg.gpu.hardware_overrides=config.hardwareOverrides||cfg.gpu.hardware_overrides.map(r=>({...r,scope:'User confirmation retained for current L20Z workers'}));
  const run={...snapshot.run,t0:snapshot.run?.t0||workers.map(w=>w.started_at).filter(validTime).sort()[0]};
  const projected={...snapshot,run,workers,usage};
  const expenses=buildExpenses(projected,{config:cfg,asOf:snapshot.generated_at});
  expenses.version='self-evolution-resource-cost.v2';
  expenses.as_of=snapshot.generated_at;
  for(const c of expenses.components.filter(c=>['openai_subscription','bailian_generation'].includes(c.id))){
    c.basis='本轮缺少可归属账户窗口的配额观测';c.formula='需要账户池、当前窗口与真实配额观测；不从 Token 推定订阅扣减';
    c.coverage_note='历史实验账户读数不作为本轮配额；订阅实付和项目分摊未知';
    c.source_ids=[];
  }
  for(const row of expenses.gpu.rows){
    const worker=workers.find(w=>w.scheduler_task_id===row.scheduler_task_id);
    row.estimated_gpu_hours=good(worker?.gpu_hours_lifecycle_upper)?worker.gpu_hours_lifecycle_upper:null;
    row.runtime_upper_gpu_hours=sum([row.observed_gpu_hours,row.estimated_gpu_hours])===null?null:Math.max(row.observed_gpu_hours??0,row.estimated_gpu_hours??0);
    row.runtime_basis=(worker?.gpu_hours_basis||'运行时长未记录')+'；生命周期上界可含排队与收集时间，仅作非实耗范围信息';
  }
  for(const group of expenses.gpu.by_hardware)group.estimated_gpu_hours=sum(expenses.gpu.rows.filter(r=>r.reported_gpu_model===group.reported_gpu_model&&r.region===group.region).map(r=>r.estimated_gpu_hours));
  expenses.exclusions=[
    '订阅账户本轮配额、实际付款与项目归属未知；不沿用历史约70%或历史容量拟合。',
    'Krill 按回执中精确模型的官方标准 API 参考 × 190/840 估算已消耗套餐价值；不再加购入190元、不乘0.2或汇率。各模型单价与核验日期见价格目录；该换算沿用用户系数，不是 Krill 实际账单或已核验套餐费率。',
    'GPU 仅可靠实测卡时可以进入市场参考金额；任务生命周期上界可含排队与收集时间，仅作非实耗范围信息，不是实际卡时或账单。',
    '当前目录按固定日期提供替代价值；不是历史实际付款或完整实验支出。'];
  expenses.scope.coverage_note=usage.coverage_scope+' 未定价组件不按零处理。';
  const billingConfig=snapshot.billing_config||config.billing_config;
  if(billingConfig){
    usage.model_billing=modelBilling(accountingRows,billingConfig);
    applyModelBilling(expenses,usage.model_billing);
  }
  projected.expenses=expenses;

  // Reconstruct only current-catalog receipt reference values, explicitly not
  // historical account observations. Keep GPU as the final measured snapshot.
  const byTime=new Map();
  for(const r of accountingRows){if(!validTime(r.occurred_at))continue;if(!byTime.has(r.occurred_at))byTime.set(r.occurred_at,[]);byTime.get(r.occurred_at).push(r);}
  const history=[],running=billingConfig?Object.fromEntries(usage.model_billing.models.map(r=>['model:'+r.id,null])):{krill:null,embedding:null};
  const anchorAt=at=>{
    const components=expenses.components.map(c=>({...c,amount_cny:Object.hasOwn(running,c.id)?running[c.id]:null}));
    return compactExpenseAnchor({...projected,generated_at:at,expenses:{...expenses,components,selected_subtotal_cny:sum(components.map(c=>c.amount_cny))}},{accountingRows:[]});
  };
  const times=[...byTime.keys()].sort();
  if(times.length){const start=Math.min(Date.parse(run.t0)||Infinity,Date.parse(times[0])-1);history.push(anchorAt(new Date(start).toISOString()));}
  for(const at of times){
    if(billingConfig){
      for(const r of modelBilling(byTime.get(at),billingConfig).models)if(good(r.actual_cny))running['model:'+r.id]=(running['model:'+r.id]??0)+r.actual_cny;
    }else for(const r of byTime.get(at)){
      const id=r.provider==='krill'&&r.price_reference?.currency==='USD'?'krill':r.provider==='bailian_embedding_workspace'&&r.price_reference?.currency==='CNY'?'embedding':null;
      if(id&&good(r.price_reference?.base))running[id]=(running[id]??0)+r.price_reference.base*(id==='krill'?cfg.krill.paid_cny/cfg.krill.quota_usd:1);
    }
    if(at!==snapshot.generated_at)history.push(anchorAt(at));
  }
  function expenseTrends(query={}){
    // Attempt start/release bounds are not measured GPU allocation intervals.
    const chartSnapshot={...projected,workers:workers.map(w=>({...w,started_at:w.allocation_started_at||null,ended_at:w.allocation_ended_at||null}))};
    const trends=buildExpenseTrends(chartSnapshot,{...query,accountingRows,history:history.filter(Boolean)});
    const notice='本轮用量按尝试完成时点记账；每分钟图是该桶入账量 / 桶时长，不代表实时推理吞吐。API 调用数在缺少请求级证据时未知；缓存和推理不重复计入。';
    trends.tokens.notice=notice;
    trends.tokens.coverage.rate_scope='attempt_completion_booking_rate_not_inference_throughput';
    trends.pin.history_basis='current_catalog_receipt_projection_not_historical_bills';
    trends.cost.notice='按本轮回执完成时间累计当前费表参考值；非历史实付曲线。GPU 仅在最终实测快照列示，未知订阅不回填。';
    trends.cost.increment_notice='仅包含按尝试完成时点入账的 Krill / 独立 Embedding 当前费表参考；不是逐请求发生时点的现金支出。';
    if(billingConfig)trends.cost.increment_notice='按同一模型折扣表累计用量费用。';
    trends.gpu.notice='当前运行的硬件原始回执与定日市场参考分别保留；实测卡时未知时金额未知。生命周期上界可包含排队与收集时间，仅作非实耗范围信息。';
    trends.quota.notice='本轮没有可归属账户配额观测；历史读数不移入本轮，也不从 Token 推算订阅额度。';
    return trends;
  }
  return {usage,expenses,workers,expenseTrends};
}
