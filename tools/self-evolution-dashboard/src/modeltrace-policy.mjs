/** Operator-selected per-model probabilistic acceptance; original predictions stay intact. */
export function modeltraceMatch(result,claimed,policy){
 const models=policy?.accepted_models,threshold=policy?.min_probability;
 if(!Array.isArray(models)||!models.includes(claimed)||!Number.isFinite(threshold)||threshold<0||threshold>1)return null;
 const scores=new Map((result?.results||[]).filter(r=>typeof r.model==='string'&&Number.isFinite(r.probability)&&r.probability>=0&&r.probability<=1).map(r=>[r.model,r.probability]));
 const covered=models.filter(m=>scores.has(m));
 if(!covered.length||!(result?.used_outputs>0))return {status:'UNKNOWN',accepted_models:models,threshold,probability:null};
 const best=covered.reduce((a,b)=>scores.get(a)>=scores.get(b)?a:b);
 const probability=scores.get(best);
 return {status:probability>=threshold?'VERIFIED':'SUSPECT',accepted_models:models,threshold,probability,matched_model:best,prediction:result.prediction||null};
}
