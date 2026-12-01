/** Strict bounded query contract; raw usage, conversations and paths are never query dimensions. */
export class ExpenseTrendQueryError extends Error {
  constructor(message,status=400){super(message);this.status=status;}
}
export function parseExpenseTrendQuery(search,snapshot){
  const params=search instanceof URLSearchParams?search:new URLSearchParams(search);
  const allowed=new Set(['snapshot_id','bucket_minutes','window','provider','model']);
  for(const key of params.keys()){
    if(!allowed.has(key)||params.getAll(key).length!==1)throw new ExpenseTrendQueryError('Unknown or repeated chart filter');
  }
  const requested=params.get('snapshot_id');
  if(requested&&requested!==snapshot?.snapshot_id)throw new ExpenseTrendQueryError('Snapshot advanced; refresh the Dashboard snapshot before requesting charts',409);
  const bucket=params.get('bucket_minutes')||'15',window=params.get('window')||'6h';
  if(!['5','15','60','adaptive'].includes(bucket))throw new ExpenseTrendQueryError('bucket_minutes must be 5, 15, 60 or adaptive');
  if(!['1h','6h','24h','all'].includes(window))throw new ExpenseTrendQueryError('window must be 1h, 6h, 24h or all');
  const dimension=(key)=>{
    const value=params.get(key)||'all';
    if(value.length>160||/[\x00-\x1f\x7f]/.test(value))throw new ExpenseTrendQueryError('Invalid chart dimension');
    const known=new Set((snapshot?.usage?.by_model_provider||[]).map(row=>String(row[key]||'unknown')));
    if(value!=='all'&&!known.has(value))throw new ExpenseTrendQueryError('Unknown '+key+' filter');
    return value;
  };
  return {bucketMinutes:bucket==='adaptive'?'adaptive':Number(bucket),window,provider:dimension('provider'),model:dimension('model')};
}
