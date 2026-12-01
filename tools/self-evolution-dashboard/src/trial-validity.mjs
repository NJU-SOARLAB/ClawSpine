export const trialUnitKey=attempt=>[attempt.model,attempt.candidate_id,attempt.suite,attempt.split,attempt.episode_id].join('|');

// Shared by metric projection and worker receipt summaries. A terminal receipt
// alone is insufficient, and competing valid attempts never select the win.
export function resolveScoredAttempts(attempts){
  const units=new Map();
  for(const attempt of attempts){const key=trialUnitKey(attempt);if(!units.has(key))units.set(key,[]);units.get(key).push(attempt);}
  const scored=[];let conflicts=0;
  for(const group of units.values()){
    const valid=group.filter(a=>a.admitted===true&&a.finished===true&&a.scored===true&&['completed','timed_out'].includes(a.status)&&typeof a.success==='boolean'&&(a.status!=='timed_out'||a.success===false));
    if(valid.length===1)scored.push(valid[0]);else if(valid.length>1)conflicts++;
  }
  return {units,scored,conflicts};
}
