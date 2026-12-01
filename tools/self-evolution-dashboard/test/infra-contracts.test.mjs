import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {v2ExecutionProgress} from '../src/v2-execution-progress.mjs';
import {uiSnapshot} from '../src/self-evolution-v2-server.mjs';
import {readSession} from '../src/self-evolution-v2-details.mjs';
import {buildArchitectureState} from '../src/architecture-state.mjs';
test('latest exact model smoke and demonstrated loop do not imply complete coverage',()=>{
 const snapshot={run:{status:'finished'},candidates:[{id:'child',parent_id:'base',status:'active'}],
  comparisons:[{candidate_id:'child',complete:true,planned_pairs:1,valid_pairs:1}],
  phase_readiness:{checks:[{scope:'a',model:'q',state:'failed',verdict:'fail',updated_at:'2026-09-24'}]},
  smoke_checks:[{scope:'a',model:'q',state:'passed',verdict:'pass',updated_at:'2026-09-23'}]};
 const p=v2ExecutionProgress(snapshot,{search:{scopes:{a:{model:'q',episodes:[{episode_id:'e'}],selection:{baseline_id:'base',episodes:[{episode_id:'s'}]}}}}});
 assert.equal(p.milestones[0].done,0);assert.equal(p.loop_demonstrated,true);assert.equal(p.coverage_complete,false);assert.equal(p.improvement_verified,null);
});
test('UI snapshot omits duplicated raw ledgers, retaining original component contracts',()=>{
 const s={snapshot_id:'x',dashboard:{usage_timeline:[{token:100}],report_delivery:{completed:false}},events:[1],tasks:[1],results:[1],comparisons:[1],workers:[1],demos:[1],evolution:{points:[1],groups:[1],cohorts:[1]},usage:{requests:10},suite_metrics:[],candidates:[],development:{}};
 const ui=uiSnapshot(s);assert.equal(ui.usage.requests,10);assert.equal(ui.dashboard.usage_timeline,undefined);assert.equal(ui.events.length,1);assert.equal(ui.tasks.length,1);assert.equal(ui.workers.length,1);assert.equal(uiSnapshot(s,'reports').events.length,0);assert.equal(s.events.length,1);
 assert.equal(uiSnapshot(s,'metrics').evolution.points.length,1);assert.equal(uiSnapshot(s,'workers').workers.length,1);
});
test('long session starts from latest messages and offers bounded history cursor',()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'session-tail-')),sid='aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
 try{const dir=path.join(root,'sessions','2026','09','24');fs.mkdirSync(dir,{recursive:true});
 const row=t=>JSON.stringify({type:'response_item',timestamp:'2026-09-24',payload:{type:'message',role:'assistant',channel:'final',content:[{type:'output_text',text:t}]}})+'\n';
 fs.writeFileSync(path.join(dir,`rollout-${sid}.jsonl`),row('first')+row('x'.repeat(4*1024*1024))+row('latest'));
 const s={id:sid,started_at:'2026-09-24'};const current=readSession(s,root);assert.equal(current.items.at(-1).text,'latest');assert(current.previous_cursor>0);
 const previous=readSession(s,root,{before:current.previous_cursor});assert.equal(previous.items[0].text,'first');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('compact overview retains running CPU workers and full measured count; resource page retains queue',()=>{
 const now='2026-09-26T03:00:00Z',s={observed_at:now,controller_health:{connected:true},progress:{valid:61},tasks:[{id:'dev',kind:'development',state:'running',updated_at:now,scope:'dsh',spec:{target:'dsh',private_task:'not public'}}],dashboard:{workers:[{id:'cpu',task_id:'dev',state:'running',started_at:now}],evaluations:Array.from({length:25},()=>({valid:true,created_at:now}))},candidates:[]};
 const full=buildArchitectureState(s,{nowMs:Date.parse(now)}),ui=uiSnapshot(s),compact=buildArchitectureState(ui,{nowMs:Date.parse(now)});
 assert.equal(compact.activeWorkers,full.activeWorkers);assert.equal(compact.activeWorkers,1);assert.equal(compact.nodes.find(n=>n.id==='facts').status,full.nodes.find(n=>n.id==='facts').status);
 assert.equal(ui.dashboard.evaluations.length,20);assert.equal(ui.tasks[0].spec.private_task,undefined);
 assert.equal(uiSnapshot(s,'workers').tasks[0].id,'dev');assert.equal(uiSnapshot(s,'reports').tasks.length,0);
});
