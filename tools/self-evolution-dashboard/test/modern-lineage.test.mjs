import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EvolutionSources} from '../src/evolution-sources.mjs';
import {buildModernLineage,sha256,digest} from '../src/modern-lineage.mjs';
import {buildEvolution,hypothesisRecords} from '../src/evolution-projection.mjs';
import {lineageView,buildForest,layoutForest} from '../src/lineage-tree.mjs';
const basePrompt='GENERIC NAVIGATION FEEDBACK. '.repeat(12),hidden='SECRET_GOAL_DO_NOT_PUBLISH';
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'modern-lineage-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));const run={run_id:path.basename(root),t0:'2026-09-18T00:00:00Z',stage_id:'evolution',baseline_candidate_id:'B0',models:['deepseek-v4.1-flash']};return {root,run,sources:new EvolutionSources(root)};}
function cohort(f,name,{time='2026-09-19T01:00:00Z',prompt=basePrompt+'NEW FEEDBACK',runtime=1,memory='mem',pairs=2,partial=true,invalidControl=false,promote=false,future=undefined}={}){
 const dir=`control/habitat/${name}`,local=`private/habitat/${name}`,namespace=`/remote/${name}-uuid`,files=[];fs.mkdirSync(path.join(f.root,dir),{recursive:true});fs.mkdirSync(path.join(f.root,local),{recursive:true});
 const write=(name,data,privateFile=true)=>{const bytes=Buffer.from(typeof data==='string'?data:JSON.stringify(data)),rel=`${privateFile?local:dir}/${name}`;fs.writeFileSync(path.join(f.root,rel),bytes);const ref={path:`${namespace}/${name}`,sha256:sha256(bytes)};if(privateFile)files.push({local:rel,remote:ref.path,sha256:ref.sha256});return ref;};
 const native=write('native-tree.json',{files:{'module.js':sha256('code'+runtime)}}),mem=write('memory-tree.json',{files:{'memory.py':sha256(memory)}}),deps=write('dependencies.json',{files:[{path:namespace+'/dep.bin',sha256:sha256('dep')}]});
 const prompts=[write('control.md',basePrompt),write('candidate.md',prompt)],rows=[],live=[];
 for(let i=0;i<pairs*2;i++){
  const pair=Math.floor(i/2),arm=i%2,root='/tmp/instance-'+name+i,trees={INTEGRATED_SOURCE:{manifest:native,root:root+'/native'},MEMORY_SOURCE:{manifest:mem,root:root+'/memory'}},deployment={source_trees:trees,files:{NODE:{path:'/node',sha256:sha256('node')}}};
  const rt=write(`runtime-${i}.json`,{deployment,condition_id:name,source_overlay_sha256:sha256('code'+runtime),dependency_inventory_sha256:deps.sha256,runtime, ...(future===undefined?{}:{future_condition:future})});
  const candidate_id=name+'-'+i,trial_id=name+'-trial-'+i,unit_id='task-'+pair,condition=arm?'candidate':'reference';
  const c=write(`candidate-${i}.private.json`,{candidate_id,parent_candidate_id:'TEMPLATE-NOT-PARENT',deployment,condition:{version:'local-v1'},files:[{role:'prompt',...prompts[arm]},{role:'runtime',...rt},{role:'dependency_manifest',...deps},{role:'evaluator',path:'/external/eval.py',sha256:sha256('evaluator')}]});
  const configuration=write(`trial-${i}.private.json`,{candidate_id,trial_id,unit_id,model:f.run.models[0],cohort:'dev',suite:'r2r_ce',actor_uid:61000+i,reason:hidden,bindings:{candidate:c},runtime:{env_config:{sha256:sha256(unit_id)},max_primitive_steps:500},wall_seconds:600});
  rows.push({attempt:candidate_id,trial_id,unit_id,pair,model:f.run.models[0],condition,configuration,root});
  const valid=!(partial&&pair===1&&arm===1)&&!(invalidControl&&arm===0);
  live.push({trial_id,unit_id,pair,model:f.run.models[0],condition,admitted:valid,released:true,model_binding_verified:valid,prompt_wire_verified:valid,receipt_present:true,receipt_status:valid?'completed':'infra_failure',body_metrics:valid?{success:1,spl:arm?.582567:.325152}:null,error:hidden});
 }
 const freeze={cohort_id:name,namespace,rows,files};write('freeze.json',freeze,false);write('execution-freeze.json',freeze,false);
 write('hypothesis.json',{at:time,cohort_id:name,planned:rows.length,hypothesis:hidden},false);
 const comp={at:time,rows:live,valid_rows:live.map(r=>r.admitted),pairs:Array.from({length:pairs},(_,pair)=>({pair,unit_id:'task-'+pair,model:f.run.models[0],comparable:!(partial&&pair===1)&&!invalidControl,difference:{success:0,spl:.582567-.325152}})),promotion:false};
 write('live-native.json',{at:time,cohort_id:name,rows:live},false);write('live-comparison.json',comp,false);write('decision.json',{at:time,promotion:promote,candidate_id:name+'-1',candidate_decision:promote?'PROMOTED':'NOT_PROMOTED',outcome_summary:hidden},false);
 return {dir,rows,files,freeze,live,comp,write};
}
const project=f=>buildModernLineage(f.sources.read(f.run),[{candidate_id:'B0'}],f.run);

test('modern schemas, template separation, immutable input, partial matched local lead and privacy',t=>{
 const f=fixture(t),c=cohort(f,'generic-a48');const before=new Map(c.files.map(x=>[x.local,sha256(fs.readFileSync(path.join(f.root,x.local)))]));const m=project(f);
 assert.equal(m.counts.versions,2);assert.equal(m.counts.planned_rows,4);assert.equal(m.counts.verified_rows,4);assert.equal(m.local_leads.length,1);assert.equal(m.promotions.length,0);assert.equal(m.official_incumbent,'B0');
 const l=m.local_leads[0];assert.equal(l.complete_pairs,1);assert.equal(l.planned_pairs,2);assert.equal(l.valid_rows,3);assert.equal(l.delta,.582567-.325152);
 for(const v of m.versions){assert.equal(v.parent_candidate_id,null);assert.deepEqual(v.template_parent_candidate_ids,['TEMPLATE-NOT-PARENT']);assert.equal(v.trials.length,2);}
 assert(!JSON.stringify(m).includes(hidden));assert(!JSON.stringify(m).includes(basePrompt));assert(!JSON.stringify(m).includes('/remote/'));assert(!JSON.stringify(m).includes('private/habitat'));
 for(const [rel,hash] of before)assert.equal(sha256(fs.readFileSync(path.join(f.root,rel))),hash);
 const facts=f.sources.read(f.run);assert.equal(hypothesisRecords(facts,[]).length,1);assert(!JSON.stringify(buildEvolution({run:f.run,events:[],candidates:[],facts})).includes(hidden));
});

test('automatic next cohort discovery, receipt refresh and exact repeated deployment aggregation',t=>{
 const f=fixture(t);cohort(f,'arbitrary-a49');const first=project(f);cohort(f,'future-a999',{time:'2026-09-19T02:00:00Z',pairs:1,partial:false});f.sources.lastScan=0;const next=project(f);
 assert.equal(next.latest_cohort.id,'future-a999');assert.equal(next.counts.versions,first.counts.versions);assert.equal(next.counts.planned_rows,6);assert(next.versions.every(v=>v.cohort_ids.length===2));
 const p=path.join(f.root,'control/habitat/future-a999/live-native.json'),d=JSON.parse(fs.readFileSync(p));d.at='2026-09-19T03:00:00Z';fs.writeFileSync(p,JSON.stringify(d));assert.equal(project(f).freshness.source_at,d.at);
});

test('different prompt, memory, runtime and unknown future runtime fields never silently merge',t=>{
 const f=fixture(t);cohort(f,'initial',{pairs:1});cohort(f,'changed-runtime',{runtime:2,pairs:1,time:'2026-09-19T02:00:00Z'});cohort(f,'changed-memory',{memory:'other',pairs:1,time:'2026-09-19T03:00:00Z'});cohort(f,'future-field',{future:'new-condition',pairs:1,time:'2026-09-19T04:00:00Z'});const m=project(f);
 assert.equal(m.counts.versions,8);assert(m.edges.some(e=>e.kind==='exact_reuse'&&e.component==='prompt'));assert(m.edges.filter(e=>e.kind==='exact_reuse').every(e=>e.mutation_generation===false));
});

test('verified full-byte prompt extension adds component relation, template and names add none',t=>{
 const f=fixture(t);cohort(f,'source',{prompt:basePrompt+'FIRST',pairs:1,time:'2026-09-19T01:00:00Z'});cohort(f,'extension',{prompt:basePrompt+'FIRST'+' SECOND',pairs:1,time:'2026-09-19T02:00:00Z'});cohort(f,'similar-name',{prompt:'UNRELATED TEXT'.repeat(30),pairs:1,time:'2026-09-19T03:00:00Z'});const m=project(f);
 assert(m.edges.some(e=>e.kind==='verified_extension'&&e.evidence.added_bytes===7));assert(!m.edges.some(e=>e.from==='TEMPLATE-NOT-PARENT'));assert(!m.edges.some(e=>e.component==='prompt'&&m.versions.find(v=>v.candidate_id===e.to)?.prompt_hash===sha256('UNRELATED TEXT'.repeat(30))));
});

test('failed control, partial and mismatched task/runtime, invalid flags and duplicate receipts never establish local lead',t=>{
 const scenarios=[c=>{c.comp.rows[0].admitted=false;},c=>{c.comp.valid_rows[0]=false;},c=>{c.comp.pairs[0].comparable=false;},c=>{c.comp.rows.push(c.comp.rows[0]);},c=>{c.comp.rows[1].unit_id='other-task';},c=>{c.comp.rows[0].receipt_status='model_incomplete';},c=>{c.comp.pairs[0].difference.spl=.9;}];
 for(let i=0;i<scenarios.length;i++){const f=fixture(t),c=cohort(f,'case'+i,{pairs:1,partial:false});scenarios[i](c);c.write('live-comparison.json',c.comp,false);assert.equal(project(f).local_leads.length,0,`case ${i}`);}
 const f=fixture(t);cohort(f,'failed-control',{invalidControl:true,pairs:1});assert.equal(project(f).local_leads.length,0);
});

test('explicit identity-bound promotion only; promoted chain highlights sources without promoting them',t=>{
 const f=fixture(t);cohort(f,'parent',{pairs:1});const c=cohort(f,'promoted',{prompt:basePrompt+'NEW FEEDBACK PLUS',time:'2026-09-19T02:00:00Z',pairs:1,promote:true});const m=project(f);assert.equal(m.promotions.length,1);assert.equal(m.versions.filter(v=>v.formal_promotion).length,1);
 const view=lineageView([{candidate_id:'B0'},...m.versions],m,{incumbent:m.official_incumbent});assert.equal(view.roles.get(m.official_incumbent),'promoted');assert([...view.roles.values()].includes('inherited'));
 c.write('decision.json',{at:'2026-09-19T03:00:00Z',promotion:true},false);assert.equal(project(f).promotions.length,0);
});

test('missing configs, tampered bytes, symlink escape and missing freeze preserve row identity without claims',t=>{
 for(const mode of ['missing','tampered','symlink','no-freeze']){const f=fixture(t),c=cohort(f,'case',{pairs:1});
  if(mode==='missing')fs.unlinkSync(path.join(f.root,'private/habitat/case/candidate-1.private.json'));
  if(mode==='tampered')fs.appendFileSync(path.join(f.root,'private/habitat/case/candidate.md'),'changed');
  if(mode==='symlink'){const p=path.join(f.root,'private/habitat/case/candidate.md');fs.unlinkSync(p);fs.symlinkSync('/etc/passwd',p);}
  if(mode==='no-freeze'){fs.unlinkSync(path.join(f.root,c.dir,'freeze.json'));fs.unlinkSync(path.join(f.root,c.dir,'execution-freeze.json'));}
  const m=project(f);assert.equal(m.counts.planned_rows,2);assert(m.versions.some(v=>v.binding_status==='missing'));assert.equal(m.local_leads.length,0);assert.equal(m.freshness.coverage,'partial_frozen_bindings');
 }
});

test('cycles, missing parents and frontend focus preserve full graph and readable selection',()=>{
 const candidates=[{candidate_id:'B0',cohort:'local_frozen_baseline'},{candidate_id:'A',parent_candidate_id:'B'},{candidate_id:'B',parent_candidate_id:'A'},{candidate_id:'C',parent_candidate_id:'missing'}];const forest=buildForest(candidates),before=JSON.stringify(candidates),layout=layoutForest(forest,{expanded:true,diagnostics:true});assert(layout.omitted.length>0);assert(forest.nodes.some(n=>n.warnings.some(w=>w.includes('缺失'))));assert.equal(JSON.stringify(candidates),before);
 const m={counts:{versions:2},latest_cohort:{version_ids:['A','B']},local_leads:[{candidate_id:'A',baseline_id:'B0'}],promotions:[]};const view=lineageView(candidates,m,{selected:'B',mode:'leading',incumbent:'B0'});assert.equal(view.selected,'B');assert(view.forest.nodes.some(n=>n.id==='B'));assert.equal(view.all.nodes.length,4);assert.equal(view.roles.get('A'),'local-lead');assert.equal(lineageView(candidates,m,{mode:'all'}).forest.nodes.length,4);
});

test('hypothesis-only next cohort keeps declared denominator and missing-source status without fabricating rows',t=>{
 const f=fixture(t),dir=path.join(f.root,'control/habitat/future-preparing');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'hypothesis.json'),JSON.stringify({at:'2026-09-19T04:00:00Z',cohort_id:'future-preparing',planned:4}));const m=project(f);assert.equal(m.latest_cohort.id,'future-preparing');assert.equal(m.latest_cohort.planned,4);assert.equal(m.counts.versions,0);assert.equal(m.counts.unmaterialized_rows,4);assert.equal(m.freshness.coverage,'partial_frozen_bindings');assert(m.latest_cohort.missing_sources.includes('freeze'));
});

test('newer conflicting public receipt and cohort binding mismatch cannot preserve old local lead',t=>{
 const f=fixture(t),c=cohort(f,'inconsistent',{pairs:1,partial:false});c.write('live-native.json',{at:'2026-09-19T02:00:00Z',cohort_id:'inconsistent',rows:c.live.map((r,i)=>i?{...r,admitted:false}:r)},false);assert.equal(project(f).local_leads.length,0);
 c.write('live-native.json',{at:'2026-09-19T02:00:00Z',cohort_id:'another-cohort',rows:c.live},false);assert.equal(project(f).local_leads.length,0);assert(project(f).latest_cohort.binding_issues.length);
});

test('frozen row without optional condition still displays failed public execution status',t=>{
 const f=fixture(t),c=cohort(f,'minimal-row',{pairs:1,invalidControl:true});for(const row of c.freeze.rows)delete row.condition;c.write('freeze.json',c.freeze,false);c.write('execution-freeze.json',c.freeze,false);const m=project(f);assert.equal(m.latest_cohort.trials[0].status,'infra_failure');assert.equal(m.latest_cohort.trials[0].admitted,false);assert.equal(m.local_leads.length,0);
});

test('explicit prompt proposal verifies bytes, binds declared source cohort and outranks broad prefix',t=>{
 const f=fixture(t),parentText=basePrompt+'Turn one primitive then inspect.',childText=basePrompt+'Turn one or two primitives then inspect.';
 cohort(f,'parent-runtime',{prompt:parentText,pairs:1});cohort(f,'declared-parent',{prompt:parentText,pairs:1,runtime:2,time:'2026-09-19T02:00:00Z'});const c=cohort(f,'mutation',{prompt:childText,pairs:1,time:'2026-09-19T03:00:00Z'});
 const proposal={parent_prompt:'private/habitat/declared-parent/candidate.md',parent_sha256:sha256(parentText),candidate_path:'private/habitat/mutation/candidate.md',candidate_sha256:sha256(childText),change:hidden};c.write('prospective-candidate.json',proposal,false);
 const m=project(f),edge=m.edges.find(e=>e.kind==='explicit_prompt_mutation');assert(edge);const p=m.versions.find(v=>v.candidate_id===edge.from);assert(p.cohort_ids.includes('declared-parent'));assert.equal(edge.evidence.parent_sha256,sha256(parentText));assert.equal(edge.evidence.sha256,sha256(childText));assert.equal(edge.evidence.receipt_sha256,sha256(fs.readFileSync(path.join(f.root,c.dir,'prospective-candidate.json'))));assert(!JSON.stringify(m).includes(proposal.parent_prompt));assert(!JSON.stringify(m).includes(hidden));
 const view=lineageView(m.versions,m,{mode:'leading',selected:edge.to});assert(view.forest.edges.some(e=>e.kind==='explicit_prompt_mutation'));assert.equal(view.forest.edges.filter(e=>e.to===view.all.nodes.find(n=>n.id===edge.to).key).length,1);
 for(const field of ['parent_sha256','candidate_sha256']){c.write('prospective-candidate.json',{...proposal,[field]:sha256('wrong')},false);const bad=project(f);assert(!bad.edges.some(e=>e.kind==='explicit_prompt_mutation'));assert(bad.freshness.issues.some(i=>i.issue.includes('摘要不符')));}
 c.write('prospective-candidate.json',proposal,false);fs.appendFileSync(path.join(f.root,proposal.parent_prompt),'tampered');assert(!project(f).edges.some(e=>e.kind==='explicit_prompt_mutation'));
});

test('current defaults to newest; leading defaults to leader; prior verified promoted ancestors keep winner labels',()=>{
 const candidates=[{candidate_id:'SOURCE'},{candidate_id:'PARENT',parent_candidate_id:'SOURCE',formal_promotion:true},{candidate_id:'WINNER',parent_candidate_id:'PARENT',formal_promotion:true},{candidate_id:'CURRENT',parent_candidate_id:'WINNER'}];
 const m={counts:{versions:4},latest_cohort:{version_ids:['CURRENT']},promotions:[{candidate_id:'PARENT'},{candidate_id:'WINNER'}],local_leads:[]};
 assert.equal(lineageView(candidates,m).selected,'CURRENT');const v=lineageView(candidates,m,{mode:'leading'});assert.equal(v.selected,'WINNER');assert.equal(v.roles.get('PARENT'),'promoted');assert.equal(v.roles.get('SOURCE'),'inherited');assert.equal(v.chainKind,'official');
 const local={...m,promotions:[],local_leads:[{candidate_id:'PARENT'}]};assert.equal(lineageView(candidates,local).selected,'CURRENT');assert.equal(lineageView(candidates,local,{mode:'leading'}).selected,'PARENT');assert.equal(lineageView(candidates,local,{mode:'leading'}).roles.get('SOURCE'),'inherited');
});


test('explicitly valid measured model_incomplete failure completes the pair without a success or promotion',t=>{
 const f=fixture(t),c=cohort(f,'measured-failure',{pairs:1,partial:false});
 c.comp.rows[0].receipt_status='timeout';c.comp.rows[0].body_metrics={success:0,spl:0};
 c.comp.rows[1].receipt_status='model_incomplete';c.comp.rows[1].body_metrics={success:0,spl:0};
 c.comp.pairs[0].difference={success:0,spl:0};c.write('live-comparison.json',c.comp,false);
 const m=project(f);assert.equal(m.latest_cohort.valid,2);assert.equal(m.latest_cohort.complete_pairs,1);
 assert.equal(m.latest_cohort.trials[1].status,'model_incomplete');assert.deepEqual(m.latest_cohort.trials[1].metrics,{success:0,spl:0});
 assert.equal(m.local_leads.length,0);assert.equal(m.promotions.length,0);
 // A measured control failure is eligible, unlike an infrastructure failure.
 c.comp.rows[0].receipt_status='model_incomplete';c.comp.rows[1].receipt_status='completed';c.comp.rows[1].body_metrics={success:1,spl:.5};c.comp.pairs[0].difference={success:1,spl:.5};c.write('live-comparison.json',c.comp,false);
 const gain=project(f);assert.equal(gain.latest_cohort.complete_pairs,1);assert.equal(gain.local_leads.length,1);assert.equal(gain.local_leads[0].delta,.5);assert.equal(gain.promotions.length,0);
});

test('model_incomplete requires explicit validity, model binding and every existing evidence gate',t=>{
 const cases={
  'missing validity':c=>delete c.comp.valid_rows,
  'false validity':c=>c.comp.valid_rows[1]=false,
  'missing model binding':c=>delete c.comp.rows[1].model_binding_verified,
  'false model binding':c=>c.comp.rows[1].model_binding_verified=false,
  'wrong model':c=>c.comp.rows[1].model='other-model',
  'unadmitted':c=>c.comp.rows[1].admitted=false,
  'unreleased':c=>c.comp.rows[1].released=false,
  'missing prompt gate':c=>delete c.comp.rows[1].prompt_wire_verified,
  'missing receipt':c=>c.comp.rows[1].receipt_present=false,
  'missing metrics':c=>c.comp.rows[1].body_metrics=null,
  'contradictory success':c=>c.comp.rows[1].body_metrics.success=1,
  'contradictory SPL':c=>c.comp.rows[1].body_metrics.spl=.5,
  'integrity failure':c=>c.comp.rows[1].receipt_status='integrity_failure',
  'infra failure':c=>c.comp.rows[1].receipt_status='infra_failure',
 };
 for(const [name,change] of Object.entries(cases)){
  const f=fixture(t),c=cohort(f,'gated',{pairs:1,partial:false});
  c.comp.rows[1].receipt_status='model_incomplete';c.comp.rows[1].body_metrics={success:0,spl:0};c.comp.pairs[0].difference={success:-1,spl:-.325152};
  change(c);c.write('live-comparison.json',c.comp,false);const m=project(f);
  assert.equal(m.latest_cohort.trials[1].valid,false,name);assert.equal(m.latest_cohort.complete_pairs,0,name);assert.equal(m.local_leads.length,0,name);assert.equal(m.promotions.length,0,name);
 }
});
