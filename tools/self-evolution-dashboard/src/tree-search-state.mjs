const count=value=>Number.isFinite(value)&&value>=0?value:null;
const total=rows=>rows.some(row=>count(row.gpus)===null)?null:rows.reduce((sum,row)=>sum+row.gpus,0);
/** Scheduler allocations and infrastructure episode slots are different units. */
export function resourceCapacity(snapshot={}){
 const workers=snapshot.workers||[],policy=snapshot.resource_policy||{},infra=snapshot.infra||{};
 const running=workers.filter(w=>w.status==='RUNNING'&&w.scheduler_allocation_released!==true);
 const queued=workers.filter(w=>['PENDING','SUBMITTED','QUEUED','CREATED','INITIALIZING'].includes(w.status)&&w.scheduler_allocation_released!==true);
 const unknown=workers.filter(w=>!w.terminal&&w.scheduler_allocation_released!==true&&!running.includes(w)&&!queued.includes(w));
 const registry=snapshot.resources?.registry_status==='connected';
 const allocated=Object.hasOwn(infra,'allocated_gpus')?count(infra.allocated_gpus):count(policy.allocated_gpus)??(registry?total(running):null);
 const pending=Object.hasOwn(infra,'pending_gpus')?count(infra.pending_gpus):count(policy.pending_gpus)??(registry?total(queued):null);
 const ceiling=count(policy.max_gpus)??count(snapshot.run?.limits?.max_concurrent_gpus);
 return {ceiling,allocated,pending,unknown:registry?total(unknown):null,
  shrinking:ceiling!==null&&allocated!==null&&allocated>ceiling,
  activeEpisodes:count(infra.active_episodes),internalQueued:count(infra.queued),
  providers:infra.providers||{},maxActiveEpisodes:count(infra.max_active_episodes)};
}

export function treeSearchSummary(tree={}){
 const frontier=Array.isArray(tree.frontier)?tree.frontier:[];
 const proposals=Array.isArray(tree.proposals)?tree.proposals:[];
 return {enabled:tree.enabled===true,stopped:['finished','completed','stopped','cancelled'].includes(tree.run_status),champion:tree.champion_id||null,frontier,proposals,
  waiting:proposals.filter(p=>['proposed','accepted','ready','queued','planned'].includes(p.state)).length,
  blocked:proposals.filter(p=>['blocked','waiting_external'].includes(p.state)).length};
}
