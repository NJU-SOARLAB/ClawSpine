// A fact timestamp is an instant. Never infer a timezone from the viewer's host.
export function parseInstant(value){
  if(typeof value!=='string'||!/(?:Z|[+-]\d{2}:\d{2})$/.test(value))return NaN;
  return Date.parse(value);
}
export function displayTime(value){
  if(value===null||value===undefined||value==='')return '—';
  const epoch=parseInstant(value);
  return Number.isFinite(epoch)?new Date(epoch).toLocaleString('zh-CN',{hour12:false,timeZone:'Asia/Shanghai'})+' CST':'时间不可用';
}
