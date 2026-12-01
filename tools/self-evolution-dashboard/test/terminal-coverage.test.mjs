import test from 'node:test';
import assert from 'node:assert/strict';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
const config={search:{scopes:{a:{model:'q',selection:{baseline_id:'b',episodes:Array.from({length:20},(_,i)=>({episode_id:String(i)}))}}}}};
const snapshot={run:{status:'ready'},candidates:[{id:'b',status:'active'}],tasks:[{id:'t',kind:'evaluate',candidate_id:'b',state:'unavailable'}],results:[{candidate_id:'b',scope:'a',model:'q',split:'selection',planned:20,valid:19,terminal:20,unmeasured_terminal:1,pending:0,complete:false}]};
test('19 valid plus one unavailable is ended, not an unfinished running baseline',()=>{
 const p=v2ExecutionProgress(snapshot,config),base=p.milestones.find(s=>s.id==='baseline');
 assert.equal(base.state,'ended_with_gaps');assert.equal(base.done,19);assert.equal(base.terminal,20);assert.match(base.detail,/1 项无有效测量/);assert.equal(p.coverage_complete,false);
});
test('an explicit retry makes the missing unit pending again',()=>{
 const x=structuredClone(snapshot);x.tasks.push({id:'r',kind:'evaluate',candidate_id:'b',state:'running'});Object.assign(x.results[0],{terminal:19,unmeasured_terminal:0,pending:1});
 assert.equal(v2ExecutionProgress(x,config).milestones.find(s=>s.id==='baseline').state,'current');
});
