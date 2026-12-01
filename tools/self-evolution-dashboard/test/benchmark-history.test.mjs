import test from 'node:test';import assert from 'node:assert/strict';import {buildBenchmarkHistory} from '../src/benchmark-history.mjs';
const t=n=>`2026-09-18T${String(n).padStart(2,'0')}:00:00Z`;
const p=(id,sr,h,extra={})=>({id,candidate_id:id,model:'model-A',group_id:'fixed',suite:'suite',split:'selection',at:t(h),eligible:true,planned:8,terminal:8,valid:8,invalid:0,metrics:{sr,spl:sr,ne:10-sr},...extra});
const base=p('B0',.125,1,{control:true}),better=p('P1',.5,2),regression=p('P2',0,3);
const snapshot=points=>({generated_at:t(8),run:{t0:t(0),models:['model-A','model-B']},evolution:{groups:[{id:'fixed',suite:'suite',split:'selection',kind:'selection_comparison'}],points},baseline_family:{rows:[{suite:'unmeasured'}]}});
const series=s=>buildBenchmarkHistory(s).cards.find(c=>c.id==='fixed').series[0];
test('time frontier retains gains, regressions and ties; later plateau has no fabricated observations',()=>{const s=series(snapshot([base,better,regression,p('tie',.5,4)]));assert.equal(s.baseline.id,'B0');assert.equal(s.best.id,'P1');assert.equal(s.delta,.375);assert.deepEqual(s.steps.map(x=>x.value),[.125,.5,.5,.5]);assert.equal(s.last_result_at,t(4));assert.equal(s.last_improvement_at,t(2));assert.equal(s.observations.length,4);});
test('new comparable result updates best while a new DEV cohort does not',()=>{const s=snapshot([base,better,p('local-single',1,5,{group_id:'dev'})]);s.evolution.groups.push({id:'dev',suite:'suite',split:'dev',kind:'modern_development'});assert.equal(series(s).best.id,'P1');s.evolution.points.push(p('next-best',.75,6));assert.equal(series(s).best.id,'next-best');});
test('incomplete, invalid, future, unbound metric and changed denominator cannot advance SOTA',()=>{const s=series(snapshot([base,p('partial',1,2,{valid:1}),p('invalid',1,3,{invalid:1}),p('future',1,9),p('unknown',1,4,{metrics:{sr:null}}),p('smaller',1,5,{planned:1,terminal:1,valid:1}),p('rejected',1,6,{eligible:false})]));assert.equal(s.best.id,'B0');assert.equal(s.observations.length,1);});
test('different scopes and models never share a frontier or baseline',()=>{const s=snapshot([base,better,p('other-task',1,4,{group_id:'other'}),p('B0-b',.8,1,{control:true,model:'model-B'}),p('P1-b',.5,2,{model:'model-B'})]);s.evolution.groups.push({id:'other',suite:'suite',split:'selection',kind:'selection_comparison'});const h=buildBenchmarkHistory(s);assert.equal(h.cards.length,3);assert.equal(h.summary.improved,1);assert.equal(h.summary.measured,2);assert.equal(h.cards.find(c=>c.id==='other').series[0].best,null);assert.equal(h.cards.find(c=>c.id==='fixed').series[1].best.id,'B0-b');});
test('lower-is-better, missing metrics, zero, and absent baseline are explicit',()=>{const s=snapshot([base,better,regression]);const h=buildBenchmarkHistory(s,{metric:'ne'});assert.equal(h.cards.find(c=>c.id==='fixed').series[0].best.id,'P1');assert.equal(buildBenchmarkHistory(s,{metric:'ndtw'}).summary.measured,0);assert.equal(series(snapshot([p('zero',0,1,{control:true}),regression])).best.metrics.sr,0);assert.equal(series(snapshot([better])).best,null);});
test('as-of filtering never leaks later scores and unknown suites remain unmeasured',()=>{const h=buildBenchmarkHistory(snapshot([base,better]),{asOf:t(1)});assert.equal(h.cards.find(c=>c.id==='fixed').series[0].best.id,'B0');assert.equal(h.cards.find(c=>c.suite==='unmeasured').unavailable,true);});
test('configured model benchmark coverage counts scopes, not candidates, and marks failed smoke unavailable',()=>{
 const s=snapshot([base,better,regression]);
 s.evolution.configured_comparisons=[{suite:'suite',scope:'suite/model-A',model:'model-A',status:'pending'},
  {suite:'unmeasured',scope:'unmeasured/model-A',model:'model-A',status:'unavailable',reason:'Smoke failed: no STOP'}];
 let h=buildBenchmarkHistory(s);
 assert.equal(h.summary.configured,2);assert.equal(h.summary.comparable,1);
 assert.equal(h.summary.improved,1);assert.equal(h.summary.unavailable,1);assert.equal(h.summary.pending,0);
 assert.equal(h.cards.find(c=>c.suite==='unmeasured').unavailable_reason,'Smoke failed: no STOP');
 s.evolution.points.push(p('another-gain',.9,5));h=buildBenchmarkHistory(s);
 assert.equal(h.summary.configured,2);assert.equal(h.summary.improved,1);
});
test('a baseline alone or successful DEV cannot establish a completed paired improvement',()=>{
 const s=snapshot([base,p('dev-win',1,2,{group_id:'dev'})]);
 s.evolution.groups.push({id:'dev',suite:'suite',split:'dev',kind:'development'});
 s.evolution.configured_comparisons=[{suite:'suite',model:'model-A',status:'pending'}];
 const h=buildBenchmarkHistory(s);
 assert.equal(h.summary.configured,1);assert.equal(h.summary.comparable,0);
 assert.equal(h.summary.improved,0);assert.equal(h.summary.pending,1);
});
