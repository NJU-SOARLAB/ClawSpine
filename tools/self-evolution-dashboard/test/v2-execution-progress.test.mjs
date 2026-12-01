import test from 'node:test';import assert from 'node:assert/strict';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
test('finished run preserves eight stages and incomplete development rather than claiming end-to-end success',()=>{
 const snapshot={run:{status:'finished'},candidates:[{id:'seed',status:'active'},{id:'child',parent_id:'seed',status:'active'}],results:[{candidate_id:'seed',split:'dev',planned:2,valid:2},{candidate_id:'seed',split:'selection',planned:2,valid:2},{candidate_id:'child',split:'dev',planned:2,valid:1}],smoke_checks:[{scope:'r/q',state:'passed'}],comparisons:[{candidate_id:'child',planned_pairs:2,valid_pairs:0}],tasks:[]};
 const p=v2ExecutionProgress(snapshot,{search:{scopes:{'r/q':{selection:{baseline_id:'seed'}}}}});
 assert.equal(p.milestones.length,8);assert.equal(p.milestones.find(s=>s.id==='baseline').state,'completed');assert.equal(p.milestones.find(s=>s.id==='evolution').state,'partial');assert.equal(p.milestones.find(s=>s.id==='holdout').state,'not_configured');assert.equal(p.full_iteration_complete,false);assert.equal(p.stage_id,'final-report');
 assert.equal(p.workflow.run_finished,true);assert.deepEqual(p.workflow.current_node_ids,[]);
});

test('selection activity is distinct from DEV and finished status alone does not complete reports',()=>{
 const config={search:{scopes:{'r/q':{model:'q',episodes:[{episode_id:'d'}],selection:{baseline_id:'seed',episodes:[{episode_id:'s'}]}}}}};
 const snapshot={run:{status:'ready'},candidates:[{id:'seed',status:'active'},{id:'child',parent_id:'seed',status:'active'}],
  results:[{candidate_id:'seed',scope:'r/q',model:'q',split:'dev',planned:1,valid:1},{candidate_id:'seed',scope:'r/q',model:'q',split:'selection',planned:1,valid:1},{candidate_id:'child',split:'dev',planned:1,valid:1}],
  smoke_checks:[{scope:'r/q',state:'passed'}],comparisons:[{candidate_id:'child',planned_pairs:1,valid_pairs:0}],
  tasks:[{id:'sel',candidate_id:'child',kind:'evaluate',state:'running'}],dashboard:{task_specs:[{id:'sel',split:'selection'}]}};
 let p=v2ExecutionProgress(snapshot,config);assert.equal(p.stage_id,'selection');
 assert.deepEqual(p.milestones.find(m=>m.id==='evolution').task_ids,[]);
 assert.deepEqual(p.milestones.find(m=>m.id==='selection').task_ids,['sel']);
 snapshot.run.status='finished';snapshot.tasks[0].state='done';p=v2ExecutionProgress(snapshot,config);
 assert.equal(p.milestones.find(m=>m.id==='final-report').done,0);
 snapshot.dashboard.report_delivery={completed:true};p=v2ExecutionProgress(snapshot,config);
 assert.equal(p.milestones.find(m=>m.id==='final-report').done,1);
});

test('resource and data preflight precedes outer smoke and preserves all original stages',()=>{
 const config={search:{scopes:{a:{preflight:{executor:{kind:'command'}}},b:{preflight:{enabled:false}}}}};
 const snapshot={run:{status:'ready'},tasks:[{id:'p',kind:'preflight',state:'running'}],resource_preflight:{checks:[{task_id:'p',scope:'a',state:'running',checks:{dataset:{status:'running',details:'manifest'}}}]}};
 let progress=v2ExecutionProgress(snapshot,config);
 assert.equal(progress.stage_id,'resource-preflight');assert.equal(progress.milestones[0].planned,1);
 assert.deepEqual(progress.milestones.map(m=>m.id),['resource-preflight','preflight','baseline','evolution','selection','compression','holdout','final-report']);
 assert.equal(progress.milestones[0].checks[0].checks.dataset.details,'manifest');
 snapshot.tasks[0].state='done';snapshot.resource_preflight.checks[0].state='passed';
 progress=v2ExecutionProgress(snapshot,config);
 assert.equal(progress.milestones[0].state,'completed');assert.equal(progress.stage_id,'waiting');assert.deepEqual(progress.workflow.current_node_ids,[]);
 assert.equal(progress.milestones[1].done,0);
});

test('failed current scope is blocked and historical fingerprints do not block a new pass',()=>{
 const config={search:{scopes:{a:{preflight:{executor:{kind:'command'}}},b:{preflight:{executor:{kind:'command'}}}}}};
 const snapshot={tasks:[{id:'old',kind:'preflight',state:'unavailable'},{id:'a',kind:'preflight',state:'done'},{id:'b',kind:'preflight',state:'unavailable'}],resource_preflight:{checks:[{task_id:'a',scope:'a',state:'passed'},{task_id:'b',scope:'b',state:'failed'}]}};
 let stage=v2ExecutionProgress(snapshot,config).milestones[0];assert.equal(stage.state,'blocked');assert.equal(stage.done,1);assert.equal(stage.planned,2);
 snapshot.tasks[2].state='done';snapshot.resource_preflight.checks[1].state='passed';
 stage=v2ExecutionProgress(snapshot,config).milestones[0];assert.equal(stage.state,'completed');assert.deepEqual(stage.task_ids,['a','b']);
 assert.equal(v2ExecutionProgress({},{}).milestones[0].state,'not_configured');
 assert.equal(v2ExecutionProgress({},{search:{scopes:{empty:{preflight:{}}}}}).milestones[0].state,'not_configured');
});

const workflowFixture=()=>({
 config:{search:{scopes:{'r/q':{model:'q',selection:{baseline_id:'seed'}}}}},
 snapshot:{run:{status:'ready'},candidates:[{id:'seed',scope:'r/q',status:'active'},{id:'old',parent_id:'seed',scope:'r/q',status:'retired'},{id:'new',parent_id:'seed',scope:'r/q',status:'active'}],
  results:[{candidate_id:'seed',split:'dev',planned:2,valid:2},{candidate_id:'seed',split:'selection',planned:2,valid:2}],
  tasks:[{id:'base-smoke',candidate_id:'seed',scope:'r/q',kind:'smoke',state:'done'},
   {id:'old-smoke',candidate_id:'old',scope:'r/q',kind:'smoke',state:'unavailable'},
   {id:'new-smoke',candidate_id:'new',scope:'r/q',kind:'smoke',state:'running'}],
  smoke_checks:[{task_id:'base-smoke',candidate_id:'seed',scope:'r/q',model:'q',state:'passed',verdict:'pass',updated_at:'2026-09-25'},
   {task_id:'old-smoke',candidate_id:'old',scope:'r/q',model:'q',state:'failed',verdict:'fail',updated_at:'2026-09-26'},
   {task_id:'new-smoke',candidate_id:'new',scope:'r/q',model:'q',state:'running',updated_at:'2026-09-27'}],
  phase_readiness:{checks:[{task_id:'new-smoke',scope:'r/q',model:'q',state:'running'}]}}
});

test('initial smoke keeps its exact baseline pass while candidate smoke iterates in a loop',()=>{
 const {snapshot,config}=workflowFixture();const p=v2ExecutionProgress(snapshot,config);
 const initial=p.workflow.nodes.find(n=>n.id==='initial-smoke'),candidate=p.workflow.nodes.find(n=>n.id==='candidate-smoke');
 assert.equal(initial.state,'completed');assert.equal(initial.done,1);assert.deepEqual(initial.task_ids,['base-smoke']);
 assert.equal(p.milestones.find(m=>m.id==='preflight').done,1);
 assert.equal(candidate.state,'current');assert.deepEqual(candidate.task_ids,['old-smoke','new-smoke']);
 assert.deepEqual(candidate.historical_failed_candidates,['old']);
 assert.deepEqual(p.workflow.current_node_ids,['candidate-smoke']);assert.equal(p.stage_id,'evolution');
 assert.ok(p.workflow.edges.some(e=>e.from==='decision'&&e.to==='hypothesis'&&e.kind==='loop'));
 assert.deepEqual(p.workflow.nodes.filter(n=>n.group==='setup').map(n=>n.id),['resource-preflight','initial-smoke','baseline']);
 assert.equal(p.milestones.length,8);
});

test('baseline revision binds the specified smoke receipt and cannot borrow another candidate or model pass',()=>{
 const {snapshot,config}=workflowFixture();
 config.search.scopes['r/q'].selection={baseline_id:'fixed',baseline_revision:{original_id:'seed',current_id:'fixed',superseded_ids:['seed'],smoke_task_id:'fixed-smoke'}};
 snapshot.candidates.push({id:'fixed',parent_id:'seed',scope:'r/q',status:'active'});
 snapshot.tasks.push({id:'fixed-smoke',candidate_id:'fixed',scope:'r/q',kind:'smoke',state:'done'});
 snapshot.smoke_checks.push({task_id:'wrong-task',candidate_id:'fixed',scope:'r/q',model:'q',state:'passed',verdict:'pass'},
  {task_id:'fixed-smoke',candidate_id:'fixed',scope:'r/q',model:'different',state:'passed',verdict:'pass'});
 let p=v2ExecutionProgress(snapshot,config);assert.equal(p.milestones.find(n=>n.id==='preflight').done,0);
 snapshot.smoke_checks.push({task_id:'fixed-smoke',candidate_id:'fixed',scope:'r/q',model:'q',state:'passed',verdict:'pass'});
 p=v2ExecutionProgress(snapshot,config);assert.equal(p.milestones.find(n=>n.id==='preflight').done,1);
 assert.equal(p.workflow.baseline_bindings[0].candidate_id,'fixed');
 assert.deepEqual(p.workflow.nodes.find(n=>n.id==='initial-smoke').task_ids,['fixed-smoke']);
 assert.ok(!p.workflow.nodes.find(n=>n.id==='candidate-smoke').task_ids.includes('fixed-smoke'));
});

test('blocked controller overrides the current indicator without rewriting recorded running work',()=>{
 const {snapshot,config}=workflowFixture();snapshot.native_controller={status:'blocked',last_error:{code:'PROVIDER_BLOCK'},active_turn_task_id:null};
 const p=v2ExecutionProgress(snapshot,config),candidate=p.workflow.nodes.find(n=>n.id==='candidate-smoke');
 assert.equal(p.workflow.state,'blocked');assert.equal(p.workflow.controller.blocked,true);
 assert.equal(candidate.state,'blocked');assert.equal(candidate.recorded_state,'current');
 assert.deepEqual(candidate.running_task_ids,['new-smoke']);assert.match(candidate.detail,/登记.*任务状态保留/);
 assert.equal(snapshot.tasks.at(-1).state,'running');assert.equal(p.workflow.nodes.find(n=>n.id==='initial-smoke').state,'completed');
});

test('past rejected candidates do not block continuing DEV and root task specs identify the split',()=>{
 const {snapshot,config}=workflowFixture();snapshot.tasks.at(-1).state='done';snapshot.smoke_checks.at(-1).state='passed';snapshot.smoke_checks.at(-1).verdict='pass';
 snapshot.tasks.push({id:'new-dev',candidate_id:'new',scope:'r/q',kind:'evaluate',state:'running'});
 snapshot.task_specs=[{id:'new-dev',split:'dev'}];snapshot.results.push({candidate_id:'new',split:'dev',planned:2,valid:1});
 const p=v2ExecutionProgress(snapshot,config);assert.deepEqual(p.workflow.current_node_ids,['dev']);
 assert.equal(p.workflow.nodes.find(n=>n.id==='candidate-smoke').state,'ended_with_gaps');
 assert.equal(p.workflow.nodes.find(n=>n.id==='dev').state,'current');
 assert.deepEqual(p.milestones.find(n=>n.id==='evolution').task_ids,['new-dev']);
});

test('optional branches require configuration or actual tasks and decision counts actual analysis receipts',()=>{
 const {snapshot,config}=workflowFixture();
 snapshot.tasks.push({id:'candidate-analysis',kind:'analysis',candidate_id:'old',state:'done'},
  {id:'unrelated-analysis',kind:'analysis',state:'done'});
 snapshot.comparisons=[{candidate_id:'new',planned_pairs:2,valid_pairs:2,complete:true,promotion:false}];
 let p=v2ExecutionProgress(snapshot,config);
 for(const id of ['ablation','freeze','holdout'])assert.equal(p.workflow.nodes.find(n=>n.id===id).state,'not_configured');
 const decision=p.workflow.nodes.find(n=>n.id==='decision');assert.equal(decision.done,1);assert.equal(decision.planned,1);assert.deepEqual(decision.task_ids,['candidate-analysis']);
 assert.equal(p.workflow.nodes.find(n=>n.id==='final-report').done,0);
 config.ablation={enabled:true};config.freeze={enabled:false};
 snapshot.tasks.push({id:'ablation',kind:'ablation',candidate_id:'new',state:'running'});
 p=v2ExecutionProgress(snapshot,config);assert.equal(p.workflow.nodes.find(n=>n.id==='ablation').state,'current');
 assert.equal(p.workflow.nodes.find(n=>n.id==='freeze').state,'not_configured');
 assert.equal(p.workflow.edges.find(e=>e.to==='ablation').configured,true);
});

test('queued candidate work remains waiting and does not invent a new hypothesis activity',()=>{
 const {snapshot,config}=workflowFixture();snapshot.tasks.at(-1).state='ready';snapshot.smoke_checks.at(-1).state='pending';
 const p=v2ExecutionProgress(snapshot,config),node=p.workflow.nodes.find(n=>n.id==='candidate-smoke');
 assert.deepEqual(p.workflow.current_node_ids,[]);assert.deepEqual(p.workflow.pending_node_ids,['candidate-smoke']);assert.equal(p.workflow.state,'waiting');assert.equal(node.state,'waiting');
 assert.deepEqual(node.current_candidate_ids,['new']);assert.deepEqual(node.running_task_ids,[]);
});

test('candidate and explicit decision analysis never activates the final report',()=>{
 for(const identity of [{candidate_id:'new'},{candidate_id:'old'},{stage:'decision'},{phase:'decision'}]){
  const {snapshot,config}=workflowFixture();snapshot.tasks.at(-1).state='done';
  snapshot.tasks.push({id:'review',kind:'analysis',state:'running',...identity});
  const p=v2ExecutionProgress(snapshot,config);
  assert.deepEqual(p.workflow.current_node_ids,['decision']);
  assert.deepEqual(p.workflow.nodes.find(n=>n.id==='decision').task_ids,['review']);
  assert.equal(p.workflow.nodes.find(n=>n.id==='final-report').state,'planned');
  assert.deepEqual(p.milestones.find(n=>n.id==='final-report').task_ids,[]);
 }
 const {snapshot,config}=workflowFixture();snapshot.tasks.at(-1).state='done';
 snapshot.tasks.push({id:'report',kind:'report',state:'running'},{id:'global-analysis',kind:'analysis',state:'done'});
 const p=v2ExecutionProgress(snapshot,config);
 assert.deepEqual(p.workflow.current_node_ids,['final-report']);
 assert.deepEqual(p.milestones.find(n=>n.id==='final-report').task_ids,['report','global-analysis']);
});

test('scoped optional settings and actual task evidence agree in graph and milestone',()=>{
 for(const kind of ['ablation','freeze']){
  const {snapshot,config}=workflowFixture();config.search.scopes['r/q'][kind]={enabled:true};
  let p=v2ExecutionProgress(snapshot,config);
  assert.equal(p.workflow.nodes.find(n=>n.id===kind).state,'planned');
  assert.equal(p.milestones.find(n=>n.id==='compression').state,'planned');
  config.search.scopes['r/q'][kind].enabled=false;
  p=v2ExecutionProgress(snapshot,config);
  assert.equal(p.workflow.nodes.find(n=>n.id===kind).state,'not_configured');
  assert.equal(p.milestones.find(n=>n.id==='compression').state,'not_configured');
  snapshot.tasks.push({id:'actual',kind,state:'done'});
  p=v2ExecutionProgress(snapshot,config);
  assert.equal(p.workflow.nodes.find(n=>n.id===kind).state,'completed');
  assert.equal(p.milestones.find(n=>n.id==='compression').state,'completed');
 }
});
