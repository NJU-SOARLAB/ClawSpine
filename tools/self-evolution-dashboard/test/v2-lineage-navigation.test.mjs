import test from 'node:test';import assert from 'node:assert/strict';
import {lineageView} from '../src/lineage-tree.mjs';
test('current and leading controls resolve v2 candidates without a legacy modern-lineage snapshot',()=>{
 const candidates=[{candidate_id:'seed',parent_candidate_id:null,status:'active',hypothesis_at:'2026-01-01T00:00:00Z'},
  {candidate_id:'gain',parent_candidate_id:'seed',status:'active',hypothesis_at:'2026-01-01T01:00:00Z',comparisons:[{complete:true,delta_sr:1}]},
  {candidate_id:'latest',parent_candidate_id:'gain',status:'active',hypothesis_at:'2026-01-01T02:00:00Z',comparisons:[{complete:false,delta_sr:null}]}];
 assert.equal(lineageView(candidates,null,{mode:'current'}).selected,'latest');
 const lead=lineageView(candidates,null,{mode:'leading'});
 assert.equal(lead.selected,'gain');assert.equal(lead.chainKind,'local');assert.equal(lead.roles.get('gain'),'local-lead');
 assert.equal(lineageView(candidates,null,{mode:'leading',selected:'seed'}).selected,'seed');
});
test('ordinary v2 evaluation candidates have a known hypothesis type while novel cohort types stay warned',()=>{
 const candidates=[{candidate_id:'child',cohort:'v2_candidate_evaluation',status:'active'},
  {candidate_id:'unknown',cohort:'genuinely_new_type',status:'active'}];
 const view=lineageView(candidates,null,{mode:'all'});
 assert.equal(view.all.nodes[0].kind,'hypothesis');assert.deepEqual(view.all.nodes[0].warnings,[]);
 assert.ok(view.all.nodes[1].warnings.includes('未知 cohort 类型；保留原记录'));
});
