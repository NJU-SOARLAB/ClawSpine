/** Model-level valuation from disjoint current-run receipts. No invoice inference. */
const good=x=>typeof x==='number'&&Number.isFinite(x)&&x>=0;
const sum=xs=>xs.some(good)?xs.filter(good).reduce((a,b)=>a+b,0):null;
const embedding=model=>/embedding/i.test(model||'');
const extraRates={
  'qwen3.8-max':{currency:'CNY',input:12,cache:1.5,write:15,output:36},
  'gpt-6-luna':{currency:'USD',input:.1,cache:.01,write:.125,output:.5},
};
export function roleGroup(row){
  const role=row.owner_role||row.role||'';
  if(role.startsWith('long_term_memory:'))return 'orchestration';
  if(['controller','native_controller','analysis','research','development','proposal','repair','conversation','recovery','controller_recovery','integrity','integrity_probe'].includes(row.task_kind||role))return 'orchestration';
  if(/^gpt-/.test(row.model||'')||row.provider==='krill')return 'orchestration';
  if(['evaluate','smoke'].includes(row.task_kind)||['evolution_trial','embedding'].includes(row.role))return 'evaluated';
  return 'unassigned';
}
function nominal(row){
  if(good(row.price_reference?.base))return {amount:row.price_reference.base,currency:row.price_reference.currency};
  const rate=extraRates[row.model],I=row.input_tokens,O=row.output_tokens;
  if(!rate||!good(I)||!good(O))return {amount:null};
  const C=good(row.cached_tokens)?row.cached_tokens:0,W=good(row.cache_write_tokens)?row.cache_write_tokens:0;
  if(C+W>I)return {amount:null};
  return {amount:((I-C-W)*rate.input+C*rate.cache+W*rate.write+O*rate.output)/1e6,currency:rate.currency};
}
export function modelBilling(rows,config){
  const fx=config.usd_cny,channel=config.gpt_channel_multiplier;
  if(!good(fx)||!fx||!good(channel)||!good(config.bailian_multiplier))throw Error('Incomplete model billing configuration');
  const valued=rows.map(r=>{
    const n=nominal(r),nominal_cny=good(n.amount)?n.amount*(n.currency==='USD'?fx:1):null;
    const factor=r.provider==='krill'?channel/fx*(r.model==='gpt-6-astra'?config.astra_channel_markup:1):r.provider==='bailian_token_plan'?config.bailian_multiplier:['deepseek-direct','deepseek_native'].includes(r.provider)||embedding(r.model)?1:null;
    return {...r,category:roleGroup(r),nominal_cny,discount:good(factor)?factor:null,actual_cny:good(nominal_cny)&&good(factor)?nominal_cny*factor:null};
  });
  const rollup=(key,label)=>[...new Set(valued.map(key))].map(id=>{
    const rs=valued.filter(r=>key(r)===id),nominal_cny=sum(rs.map(r=>r.nominal_cny)),actual_cny=sum(rs.map(r=>r.actual_cny));
    const factors=[...new Set(rs.map(r=>r.discount))];
    return {id,label:label(id),model:rs[0].model,providers:[...new Set(rs.map(r=>r.provider))],categories:[...new Set(rs.map(r=>r.category))],
      input_tokens:sum(rs.map(r=>r.input_tokens)),output_tokens:sum(rs.map(r=>r.output_tokens)),cached_tokens:sum(rs.map(r=>r.cached_tokens)),
      total_tokens:sum(rs.map(r=>r.total_tokens)),units:rs.length,unknown_units:rs.filter(r=>!good(r.actual_cny)).length,
      nominal_cny,actual_cny,discount:factors.length===1?factors[0]:null};
  });
  const models=rollup(r=>r.model,x=>x).sort((a,b)=>(b.actual_cny??-1)-(a.actual_cny??-1));
  const categories=rollup(r=>r.category,x=>({orchestration:'Controller 与 RSI 编排',evaluated:'被进化模型',unassigned:'归属待确认'})[x]);
  return {version:config.version||'model-billing-v1',currency:'CNY',config:{...config},models,categories,
    total_tokens:sum(models.map(r=>r.total_tokens)),nominal_cny:sum(models.map(r=>r.nominal_cny)),actual_cny:sum(models.map(r=>r.actual_cny)),
    unknown_units:models.reduce((s,r)=>s+r.unknown_units,0),basis:'configured_discount_valuation_not_invoice',
    sources:['https://developers.openai.com/api/docs/pricing','https://help.aliyun.com/zh/model-studio/qwen3-8-max','https://help.aliyun.com/zh/model-studio/qwen3-8-flash','https://api-docs.deepseek.com/zh-cn/quick_start/pricing/']};
}
export function applyModelBilling(expenses,billing){
  const gpu=expenses.components.filter(c=>!['krill','embedding','bailian_generation','openai_subscription'].includes(c.id));
  const models=billing.models.map(r=>({id:'model:'+r.id,label:r.label,provider:r.providers.join(', '),amount_cny:r.actual_cny,lower_cny:r.actual_cny,upper_cny:r.actual_cny,
    status:r.actual_cny===null?'unpriced':r.unknown_units?'partial_estimate':'estimated',known_units:r.units-r.unknown_units,unknown_units:r.unknown_units,
    basis:'configured_model_discount',formula:'API 原价 × 用量 × 配置折扣',source_ids:[],details:{discount:r.discount,nominal_cny:r.nominal_cny}}));
  expenses.components=[...models,...gpu];expenses.model_billing=billing;
  expenses.selected_subtotal_cny=sum(expenses.components.map(c=>c.amount_cny));
  expenses.unpriced_components=expenses.components.filter(c=>c.amount_cny===null).map(c=>({id:c.id,label:c.label,reason:'缺少用量或费率'}));
  expenses.selected_lower_cny=expenses.selected_subtotal_cny;expenses.selected_upper_cny=expenses.selected_subtotal_cny;
  expenses.status=billing.unknown_units||expenses.unpriced_components.length?'partial_estimate':'estimate';
  expenses.version=billing.version;expenses.selected_basis=billing.basis;expenses.fx={...expenses.fx,USD_CNY:billing.config.usd_cny,source:'user_fixed_rate_20260928'};expenses.exclusions=[];
}

export function modelBillingCsv(billing){
  const quote=v=>'"'+String(v??'').replaceAll('"','""')+'"';
  return '\uFEFF'+[['模型名','用量 / tokens','名义价格 / CNY','折扣比率','实际价格 / CNY'],...billing.models.map(r=>[r.model,r.total_tokens,r.nominal_cny,r.discount,r.actual_cny])].map(row=>row.map(quote).join(',')).join('\n');
}
