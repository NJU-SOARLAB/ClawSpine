// Display only: input values remain raw token counts in all data and exports.
export function tokenMillions(value, suffix=true){
  if(value===null||value===undefined||value===''||!Number.isFinite(Number(value)))return '未知';
  const m=Number(value)/1e6;
  const text=m===0?'0':Math.abs(m)<.001?(m<0?'>−0.001':'<0.001'):m.toLocaleString('zh-CN',{maximumFractionDigits:3});
  return text+(suffix?' M':'');
}
