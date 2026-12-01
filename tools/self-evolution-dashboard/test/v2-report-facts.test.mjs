import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {reportFacts,reportInputStamp} from '../src/v2-report-facts.mjs';

function fixture(){const root=fs.mkdtempSync(path.join(os.tmpdir(),'report-facts-'));fs.mkdirSync(path.join(root,'reports'));return root;}
test('Feishu links require same-run user publication, retain synced snapshot separately from current',()=>{
 const root=fixture(),snapshot={run:{id:'current'},snapshot_id:'new'};
 const file=path.join(root,'reports/feishu-sync.json');
 const receipt={status:'published',run_id:'current',identity:'user',document_url:'https://example.feishu.cn/docx/abc123',snapshot_id:'old',synced_at:'2026-09-23T10:00:00Z'};
 try{
  const args={root,snapshot,addReport:()=>{}};
  assert.equal(reportFacts(args).report_sync.document_url,null);
  fs.writeFileSync(file,JSON.stringify({...receipt,run_id:'other'}));assert.equal(reportFacts(args).report_sync.status,'not_configured');
  fs.writeFileSync(file,JSON.stringify({...receipt,identity:'bot'}));assert.equal(reportFacts(args).report_sync.last_synced_at,null);
  fs.writeFileSync(file,JSON.stringify(receipt));const out=reportFacts(args);
  assert.equal(out.report_sync.status,'synced');assert.equal(out.report_sync.current_snapshot_synced,false);assert.equal(out.reports[0].url,receipt.document_url);
  fs.writeFileSync(file,JSON.stringify({run_id:'current',status:'failed',error:'publication failed',last_success:receipt}));
  const failed=reportFacts(args).report_sync;assert.equal(failed.status,'failed');assert.equal(failed.last_synced_at,receipt.synced_at);assert.equal(failed.last_snapshot_id,'old');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('phase termination alone cannot mark campaign report delivered; linked real terminal summary can',()=>{
 const root=fixture(),campaign=path.join(root,'campaign'),phase=path.join(campaign,'clean');fs.mkdirSync(path.join(campaign,'reports'),{recursive:true});fs.mkdirSync(phase);
 const snapshot={run:{id:'clean',status:'finished'},snapshot_id:'s',experiment_phase:{campaign}};
 try{
  const plan={phases:[{root:phase}]};fs.writeFileSync(path.join(campaign,'phase-plan.json'),JSON.stringify(plan));
  const args={root:phase,snapshot,addReport:()=>{}};
  assert.equal(reportFacts(args).report_delivery.completed,false);
  const before=reportInputStamp(phase,snapshot);
  fs.writeFileSync(path.join(campaign,'reports/campaign-summary.json'),JSON.stringify({campaign:{status:'running'},phases:[{root:phase,status:'finished'}]}));
  assert.notEqual(before,reportInputStamp(phase,snapshot));assert.equal(reportFacts(args).report_delivery.completed,false);
  fs.writeFileSync(path.join(campaign,'reports/campaign-summary.json'),JSON.stringify({campaign:{status:'finished'},phases:[{root:phase,status:'finished'}]}));
  assert.equal(reportFacts(args).report_delivery.completed,true);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
