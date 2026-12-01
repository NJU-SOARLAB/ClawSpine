/** Deterministic, allowlisted chart projections of the selected expense snapshot.
 * This module never prices subscription gauges, reads a rollout, or calls a model.
 * accountingRows must come from projectUsage AFTER its existing counter/fork dedup.
 */
import {createHash} from 'node:crypto';
import {parseInstant} from './time.mjs';

export const EXPENSE_TRENDS_VERSION='expense-trends.v1';
const numeric=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0;
const value=v=>numeric(v)?v:null;
const sum=xs=>xs.some(numeric)?xs.filter(numeric).reduce((a,b)=>a+b,0):null;
const time=v=>parseInstant(v||'');
const iso=v=>new Date(v).toISOString();
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0,24);
const unique=xs=>[...new Set(xs.filter(v=>typeof v==='string'))].sort();
const sources=xs=>unique(xs||[]).slice(0,30);
const currentVersion=v=>typeof v==='string'&&/\.v(?:[2-9]|[1-9]\d+)(?:$|[-.])/.test(v);
const ACCOUNT_COMPONENTS=new Set(['openai_subscription','bailian_generation']);
const QUEUED=new Set(['PENDING','QUEUED','SUBMITTED']);
const TERMINAL=new Set(['SUCCEEDED','FAILED','STOPPED','CANCELLED','CANCELED','TERMINATED']);
const FACT_FIELDS=['input_tokens','output_tokens','total_tokens','cached_tokens','cache_write_tokens','reasoning_tokens'];

function component(c){
  const w=c.details?.current_observation||c.details?.account_observation?.current_window;
  return {id:c.id,label:c.label||c.id,provider:c.provider||'unknown',amount_cny:value(c.amount_cny),status:c.status||'unknown',basis:c.selected_basis||c.basis||'unknown',source_ids:sources(c.source_ids),known_units:value(c.known_units),unknown_units:value(c.unknown_units),reason:c.reason||null,coverage_note:c.coverage_note||null,account_scope:c.account_scope||null,observation_as_of:c.observation_as_of||w?.observed_at||null,window_id:w?.normalized_window_id||w?.window_id||((w?.exact_reset_epochs||[]).length?String(Math.max(...w.exact_reset_epochs)):w?.resets_at!=null?String(w.resets_at):null)};
}
const scopeKey=cs=>hash(cs.map(c=>[c.id,c.amount_cny!==null,(c.unknown_units||0)>0,c.account_scope,c.window_id,c.basis]));
function compactRows(rows,cutoff){
  const seen=new Map(),diagnostics={duplicate_rows:0,invalid_timestamps:0,future_rows:0,unallocated_subset_rows:0,cumulative_rows_excluded:0,conflicting_duplicates:0};
  for(const row of rows||[]){
    const at=time(row.occurred_at);if(!Number.isFinite(at)){diagnostics.invalid_timestamps++;continue;}if(at>cutoff){diagnostics.future_rows++;continue;}
    if(row.accounting_basis==='unallocated_subset_recovery'){diagnostics.unallocated_subset_rows++;continue;}
    if(/cumulative|high_watermark/.test(row.accounting_basis||row.usage_basis||'')){diagnostics.cumulative_rows_excluded++;continue;}
    const id=row.request_id?['request',row.provider||'unknown',row.session_id||'',row.request_id].join('|'):row.session_id&&row.checkpoint_id?['checkpoint',row.session_id,row.counter_epoch||'default',row.checkpoint_id,row.accounting_basis||''].join('|'):row.event_id?'event:'+row.event_id:null;
    if(!id){diagnostics.cumulative_rows_excluded++;continue;}
    const clean={at:iso(at),provider:row.provider||'unknown',model:row.model||'unknown',role:row.role||'unknown',request_count:row.request_count_known===true?value(row.actual_calls_known??1):null,accounting_basis:row.accounting_basis||'provider_request',interval_start:Number.isFinite(time(row.interval_start))?iso(time(row.interval_start)):null,timestamp_kind:row.timestamp_kind||'source_occurred_at',source_ids:sources(row.price_reference?.source_ids||[row.provenance?.source||'canonical_usage_projection']),price_reference:{base:value(row.price_reference?.base),currency:row.price_reference?.currency||null,status:row.price_reference?.status||'unknown'},...Object.fromEntries(FACT_FIELDS.map(k=>[k,value(row[k])]))};
    if(clean.total_tokens===null&&clean.input_tokens!==null&&clean.output_tokens!==null)clean.total_tokens=clean.input_tokens+clean.output_tokens;
    // A v2 receipt can locate booking at attempt completion without claiming
    // an individual request time or request count. The adapter labels this basis.
    const attemptBooking=clean.timestamp_kind==='attempt_completion'&&clean.accounting_basis==='attempt_usage_receipt';
    clean.timeline_eligible=attemptBooking||!['ingestion','file_mtime'].includes(clean.timestamp_kind)&&clean.request_count!==null&&(!(clean.accounting_basis==='session_incremental_delta')||clean.timestamp_kind==='request_response');
    clean.timing_unknown_reason=clean.timeline_eligible?null:['ingestion','file_mtime'].includes(clean.timestamp_kind)?'ingestion_time_is_not_event_time':clean.accounting_basis==='session_incremental_delta'&&!clean.interval_start?'initial_cumulative_checkpoint_without_request_time':'checkpoint_interval_without_request_time';
    clean.source_id=hash(id);
    if(seen.has(id)){diagnostics.duplicate_rows++;if(JSON.stringify(clean)!==JSON.stringify(seen.get(id))){diagnostics.conflicting_duplicates++;seen.set(id,{...clean,total_tokens:null,input_tokens:null,output_tokens:null,cached_tokens:null,cache_write_tokens:null,reasoning_tokens:null,price_reference:{base:null,currency:null,status:'conflicting_duplicate'}});}continue;}
    seen.set(id,clean);
  }
  return {rows:[...seen.values()].sort((a,b)=>time(a.at)-time(b.at)||a.source_id.localeCompare(b.source_id)),diagnostics};
}

/** Small source-supported anchor. Legacy v1 monetary snapshots are rejected. */
export function compactExpenseAnchor(snapshot,{accountingRows=[]}={}){
  const e=snapshot?.expenses,at=time(snapshot?.generated_at);if(!currentVersion(e?.version)||!Number.isFinite(at))return null;
  const cs=(e.components||[]).map(component),facts=compactRows(accountingRows,at).rows;
  const factTotals={};for(const p of unique(facts.map(r=>r.provider))){const rs=facts.filter(r=>r.provider===p);factTotals[p]={units:rs.length,total_tokens:sum(rs.map(r=>r.total_tokens)),latest_occurred_at:rs.at(-1)?.at||null,fact_id:hash(rs.map(r=>[r.source_id,r.total_tokens,r.price_reference.base]))};}
  const anchor={anchor_version:EXPENSE_TRENDS_VERSION,at:iso(at),source_cutoff:iso(at),expense_as_of:e.as_of||null,snapshot_id:snapshot.snapshot_id||null,expense_version:e.version,catalog_sha256:e.catalog_sha256||null,subscription_accounting_version:e.subscription_accounting_version||null,total_cny:value(e.selected_subtotal_cny),components:cs,scope_id:scopeKey(cs),fact_totals:factTotals};
  anchor.source_fingerprint=hash([anchor.expense_version,anchor.catalog_sha256,cs,factTotals]);anchor.anchor_id='expense-anchor-'+hash([anchor.source_fingerprint,anchor.source_cutoff]);return anchor;
}

/** At most two samples per base bucket plus semantic changes, with a hard bound.
 * Repeated clock-only snapshots do not extend stored history. First activation is
 * always retained; discarded spans are explicitly represented in retention data.
 */
export function appendExpenseAnchor(history,snapshot,{accountingRows=[],maxAnchors=4096,bucketMinutes=5}={}){
  const anchor=compactExpenseAnchor(snapshot,{accountingRows});
  const ordered=(Array.isArray(history)?history:[]).filter(a=>a?.anchor_version===EXPENSE_TRENDS_VERSION&&currentVersion(a.expense_version)&&Number.isFinite(time(a.at))).sort((a,b)=>time(a.at)-time(b.at));
  if(!anchor)return ordered;
  if(ordered.at(-1)?.source_fingerprint===anchor.source_fingerprint)return ordered;
  if(ordered.some(a=>a.anchor_id===anchor.anchor_id))return ordered;
  ordered.push(anchor);ordered.sort((a,b)=>time(a.at)-time(b.at));
  const ms=Math.max(1,bucketMinutes)*60000,compact=[];
  for(const a of ordered){const last=compact.at(-1),before=compact.at(-2),same=last&&before&&Math.floor(time(last.at)/ms)===Math.floor(time(a.at)/ms)&&Math.floor(time(before.at)/ms)===Math.floor(time(a.at)/ms)&&last.scope_id===a.scope_id&&before.scope_id===a.scope_id&&last.catalog_sha256===a.catalog_sha256&&before.catalog_sha256===a.catalog_sha256&&last.components.every((c,i)=>!ACCOUNT_COMPONENTS.has(c.id)||c.amount_cny===a.components[i]?.amount_cny&&c.observation_as_of===a.components[i]?.observation_as_of);if(same)compact[compact.length-1]=a;else compact.push(a);}
  const limit=Math.max(3,Math.floor(maxAnchors));if(compact.length<=limit)return compact;
  const kept=[compact[0],...compact.slice(-(limit-1))];kept[1]={...kept[1],retention_gap_before:true,retention_omitted_anchors:(kept[1].retention_omitted_anchors||0)+compact.length-kept.length};return kept;
}

function rangeFor(snapshot,rows,anchors,options){
  const end=time(snapshot.generated_at);if(!Number.isFinite(end))throw Error('Expense trends require generated_at with explicit timezone');
  const window=options.window||'all',hours={ '1h':1,'6h':6,'24h':24};if(window!=='all'&&hours[window]===undefined)throw Error('window must be 1h, 6h, 24h or all');
  let minutes=options.bucketMinutes??15;if(minutes==='adaptive')minutes=window==='1h'?5:window==='6h'?15:60;if(![5,15,60].includes(minutes))throw Error('bucketMinutes must be 5, 15, 60 or adaptive');
  const candidates=[time(snapshot.run?.t0),...rows.map(r=>time(r.at)),...anchors.map(a=>time(a.at))].filter(Number.isFinite),first=candidates.length?Math.min(...candidates):end;
  const start=window==='all'?Math.min(first,end):end-hours[window]*3600000;
  if((end-start)/(minutes*60000)>2048)minutes=Math.ceil((end-start)/2048/3600000)*60;
  const ms=minutes*60000;return {start_at:iso(start),end_at:iso(end),bucket_start_at:iso(Math.floor(start/ms)*ms),bucket_minutes:minutes,requested_bucket_minutes:options.bucketMinutes??15,window,timezone:'UTC',display_timezone:'Asia/Shanghai',boundary_policy:'UTC-aligned [start,end); a fact exactly at the boundary belongs to the next bucket; current bucket is partial',max_buckets:2048};
}
function bucketsFor(range){
  const ms=range.bucket_minutes*60000,end=time(range.end_at),out=[];for(let at=time(range.bucket_start_at);at<=end;at+=ms)out.push({start_at:iso(at),end_at:iso(at+ms),effective_start_at:iso(Math.max(at,time(range.start_at))),effective_end_at:iso(Math.min(at+ms,end)),partial:at<time(range.start_at)||at+ms>end});return out;
}
function split(r){
  const I=r.input_tokens,O=r.output_tokens,C=r.cached_tokens,W=r.cache_write_tokens,validC=C!==null&&I!==null&&C<=I,validW=W!==null&&I!==null&&W<=I,validTogether=validC&&validW&&C+W<=I;
  const cached=validC&&(!validW||validTogether)?C:null,write=validW&&(!validC||validTogether)?W:null,ordinary=validTogether?I-C-W:null;
  return {input_tokens:I,ordinary_input_tokens:ordinary,cached_read_tokens:cached,cache_write_tokens:write,unclassified_input_tokens:I===null?null:I-(ordinary??0)-(cached??0)-(write??0),output_tokens:O,total_tokens:r.total_tokens,reasoning_tokens:r.reasoning_tokens!==null&&O!==null&&r.reasoning_tokens<=O?r.reasoning_tokens:null};
}
function tokenSummary(rows,duration){
  const splits=rows.map(split),fields=['input_tokens','ordinary_input_tokens','cached_read_tokens','cache_write_tokens','unclassified_input_tokens','output_tokens','total_tokens','reasoning_tokens'],out=Object.fromEntries(fields.map(k=>[k,sum(splits.map(r=>r[k]))]));
  const timed=rows.filter(r=>r.timeline_eligible),rateTotal=sum(timed.map(r=>r.total_tokens));
  const ratioRows=splits.filter(r=>r.input_tokens!==null&&r.cached_read_tokens!==null),ratioInput=sum(ratioRows.map(r=>r.input_tokens));
  return {...out,tokens_per_minute:rateTotal!==null&&duration>0?rateTotal/(duration/60000):null,request_count:sum(rows.map(r=>r.request_count)),cache_hit_ratio:ratioInput>0?sum(ratioRows.map(r=>r.cached_read_tokens))/ratioInput:null,accounting_units:rows.length,unknown_usage_units:rows.filter(r=>r.total_tokens===null).length,unclassified_total_tokens:sum(rows.filter(r=>r.total_tokens!==null&&(r.input_tokens===null||r.output_tokens===null)).map(r=>Math.max(0,r.total_tokens-(r.input_tokens??0)-(r.output_tokens??0)))),timing_unknown_units:rows.length-timed.length,cache_breakdown_unknown_units:splits.filter(r=>r.ordinary_input_tokens===null).length,field_coverage:Object.fromEntries(fields.map(k=>[k,rows.length?splits.filter(r=>r[k]!==null).length/rows.length:null])),status:!rows.length?'unobserved':rows.some(r=>r.total_tokens===null||r.input_tokens===null||r.output_tokens===null)?'partial_observed':'observed',source_basis:'canonical_deduplicated_usage_occurred_at',source_ids:sources(rows.flatMap(r=>r.source_ids)),rate_scope:'known request completion timestamps only; cumulative checkpoints stay visible as observed counts but have no invented per-minute activity'};
}
function tokenProjection(rows,range,diagnostics,options){
  const dimensions={providers:unique(rows.map(r=>r.provider)),models:unique(rows.map(r=>r.model))};
  const matched=rows.filter(r=>(!options.provider||options.provider==='all'||r.provider===options.provider)&&(!options.model||options.model==='all'||r.model===options.model)),untimed=matched.filter(r=>!r.timeline_eligible),selected=matched.filter(r=>r.timeline_eligible&&time(r.at)>=time(range.start_at));
  const ms=range.bucket_minutes*60000,byBucket=new Map();for(const r of selected){const k=Math.floor(time(r.at)/ms)*ms;if(!byBucket.has(k))byBucket.set(k,[]);byBucket.get(k).push(r);}
  const buckets=bucketsFor(range).map(b=>{const rs=byBucket.get(time(b.start_at))||[],group=new Map();for(const r of rs){const k=JSON.stringify([r.provider,r.model]);if(!group.has(k))group.set(k,[]);group.get(k).push(r);}const duration=time(b.effective_end_at)-time(b.effective_start_at);return {...b,...tokenSummary(rs,duration),by_model_provider:[...group.values()].map(gs=>({provider:gs[0].provider,model:gs[0].model,...tokenSummary(gs,duration)}))};});
  const groups=new Map();for(const r of selected){const k=JSON.stringify([r.provider,r.model]);if(!groups.has(k))groups.set(k,[]);groups.get(k).push(r);}
  return {buckets,dimensions,coverage:{...tokenSummary(selected,time(range.end_at)-time(range.start_at)),untimed_known_tokens:sum(untimed.map(r=>r.total_tokens)),untimed_accounting_units:untimed.length,untimed_reasons:unique(untimed.map(r=>r.timing_unknown_reason)),untimed_scope:'known source facts without trustworthy event timestamps, excluded from time-window counts/rates; observation time cannot locate activity',diagnostics,global_usage_completeness:'unknown'},composition:[...groups.values()].map(rs=>({provider:rs[0].provider,model:rs[0].model,total_tokens:sum(rs.map(r=>r.total_tokens)),unknown_usage_units:rs.filter(r=>r.total_tokens===null).length,embedding:rs[0].role==='embedding'||rs[0].provider==='bailian_embedding_workspace'})),notice:'缓存读取和写入属于输入，reasoning 已包含在 output。未知拆分留空；embedding 只计一次。空桶为未观测，不能证明零活动。累计计数器仅使用现有记账器分出的增量；无请求时间证明的检查点和晚入库时间不生成活动柱，已知但无法定位的 Token 在覆盖项单列。'};
}

function costProjection(snapshot,history,anchor,rows,range){
  const e=snapshot.expenses||{},all=[...(history||[]),...(anchor?[anchor]:[])],dedup=[...new Map(all.filter(a=>a?.anchor_version===EXPENSE_TRENDS_VERSION&&Number.isFinite(time(a.at))&&time(a.at)<=time(range.end_at)).map(a=>[a.anchor_id,a])).values()].sort((a,b)=>time(a.at)-time(b.at));
  const rejected=dedup.filter(a=>!currentVersion(a.expense_version)||a.expense_version!==e.version||a.catalog_sha256!==e.catalog_sha256),comparable=dedup.filter(a=>currentVersion(a.expense_version)&&a.expense_version===e.version&&a.catalog_sha256===e.catalog_sha256);
  const annotations=[],intervalAdjustments=[];let segment=0;
  const anchors=comparable.map((a,i)=>{const previous=comparable[i-1],breaks=[];
    if(!previous){breaks.push('basis_activation');annotations.push({at:a.at,kind:'basis_activation',note:'当前费用口径的首个有据锚点；此前 v1 金额不回填、不连线。'});}
    if(a.retention_gap_before)breaks.push('retention_gap');
    if(previous&&rejected.some(old=>time(old.at)>time(previous.at)&&time(old.at)<time(a.at)))breaks.push('price_basis_gap');
    if(previous?.scope_id!==a.scope_id&&previous)breaks.push('coverage_or_account_window_change');
    const old=previous?new Map(previous.components.map(c=>[c.id,c])):new Map();
    for(const c of a.components){const p=old.get(c.id),changed=p&&c.amount_cny!==p.amount_cny;
      if(ACCOUNT_COMPONENTS.has(c.id)&&(!previous||!p||changed||p.observation_as_of!==c.observation_as_of))intervalAdjustments.push({at:a.at,kind:!p||p.amount_cny===null?'first_quota_observation':'quota_observation_adjustment',component_id:c.id,amount_cny:c.amount_cny!==null&&p?.amount_cny!==null&&p?.amount_cny!==undefined?c.amount_cny-p.amount_cny:c.amount_cny,note:'账户累计用量参考观测；首次读数、补录和窗口重置均不计为本时段新增支出。',source_at:c.observation_as_of,source_ids:c.source_ids});
      if(previous&&(!p||p.amount_cny===null&&c.amount_cny!==null||p.amount_cny!==null&&c.amount_cny===null||(p.unknown_units||0)!==(c.unknown_units||0)))intervalAdjustments.push({at:a.at,kind:'coverage_change',component_id:c.id,amount_cny:null,note:'已知范围或缺失计量数量发生变化；保留覆盖说明，不把补齐当成突发消费。'});
      if(p&&c.account_scope!==p.account_scope)intervalAdjustments.push({at:a.at,kind:'credit_pool_change',component_id:c.id,amount_cny:null,note:'账户共享池边界改变，跨池不累计。'});
      if(previous&&changed&&!ACCOUNT_COMPONENTS.has(c.id)&&p.amount_cny!==null&&c.amount_cny!==null){
        const latest=a.fact_totals?.[c.provider]?.latest_occurred_at,delta=c.amount_cny-p.amount_cny,unit=c.id==='krill'?value(e.components?.find(x=>x.id==='krill')?.details?.cny_per_quota_usd):c.id==='embedding'?1:null,currency=c.id==='krill'?'USD':'CNY',recent=rows.filter(r=>r.provider===c.provider&&r.timeline_eligible&&time(r.at)>time(previous.source_cutoff)&&time(r.at)<=time(a.source_cutoff)&&r.price_reference.currency===currency&&r.price_reference.base!==null),supported=unit===null?null:(sum(recent.map(r=>r.price_reference.base))??0)*unit;
        if(delta<0&&!breaks.includes('source_correction'))breaks.push('source_correction');
        if(delta<0||latest&&time(latest)<=time(previous.source_cutoff)||supported!==null&&Math.abs(delta-supported)>1e-8)intervalAdjustments.push({at:a.at,kind:'source_backfill_or_revaluation',component_id:c.id,amount_cny:supported!==null?delta-supported:delta,note:'参考小计变化含晚到事实、未定位检查点或修正，不能证明全部发生于此时段；增量柱只用真实事件时间。',source_at:latest||null});
      }
    }
    if(breaks.length)segment++;for(const kind of breaks.filter(k=>k!=='basis_activation'))annotations.push({at:a.at,kind,note:kind==='retention_gap'?'紧凑历史保留上限导致此处存在未保留区间；不跨缺口连线。':'费用覆盖或账户窗口改变；分段展示，跨边界增量未知。'});
    return {...a,segment_id:'segment-'+segment,break_reasons:breaks};
  });
  if(rejected.length)annotations.push({at:anchors[0]?.at||range.end_at,kind:'price_basis_change',note:`${rejected.length} 个旧版本/旧费表锚点未进入当前可比费用曲线；当前口径重新起点。`});
  const lastRejectedAt=rejected.reduce((latest,a)=>Math.max(latest,time(a.at)),-Infinity),activation=anchors.find(a=>time(a.at)>lastRejectedAt)?.at||anchors[0]?.at||null,activationAt=time(activation),ms=range.bucket_minutes*60000,incrementRows=new Map(),krill=e.components?.find(c=>c.id==='krill'),ratio=value(krill?.details?.cny_per_quota_usd);
  for(const r of rows){
    if(!Number.isFinite(activationAt)||time(r.at)<=activationAt||time(r.at)<time(range.start_at)||!r.timeline_eligible)continue;
    const c=r.provider==='krill'&&r.price_reference.currency==='USD'&&ratio!==null?'krill':r.provider==='bailian_embedding_workspace'&&r.price_reference.currency==='CNY'?'embedding':null;
    if(!c||r.price_reference.base===null)continue;
    const amount=r.price_reference.base*(c==='krill'?ratio:1),key=Math.floor(time(r.at)/ms)*ms;if(!incrementRows.has(key))incrementRows.set(key,[]);incrementRows.get(key).push({id:c,amount_cny:amount,source_ids:r.source_ids,at:r.at});
  }
  const intervals=bucketsFor(range).map(b=>{const bs=time(b.start_at),be=time(b.end_at),rs=incrementRows.get(bs)||[],duration=time(b.effective_end_at)-time(b.effective_start_at),components=unique(rs.map(r=>r.id)).map(id=>({id,amount_cny:sum(rs.filter(r=>r.id===id).map(r=>r.amount_cny)),source_ids:sources(rs.filter(r=>r.id===id).flatMap(r=>r.source_ids))})),increment=sum(components.map(c=>c.amount_cny)),adjustments=intervalAdjustments.filter(a=>time(a.at)>=bs&&time(a.at)<be);return {...b,increment_cny:increment,rate_cny_per_hour:increment!==null&&duration>0?increment/(duration/3600000):null,components,adjustments,status:increment===null?'unobserved':'partial_reference',source_basis:'selected_current_catalog_timestamped_request_reference',known_component_scope:components.map(c=>c.id),excluded_component_ids:(e.components||[]).filter(c=>!components.some(x=>x.id===c.id)).map(c=>c.id)};});
  const visible=anchors.filter(a=>time(a.at)>=time(range.start_at));if(!visible.length&&anchors.length)visible.push({...anchors.at(-1),outside_selected_window:true});else if(visible.length&&time(visible[0].at)>time(range.start_at)){const before=anchors.filter(a=>time(a.at)<time(range.start_at)).at(-1);if(before)visible.unshift({...before,outside_selected_window:true});}
  const latest=anchors.at(-1)||null;
  return {anchors:visible,intervals,latest_anchor:latest,activation_at:activation,header_matches_latest:!!latest&&latest.snapshot_id===snapshot.snapshot_id&&latest.total_cny===value(e.selected_subtotal_cny)&&latest.at===snapshot.generated_at,rejected_history_anchors:rejected.length,adjustments:intervalAdjustments,annotations,notice:'曲线为选定资源参考小计：包含当前账户窗口参考与实验累计资源，不能视作统一范围的实际账单。费用曲线自新口径启用起点；增量柱只含此后有真实请求时间的 Krill/embedding 参考值。GPU 卡时另列，账户配额观测和补录不算本时段消费。',increment_notice:'增量仅覆盖有请求时间证明的 Krill 与 embedding；GPU/订阅观测、未知费用和跨口径差额未计入，因此不要求增量柱之和等于曲线变化。'};
}

function compositionProjection(snapshot){
  const e=snapshot.expenses||{},cs=(e.components||[]).map(component),subtotal=value(e.selected_subtotal_cny),known=cs.filter(c=>c.amount_cny!==null);
  const segments=known.filter(c=>c.amount_cny>0).map(c=>({...c,share:subtotal>0?c.amount_cny/subtotal:null}));
  const excluded=cs.filter(c=>c.amount_cny===null||(c.unknown_units||0)>0).map(c=>({id:c.id,label:c.label,unknown_units:c.unknown_units,reason:c.reason||'partial_or_unpriced',partially_included:c.amount_cny!==null,coverage_note:c.coverage_note}));
  return {subtotal_cny:subtotal,segments,excluded,known_components:known.length,total_components:cs.length,component_sum_cny:sum(known.map(c=>c.amount_cny)),reconciles:subtotal===null?known.length===0:Math.abs((sum(known.map(c=>c.amount_cny))??0)-subtotal)<1e-8,scope:'share_of_known_selected_reference_subtotal_only',notice:'扇区仅展示已知定价小计的构成；未知/未定价不作零值或假扇区，部分缺失单独列出。'};
}

function gpuProjection(snapshot,range){
  const rows=snapshot.expenses?.gpu?.rows||[],workers=new Map((snapshot.workers||[]).map(w=>[[w.job_id,w.scheduler_task_id??''].join('|'),w])),seen=new Map(),groups=new Map(),occupancy=[];
  for(const r of rows){const key=[r.job_id,r.scheduler_task_id??''].join('|');if(seen.has(key))continue;seen.set(key,r);const queued=QUEUED.has(r.scheduler_status)||r.status==='not_running',w=workers.get(key)||{},terminal=w.terminal===true||TERMINAL.has(r.scheduler_status),start=time(w.started_at),end=time(w.ended_at),gpus=value(r.gpus??w.gpus);
    const safe={reported_gpu_model:r.reported_gpu_model||'unknown',effective_gpu_model:r.effective_gpu_model||'unknown',reference_gpu_model:r.reference_gpu_model||null,proxy_status:r.proxy_status||null,reference_vendor:r.reference_vendor||null,region:r.region||null,observed_gpu_hours:queued?null:value(r.observed_gpu_hours),estimated_gpu_hours:queued?null:value(r.estimated_gpu_hours),amount_cny:queued?null:value(r.amount_cny),status:queued?'not_running':r.status||'unpriced',source_ids:sources(r.source_ids)};
    const id=hash([safe.reported_gpu_model,safe.effective_gpu_model,safe.reference_gpu_model,safe.region]);if(!groups.has(id))groups.set(id,[]);groups.get(id).push(safe);
    if(!queued&&gpus!==null&&Number.isFinite(start)&&(terminal&&Number.isFinite(end)&&end>=start||!terminal&&r.scheduler_status==='RUNNING')){
      const finish=terminal?Math.min(end,time(range.end_at)):Math.min(time(r.gpu_hours_as_of),time(range.end_at));
      if(finish>=start)occupancy.push({id,job_key:hash(key),start_at:iso(start),end_at:iso(finish),gpus,status:terminal?'observed_terminal_interval':'observed_until_receipt',timing_basis:w.gpu_hours_basis||r.runtime_basis||'scheduler_timestamps',source_ids:safe.source_ids});
    }
  }
  const output=[...groups.entries()].map(([id,rs])=>({id,label:rs[0].effective_gpu_model+' · '+(rs[0].reference_gpu_model?'参考 '+rs[0].reference_gpu_model:'未定价'),...rs[0],observed_gpu_hours:sum(rs.map(r=>r.observed_gpu_hours)),estimated_gpu_hours:sum(rs.map(r=>r.estimated_gpu_hours)),amount_cny:sum(rs.map(r=>r.amount_cny)),jobs:rs.length,queued_jobs:rs.filter(r=>r.status==='not_running').length,running_jobs:rs.filter(r=>r.scheduler_status==='RUNNING').length,unpriced_jobs:rs.filter(r=>r.status==='unpriced').length,status:rs.some(r=>r.status==='unpriced')?'partial_reference':rs.every(r=>r.status==='not_running')?'not_running':'reference',source_ids:sources(rs.flatMap(r=>r.source_ids))}));
  return {groups:output,intervals:occupancy.filter(r=>time(r.end_at)>=time(range.start_at)),coverage:{jobs:seen.size,jobs_with_reliable_intervals:occupancy.length,queued_jobs:[...seen.values()].filter(r=>QUEUED.has(r.scheduler_status)||r.status==='not_running').length},notice:'实际硬件与定日市场参考卡型分别保留。已有市场单价不代表实际账单；排队不计卡时，终态时间冻结，实时外推仅作为范围信息。'};
}

function quotaProjection(snapshot,range,observations=[]){
  const accounts=snapshot.usage?.subscription_accounts||{},pools=new Map(),cutoff=time(range.end_at);
  const add=(account,window,p,status='observed')=>{
    const at=time(p.at||p.observed_at||p.occurred_at);if(!Number.isFinite(at)||at>cutoff)return;
    const reset=window.resets_at??p.resets_at??null,aliases=account.current_window?.exact_reset_epochs||[],pool=window.account_pool_id||account.account_pool_id||'unknown',windowId=pool===account.account_pool_id&&aliases.includes(reset)?'current-reset-aliases-'+Math.max(...aliases):window.normalized_window_id||window.window_id||(reset!=null?'reset-'+reset:'reset-unobserved');
    const id=hash([account.provider,pool,windowId,window.limit_id||'weekly']);
    if(!pools.has(id))pools.set(id,{id,provider:account.provider,account_pool_id:pool,window_id:windowId,label:(account.provider==='bailian_token_plan'?'百炼':'OpenAI Pro')+' · '+pool+' · '+windowId,window_minutes:10080,project_attribution:account.project_attribution||'unknown',baseline_kind:window.baseline_kind||null,known_increase_percentage_points:value(window.known_increase_percentage_points),points:[]});
    const exact=value(p.used_percent),reference=value(p.reference_percent),point={at:iso(at),used_percent:exact!==null&&exact<=100?exact:null,reference_percent:reference!==null&&reference<=100?reference:null,status,precision:p.precision||account.current_window?.precision||'reported_percent',resets_at:reset,source_ids:sources(p.source_ids||account.source_ids),source_basis:status==='approximate'?'dated_user_reported_lower_anchor':'authoritative_normalized_account_observation'};
    if(point.used_percent!==null||point.reference_percent!==null)pools.get(id).points.push(point);
  };
  for(const name of ['openai','bailian']){
    const account=accounts[name];if(!account)continue;
    const normalized=[...(account.observations||[]),...(account.normalized_observations||[]),...observations.filter(o=>o.account_pool_id===account.account_pool_id&&o.window_minutes===10080&&(!o.actual_provider_id||o.actual_provider_id==='openai'))];
    if(normalized.length)for(const p of normalized)add(account,p,p,p.used_percent==null?'approximate':'observed');
    else for(const w of account.historical_windows||[])for(const p of [w.first_observation,w.nearest_before_t0,w.nearest_after_t0,w.baseline,w.latest_observation].filter(Boolean))add(account,w,p);
    if(account.current_window)add(account,account.current_window,account.current_window,account.current_window.used_percent==null?'approximate':'observed');
  }
  const output=[...pools.values()].map(pool=>{const seen=new Map();for(const p of pool.points){const key=JSON.stringify([p.at,p.used_percent??p.reference_percent,p.status]),prior=seen.get(key);seen.set(key,prior?{...prior,...p,source_ids:sources([...prior.source_ids,...p.source_ids])}:p);}const points=[...seen.values()].sort((a,b)=>time(a.at)-time(b.at));const visible=points.filter(p=>time(p.at)>=time(range.start_at));const prior=points.filter(p=>time(p.at)<time(range.start_at)).at(-1);if(prior)visible.unshift({...prior,outside_selected_window:true});return {...pool,points:visible};}).filter(p=>p.points.length);
  return {pools:output,accounting_version:accounts.version||null,availability:observations.length||accounts.openai?.observations?.length||accounts.openai?.normalized_observations?.length?'normalized_observations':'authoritative_window_endpoints_and_current_observation',notice:'仅画有来源的观测点，不跨缺失读数插值。各账户池/窗口分开；reset 的同窗口抖动使用权威别名。百炼“略超 70%”只显示用户报告的近似下沿点，无 T0 基线，不外推周 Token 上限。'};
}

export function buildExpenseTrends(snapshot,{events=[],history=[],accountingRows,quotaObservations=[],...options}={}){
  // events is accepted only for an explicit allowlisted accounting-row envelope;
  // raw ledger/cumulative usage must pass the existing projectUsage first.
  const supplied=accountingRows??snapshot.usage?.accounting_rows??events.filter(e=>e?.chart_accounting_row===true),projected=compactRows(supplied,time(snapshot.generated_at)),anchor=compactExpenseAnchor(snapshot,{accountingRows:supplied}),range=rangeFor(snapshot,projected.rows,history,options),cost=costProjection(snapshot,history,anchor,projected.rows,range),composition=compositionProjection(snapshot);
  return {schema_version:EXPENSE_TRENDS_VERSION,pin:{snapshot_id:snapshot.snapshot_id||null,valuation_at:snapshot.generated_at,expense_as_of:snapshot.expenses?.as_of||null,expense_version:snapshot.expenses?.version||null,catalog_sha256:snapshot.expenses?.catalog_sha256||null,subscription_accounting_version:snapshot.expenses?.subscription_accounting_version||null,history_basis:'v2_activation_no_legacy_backfill',scope_note:snapshot.expenses?.scope?.coverage_note||'Known partial selected resource reference; not an actual invoice or a complete experiment spend',filters_scope:'provider/model filters apply to token facts; shared subscription gauges and selected resource subtotal are not apportioned to models',source_facts_id:snapshot.usage?.facts_id||null},range,filters:{provider:options.provider||null,model:options.model||null},cost,composition,tokens:tokenProjection(projected.rows,range,projected.diagnostics,options),gpu:gpuProjection(snapshot,range),quota:quotaProjection(snapshot,range,quotaObservations),annotations:cost.annotations,retention:{max_render_buckets:2048,stored_anchor_count:history.length,clock_only_samples_retained:false},limits:['Archived v1 monetary values are excluded; no invented historical quota/expense backfill.','All amounts are selected authoritative snapshot references; no alternative API comparison is added.','Missing readings and unpriced components remain null; known partial scope is not global completeness.','No prompt, key, request body, scoring detail, holdout outcome or raw response is exported.']};
}

/** Long-form CSV, with identical numeric sources/pins and explicit null cells. */
export function expenseTrendsCsv(trends){
  const keys=['schema_version','snapshot_id','valuation_at','expense_version','catalog_sha256','subscription_accounting_version','range_start_at','range_end_at','bucket_minutes','window','provider_filter','model_filter','filters_scope','record_type','at','end_at','component','provider','model','metric','value','unit','status','basis','source_ids'],p=trends.pin||{},records=[];
  const add=r=>records.push({schema_version:trends.schema_version,snapshot_id:p.snapshot_id,valuation_at:p.valuation_at,expense_version:p.expense_version,catalog_sha256:p.catalog_sha256,subscription_accounting_version:p.subscription_accounting_version,range_start_at:trends.range.start_at,range_end_at:trends.range.end_at,bucket_minutes:trends.range.bucket_minutes,window:trends.range.window,provider_filter:trends.filters.provider||'all',model_filter:trends.filters.model||'all',filters_scope:p.filters_scope,...r});
  for(const a of trends.cost.anchors)for(const c of a.components)add({record_type:'cost_anchor',at:a.at,component:c.id,provider:c.provider,metric:'selected_reference',value:c.amount_cny,unit:'CNY',status:c.status,basis:c.basis,source_ids:c.source_ids});
  for(const b of trends.cost.intervals){add({record_type:'cost_interval',at:b.start_at,end_at:b.end_at,metric:'known_selected_increment',value:b.increment_cny,unit:'CNY',status:b.status,basis:b.source_basis});for(const a of b.adjustments)add({record_type:'adjustment_not_spend',at:a.at,component:a.component_id,metric:a.kind,value:a.amount_cny,unit:'CNY',status:'adjustment',basis:a.note,source_ids:a.source_ids});}
  for(const b of trends.tokens.buckets)for(const r of b.by_model_provider)for(const metric of ['ordinary_input_tokens','cached_read_tokens','cache_write_tokens','unclassified_input_tokens','output_tokens','total_tokens','tokens_per_minute','request_count','cache_hit_ratio'])add({record_type:'usage_bucket',at:b.start_at,end_at:b.end_at,provider:r.provider,model:r.model,metric,value:r[metric],unit:metric==='cache_hit_ratio'?'ratio':metric==='request_count'?'requests':metric==='tokens_per_minute'?'tokens/min':'tokens',status:r.status,basis:r.source_basis,source_ids:r.source_ids});
  for(const g of trends.gpu.groups)for(const [metric,unit] of [['observed_gpu_hours','GPUh'],['estimated_gpu_hours','GPUh'],['amount_cny','CNY']])add({record_type:'gpu',at:p.valuation_at,component:g.effective_gpu_model,metric,value:g[metric],unit,status:metric==='estimated_gpu_hours'?'estimated':g.status,basis:`actual:${g.effective_gpu_model}; reported:${g.reported_gpu_model}; reference:${g.reference_gpu_model||'unknown'}`,source_ids:g.source_ids});
  for(const pool of trends.quota.pools)for(const point of pool.points)add({record_type:'quota_observation',at:point.at,component:pool.window_id,provider:pool.provider,metric:point.used_percent===null?'approximate_reference_percent':'used_percent',value:point.used_percent??point.reference_percent,unit:'percent',status:point.status,basis:point.source_basis,source_ids:point.source_ids});
  const quote=v=>{let s=Array.isArray(v)?v.join(' | '):String(v??'');if(typeof v==='string'&&/^[=+@-]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"';};
  return '\uFEFF'+[keys.map(quote).join(','),...records.map(r=>keys.map(k=>quote(r[k])).join(','))].join('\n');
}
