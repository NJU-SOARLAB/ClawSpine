/** Read-only reproduction of the checked calibration window; no provider/backend requests. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {buildUsageFacts} from '../src/usage-sources.mjs';
import {partitionSessionUsage} from '../src/codex-usage-allocation.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const evidence=JSON.parse(fs.readFileSync(path.join(root,'reports/codex-quota-calibration-2026-09-18.json'),'utf8'));
const catalog=JSON.parse(fs.readFileSync(path.join(root,'dashboard/pricing/openai-2026-09-18.json'),'utf8'));
const model=catalog.models.find(m=>m.model==='gpt-6-astra'),sid=evidence.source.session_id;
const [start,end]=evidence.observations.map(o=>o.occurred_at),facts=buildUsageFacts(root);
const cs=facts.checkpoints.filter(c=>c.session_id===sid&&c.occurred_at<=end),group={session_id:sid,model:model.model,observations:cs.map(c=>({...c,...c.usage}))};
const {allocations,diagnostics}=partitionSessionUsage(group,facts,{cutoff:end}),rows=allocations.filter(r=>r.occurred_at>start&&r.occurred_at<=end);
let api=0,uplift=0,long=0;
for(const r of rows){
 if(!r.request_count_known||r.provider!=='openai_codex_subscription'||r.cached_tokens===undefined)throw Error('Calibration request/provider/cache evidence no longer matches');
 const isLong=r.request_input_tokens>model.long_context.threshold_input_tokens,im=isLong?model.long_context.multipliers.input:1,om=isLong?model.long_context.multipliers.output:1;long+=isLong;
 const uncached=r.input_tokens-r.cached_tokens,writes=r.cache_write_tokens||0;
 api+=((uncached-writes)*model.rates.input+r.cached_tokens*model.rates.cached_input+writes*model.rates.cache_write_input)*im/1e6+r.output_tokens*model.rates.output*om/1e6;
 uplift+=uncached*(model.rates.cache_write_input-model.rates.input)*im/1e6;
}
const totals={};for(const k of ['input_tokens','cached_tokens','cache_write_tokens','output_tokens','reasoning_tokens','total_tokens'])totals[k]=rows.reduce((n,r)=>n+(r[k]||0),0);
const percent=evidence.conditional_weekly_capacity_usd.quota_delta_percentage_points;
console.log(JSON.stringify({evidence_path:'reports/codex-quota-calibration-2026-09-18.json',pricing_version:catalog.pricing_version,session_id:sid,start,end,requests:rows.length,long_context_requests:long,totals,standard_api_reference_usd:Number(api.toFixed(9)),potential_all_uncached_written_uplift_usd:Number(uplift.toFixed(9)),conditional_weekly_capacity_usd:Number((api*100/percent).toFixed(9)),strict_calibration_eligible:false,account_identity:'unknown',diagnostics},null,2));
