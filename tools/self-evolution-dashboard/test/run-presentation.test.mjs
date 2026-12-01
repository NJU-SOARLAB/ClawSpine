import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {derivePresentationRun,readPresentationRun} from '../src/run-presentation.mjs';
import {Collector} from '../src/collector.mjs';
const run={run_id:'test',stage_id:'baseline',phase:'local frozen baseline',models:['qwen3.8-flash','deepseek-v4.1-flash'],monitoring:{session_id:'old-preflight-session',review_id:'old-review',model:'gpt-6-astra',reasoning_effort:'ultra',status:'outer-codex-working'},dashboard:{urls:['http://stale:8895'],allowed_lan_cidrs:['legacy']}};
const active={review_id:'review-primary',session_id:'baseline-session',stage:'baseline',model:'gpt-6-astra',reasoning_effort:'ultra',status:'running',execution_mode:'persistent-stage-resume',next_checkpoint_at:'2026-09-18T05:42:52Z',pid:123,private_prompt:'DO_NOT_SHOW',result:{hidden_reasoning:'DO_NOT_SHOW'}};
const config={listeners:['198.51.100.76','10.8.8.135','192.168.193.43','172.31.1.47'].map(bind_ip=>({bind_ip,port:8895})),access:{authentication:'none',source_allowlist:false,read_only:true}};
test('primary profile metadata follows the authoritative review and does not relabel history from stale monitoring',()=>{
  const provenance={profile:'krill',model_provider:'krill',provider_config_source:'/home/example/.codex/krill.config.toml',provider_verification:'profile_configuration'};
  const source={...active,...provenance,provider_auth:'DO_NOT_SHOW'},before=JSON.stringify(source);
  const result=derivePresentationRun(run,source,config);
  for(const [key,value] of Object.entries(provenance)){assert.equal(result.monitoring[key],value);assert.equal(result.monitoring.primary_review[key],value);}
  assert.equal(JSON.stringify(source),before);assert(!JSON.stringify(result).includes('DO_NOT_SHOW'));
  const staleRun={...run,monitoring:{...run.monitoring,...provenance}};
  for(const state of [active,null]){
    const historical=derivePresentationRun(staleRun,state,config);
    for(const key of Object.keys(provenance))assert.equal(historical.monitoring[key],null);
  }
  assert(derivePresentationRun(staleRun,active,config).monitoring.stale_run_monitoring_fields.includes('profile'));
});
test('authoritative primary review replaces stale display session without mutating run, phase sessions, or exposing private fields',()=>{
  const before=JSON.stringify(run),result=derivePresentationRun(run,active,config);
  assert.equal(result.monitoring.session_id,'baseline-session');assert.equal(result.monitoring.review_id,'review-primary');
  assert.equal(result.monitoring.primary_review.stage,'baseline');assert.equal(result.monitoring.source,'control/active-review.json');
  assert.equal(result.monitoring.next_review_at,active.next_checkpoint_at);assert.equal(result.monitoring.stage_matches_run,true);
  assert(result.monitoring.stale_run_monitoring_fields.includes('session_id'));assert.equal(result.phase,run.phase);
  assert.equal(JSON.stringify(run),before);assert(!JSON.stringify(result).includes('DO_NOT_SHOW'));assert(!JSON.stringify(result).includes('"pid"'));
});
test('missing or completed primary review does not label historical or maintenance session as active',()=>{
  const missing=derivePresentationRun(run,null,config);
  assert.equal(missing.monitoring.session_id,null);assert.equal(missing.monitoring.primary_review,null);assert.equal(missing.monitoring.source_status,'unavailable');
  const completed=derivePresentationRun(run,{...active,status:'completed',next_review_at:'2026-09-18T06:00:00Z'},config);
  assert.equal(completed.monitoring.status,'outer-codex-idle');assert.equal(completed.monitoring.review_status,'completed');assert.equal(completed.monitoring.next_review_at,'2026-09-18T06:00:00Z');
  const transition=derivePresentationRun({...run,stage_id:'evolution'},active,config);
  assert.equal(transition.stage_id,'evolution');assert.equal(transition.monitoring.primary_review.stage,'baseline');assert.equal(transition.monitoring.stage_matches_run,false);
});
test('public addresses come from four private listener config entries with actual readonly/noauth behavior',()=>{
  const result=derivePresentationRun(run,active,config,{loadedServerConfig:true});
  assert.deepEqual(result.dashboard.listeners,config.listeners);assert(result.dashboard.urls.includes('http://172.31.1.47:8895'));
  assert.equal(result.dashboard.configuration_scope,'loaded_server_config');assert.equal(result.dashboard.source_restrictions,false);assert.equal(result.dashboard.read_only,true);assert.equal(result.dashboard.authentication,'none');
  assert(!JSON.stringify(result.dashboard).includes('legacy'));assert(!JSON.stringify(result.dashboard).includes('stale'));
  const invalid=derivePresentationRun(run,active,{listeners:[{bind_ip:'0.0.0.0',port:8895},{bind_ip:'8.8.8.8',port:8895}]});
  assert.deepEqual(invalid.dashboard.listeners,[{bind_ip:'0.0.0.0',port:8895}]);
});
test('collector projection tracks current supervisor metadata and loaded config without rewriting authoritative producers',()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-primary-'));let collector;
  const write=(relative,value)=>{const file=path.join(root,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(value));};
  try{
    write('run.json',run);write('control/active-review.json',active);write('control/phase-sessions.json',{baseline:{session_id:'baseline-session'}});write('dashboard/config.json',config);
    write('reports/codex/index.json',{sessions:[{review_id:'newer-maintenance',session_id:'maintenance-sid',status:'running',stage:'maintenance'}]});
    const paths=['run.json','control/phase-sessions.json','control/active-review.json'];const before=paths.map(file=>fs.readFileSync(path.join(root,file),'utf8'));
    collector=new Collector(root,{dashboardConfig:config});const first=collector.collect();
    assert.equal(first.run.monitoring.session_id,'baseline-session');assert.equal(first.execution.stage_id,'baseline');assert.deepEqual(first.progress.b0,{planned:228,admitted:0,completed:0});
    assert.equal(first.run.dashboard.urls.length,4);assert.equal(first.run.dashboard.configuration_scope,'loaded_server_config');
    assert.deepEqual(paths.map(file=>fs.readFileSync(path.join(root,file),'utf8')),before);
    write('dashboard/config.json',{listeners:[]});write('control/active-review.json',{...active,review_id:'review-next',session_id:'next-primary'});
    const next=collector.collect();assert.equal(next.run.monitoring.session_id,'next-primary');assert.notEqual(next.snapshot_id,first.snapshot_id);
    assert.equal(next.source_manifest.ledger_hash,first.source_manifest.ledger_hash);assert.deepEqual(next.progress,first.progress);assert.equal(next.run.dashboard.urls.length,4);
    fs.unlinkSync(path.join(root,'control/active-review.json'));fs.symlinkSync(path.join(root,'run.json'),path.join(root,'control/active-review.json'));
    assert.equal(readPresentationRun(root,run).monitoring.primary_review,null);
  }finally{collector?.close();fs.rmSync(root,{recursive:true,force:true});}
});
