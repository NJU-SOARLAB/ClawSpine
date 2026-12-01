import test from 'node:test';
import assert from 'node:assert/strict';
import {legacyCosts} from '../src/v2-legacy-costs.mjs';
import {expensePartition} from '../src/review-presentation.mjs';
const config={version:'user-20260928',usd_cny:6.71,gpt_channel_multiplier:.2,astra_channel_markup:1.8,bailian_multiplier:9/13};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-9,`${a} != ${b}`);
const row=(id,model,provider,task_kind,input_tokens=1000000,output_tokens=1000,role=task_kind)=>({id,model,provider,task_kind,role,input_tokens,output_tokens,cached_input_tokens:500000,cache_write_tokens:0,at:'2026-09-28T12:00:00Z'});
const snapshot=rows=>({snapshot_id:'billing',generated_at:'2026-09-28T13:00:00Z',run:{},billing_config:config,dashboard:{workers:[],usage_timeline:rows}});
test('one ledger includes orchestration, generation and both embedding providers without double discount',()=>{
 const costs=legacyCosts(snapshot([
   row('1','gpt-6-sol','krill','controller'),row('2','gpt-6-astra','krill','research'),
   row('3','qwen3.8-flash','bailian-token-plan','evaluate'),row('4','qwen3.8-max','bailian-token-plan','controller_recovery'),
   row('5','tongyi-embedding-vision-flash-2026-03-06','bailian-native','evaluate'),
   row('6','tongyi-embedding-vision-flash-2026-03-06','bailian-workspace','analysis',1000,17,'long_term_memory:embedding'),
 ]));
 const b=costs.usage.model_billing,by=m=>b.models.find(r=>r.model===m);
 near(by('gpt-6-sol').nominal_cny,1.11*6.71);near(by('gpt-6-sol').actual_cny,1.11*.2);
 near(by('gpt-6-astra').actual_cny,5.55*1.8*.2);near(by('gpt-6-astra').discount,.36/6.71);
 near(by('qwen3.8-flash').actual_cny,.4527*9/13);near(by('qwen3.8-max').actual_cny,6.786*9/13);
 near(by('tongyi-embedding-vision-flash-2026-03-06').actual_cny,.15015);
 assert.deepEqual(new Set(by('tongyi-embedding-vision-flash-2026-03-06').categories),new Set(['evaluated','orchestration']));
 near(b.actual_cny,b.categories.reduce((s,r)=>s+r.actual_cny,0));near(b.actual_cny,expensePartition(costs.expenses).tokenTotal);
 assert.equal(b.models.length,5);assert.equal(b.unknown_units,0);
});
test('unknown usage stays missing while valid zero usage and duplicate receipt identities are retained correctly',()=>{
 const r=row('same','qwen3.8-flash','bailian-token-plan','evaluate',0,0);r.cached_input_tokens=0;
 const unknown=row('missing','gpt-6-sol','krill','controller',null,null);unknown.cached_input_tokens=null;
 const c=legacyCosts(snapshot([r,r,unknown])).usage.model_billing;
 assert.equal(c.models.find(r=>r.model==='qwen3.8-flash').units,1);
 assert.equal(c.models.find(r=>r.model==='qwen3.8-flash').actual_cny,0);
 assert.equal(c.models.find(r=>r.model==='gpt-6-sol').actual_cny,null);assert.equal(c.unknown_units,1);
});
test('official direct DeepSeek is billed in CNY with its own peak schedule and no reseller discount',()=>{
 const peak={...row('native-peak','deepseek-flash','deepseek-direct','evaluate'),started_at:'2026-09-29T01:00:00Z',at:'2026-09-29T01:00:00Z'};
 const off={...peak,id:'native-off',started_at:'2026-09-29T12:00:00Z',at:'2026-09-29T12:00:00Z'};
 const priced=values=>legacyCosts({...snapshot(values),generated_at:'2026-09-29T13:00:00Z'}).usage.model_billing.models.find(r=>r.model==='deepseek-flash');
 near(priced([peak]).nominal_cny,1+.02+.008);
 near(priced([peak]).actual_cny,1+.02+.008);
 near(priced([off]).actual_cny,.5+.01+.004);
 near(priced([peak,off]).actual_cny,1.542);
 assert.equal(priced([peak]).discount,1);assert.equal(priced([peak]).unknown_units,0);
 const unknown={...off,id:'native-unknown',input_tokens:null,output_tokens:null,cached_input_tokens:null};
 assert.equal(priced([unknown]).actual_cny,null);
 assert.equal(priced([off,unknown]).unknown_units,1);
});
