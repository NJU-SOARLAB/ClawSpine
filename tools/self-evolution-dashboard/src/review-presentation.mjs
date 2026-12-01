// Presentation only. Selected expense components are never repriced or allocated.
export const tokenComponentIds=new Set(['openai_subscription','bailian_generation','krill','embedding','unattributed']);
export function expensePartition(expenses={}){
 const token=(expenses.components||[]).filter(c=>tokenComponentIds.has(c.id)||c.id?.startsWith('model:'));
 const other=(expenses.components||[]).filter(c=>!tokenComponentIds.has(c.id)&&!c.id?.startsWith('model:'));
 const sum=rows=>rows.reduce((n,c)=>n+(typeof c.amount_cny==='number'&&Number.isFinite(c.amount_cny)?c.amount_cny:0),0);
 return {token,other,tokenTotal:sum(token),otherTotal:sum(other),hasTokenAmount:token.some(c=>typeof c.amount_cny==='number')};
}
export function fieldPresentation(row,field){
 const value=row?.[field];if(typeof value==='number'&&Number.isFinite(value))return {value,label:null};
 const semantic=row?.field_semantics?.[field];
 if(semantic){const reason=semantic.reason;if(reason==='not_applicable')return {value:null,label:'—',reason:'此服务不适用该字段'};return {value:null,label:reason==='cache_not_exposed'?'缓存未公开':field==='actual_calls_known'?'调用数未提供':'API 未返回',reason:'来源语义：'+reason};}
 const embedding=(row?.services||[]).some(s=>/embedding/i.test(s))||row?.provider==='bailian_embedding_workspace';
 if((field==='embedding_tokens'&&!embedding&&row?.services?.length)||(embedding&&['reasoning_tokens','cached_tokens','uncached_input_tokens','cache_write_tokens'].includes(field)))return {value:null,label:'—',reason:'此服务不适用该字段'};
 return {value:null,label:field==='actual_calls_known'?'调用数未提供':'API 未返回',reason:field==='actual_calls_known'?'累计会话用量不能反推调用次数':'原始 Usage 未提供此字段；不按零补齐'};
}
export function chartPartition(trends,section){
 if(!trends||section==='all')return trends;
 const sum=rows=>rows.some(c=>typeof c.amount_cny==='number')?rows.reduce((n,c)=>n+(typeof c.amount_cny==='number'?c.amount_cny:0),0):null;
 const grouped=rows=>{const token=rows.filter(c=>tokenComponentIds.has(c.id)||c.id?.startsWith('model:')),other=rows.filter(c=>!tokenComponentIds.has(c.id)&&!c.id?.startsWith('model:'));return section==='tokens'?token:[...(token.length?[{id:'token_total',label:'Token 总计',amount_cny:sum(token),status:token.some(c=>c.amount_cny==null)?'partial_estimate':'reference',basis:'含当前共享账户参考；未知部分未补零',source_ids:token.flatMap(c=>c.source_ids||[])}]:[]),...other];};
 const anchor=a=>({...a,components:grouped(a.components||[]),total_cny:section==='tokens'?sum((a.components||[]).filter(c=>tokenComponentIds.has(c.id)||c.id?.startsWith('model:'))):a.total_cny});
 const segments=grouped(trends.composition?.segments||[]),rawExcluded=(trends.composition?.excluded||[]).filter(c=>section!=='tokens'||tokenComponentIds.has(c.id)),tokenMissing=rawExcluded.filter(c=>tokenComponentIds.has(c.id)||c.id?.startsWith('model:'));const excluded=section==='resources'?[...(tokenMissing.length?[{id:'token_total_missing',label:'Token 未完整计价',reason:'部分用量缺少价格或来源绑定；完整原因见计量与数据来源',unknown_units:tokenMissing.reduce((n,c)=>n+(c.unknown_units||0),0)}]:[]),...rawExcluded.filter(c=>!tokenComponentIds.has(c.id)&&!c.id?.startsWith('model:'))]:rawExcluded;
 return {...trends,cost:{...trends.cost,anchors:(trends.cost?.anchors||[]).map(anchor),latest_anchor:trends.cost?.latest_anchor?anchor(trends.cost.latest_anchor):null},composition:{...trends.composition,segments,excluded,subtotal_cny:section==='tokens'?sum(segments):trends.composition?.subtotal_cny,known_components:segments.filter(c=>c.amount_cny!=null).length,total_components:segments.length}};
}
