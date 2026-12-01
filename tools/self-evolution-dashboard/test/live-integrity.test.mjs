import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runLiveIntegrity,readLiveIntegrity,enqueueLiveCheck} from '../src/live-integrity.mjs';
import {provenance} from '../src/integrity.mjs';
function fixture(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'live-integrity-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.writeFileSync(path.join(root,'evolution.json'),'{}');return root;}
test('reads never call detectors or open/create sqlite',t=>{const root=fixture(t);const value=readLiveIntegrity(root,{run:{id:'test'},dashboard:{}});assert.equal(value.manual_check.enabled,true);assert.equal(value.routes_configured,0);assert.equal(fs.existsSync(path.join(root,'state.sqlite')),false);});
test('first probe tolerates a concurrent controller transaction before schema initialization',async t=>{
  const root=fixture(t),{spawn}=await import('node:child_process');
  const child=spawn('python3',['-c','import sqlite3,sys,time; db=sqlite3.connect(sys.argv[1]); db.execute("BEGIN IMMEDIATE"); print("locked",flush=True); time.sleep(.4); db.commit(); db.close()',path.join(root,'state.sqlite')]);
  t.after(()=>child.kill());
  await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);});
  const result=await runLiveIntegrity(root,{dependencies:{discover:()=>{throw new Error('CREDENTIAL_UNAVAILABLE');}}});
  assert.equal(result.failure.code,'CREDENTIAL_UNAVAILABLE');
  assert.equal(readLiveIntegrity(root,{}).manual_check.status,'FAILED');
});
test('one manual check uses exact route, records real adapter receipts, and does not enqueue tasks',async t=>{
  const root=fixture(t),secret='local-fixture-secret';const keyFile=path.join(root,'key');fs.writeFileSync(keyFile,secret);
  const route={model:'gpt-6-astra',provider:'krill',protocol:'responses',base_url:'https://relay.example/v1',api_key_file:keyFile};let probes=0,aig=0;
  const result=await runLiveIntegrity(root,{dependencies:{discover:()=>({route,provenance:provenance({...route,requested_model:route.model,api_key:secret})}),clientFactory:()=>({complete:async()=>{probes++;return {model:'gpt-6-astra',output:'fixture',input_tokens:5,output_tokens:8,http_status:200};}}),trace:async r=>r.action==='challenges'?{models:[route.model],challenges:[{prompt:'fixture'}]}:{prediction:route.model,probability:.9,used_outputs:1,results:[{model:route.model,probability:.9}]},aigAdapter:{check:async()=>{aig++;return {serving_integrity_status:'VERIFIED',complete:true,probes:{},cost:{aig_probe_requests:2,aig_input_tokens:3,aig_output_tokens:4}};}}}});
  const published=readLiveIntegrity(root,{});assert.equal(probes,1);assert.equal(aig,1);assert.equal(result.outcome,'completed');assert.equal(published.manual_check.status,'COMPLETED');assert.equal(published.epochs[0].returned_model,route.model);assert.equal(published.probe_cost.integrity_probe_requests,1);assert.equal(published.integration.evolution_gate,'not_enforced');assert.equal(JSON.stringify(published).includes(secret),false);assert.equal(published.route_discovery.api_key_sha256.length,64);
  assert.equal(result.usage.length,2);assert.equal(result.usage.reduce((s,u)=>s+u.input_tokens,0),8);assert.equal(result.usage.reduce((s,u)=>s+u.output_tokens,0),12);
  assert(result.usage.every(u=>u.provider==='krill'&&u.model==='gpt-6-astra'&&u.id.startsWith('integrity:')));
});
test('credential failure is concrete, persisted and never faked as verified',async t=>{const root=fixture(t);const result=await runLiveIntegrity(root,{dependencies:{discover:()=>{throw new Error('CREDENTIAL_UNAVAILABLE');}}});const view=readLiveIntegrity(root,{});assert.equal(result.outcome,'infra_error');assert.equal(view.manual_check.status,'FAILED');assert.equal(view.manual_check.error,'CREDENTIAL_UNAVAILABLE');assert.equal(view.epochs.length,0);});
test('manual submissions use the existing queue, publish queued status and dedupe repeated clicks',async t=>{
  const root=fixture(t);let calls=0;const execute=async(_python,argv)=>{calls++;assert.equal(argv[argv.indexOf('--kind')+1],'integrity');const spec=JSON.parse(fs.readFileSync(argv[argv.indexOf('--spec')+1]));assert.equal(spec.resource_key,'integrity-check');assert.equal(spec.require_result,true);assert.equal(spec.argv.includes('--algorithm'),true);return {stdout:'task-fixture\n'};};
  const [first,second]=await Promise.all([enqueueLiveCheck(root,{execute}),enqueueLiveCheck(root,{execute})]);
  assert.equal(calls,1);assert.equal(first.task_id,'task-fixture');assert.deepEqual(second,first);assert.equal(readLiveIntegrity(root,{}).manual_check.status,'QUEUED');await enqueueLiveCheck(root,{execute});assert.equal(calls,1);
  assert.equal(readLiveIntegrity(root,{tasks:[{id:first.task_id,state:'failed'}]}).manual_check.status,'INTERRUPTED');
});
test('a manual click deduped to a periodic task preserves its concurrent running or completed receipt',async t=>{
  for(const status of ['RUNNING','COMPLETED']){
    const root=fixture(t),projection={manual_check:{task_id:'t-periodic',request_id:'periodic-existing-request',algorithm:'canary',status},capability_canary:{status:'PASS',passed:3}};
    const file=path.join(root,'reports/integrity-current.json');
    const response=await enqueueLiveCheck(root,{algorithm:'quick',execute:async()=>{
      fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(projection));
      return {stdout:'t-periodic\n'};
    }});
    assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),projection);
    assert.deepEqual(response,{task_id:'t-periodic',request_id:'periodic-existing-request',status});
  }
});
test('a flat dashboard release enqueues through the run-owned Python controller binding',async t=>{
  const root=fixture(t),packageRoot=path.join(root,'dashboard-releases','flat-release'),controllerRoot=path.join(root,'controller-runtime');
  fs.mkdirSync(packageRoot,{recursive:true});fs.mkdirSync(controllerRoot);
  fs.writeFileSync(path.join(controllerRoot,'fixture_integrity_bridge.py'),[
    'import json, pathlib, sys',
    'args = sys.argv[1:]',
    'assert args[args.index("--kind") + 1] == "integrity"',
    'spec = json.loads(pathlib.Path(args[args.index("--spec") + 1]).read_text())',
    'assert pathlib.Path(spec["argv"][1]) == pathlib.Path(__file__).parent.parent / "dashboard-releases" / "flat-release" / "scripts" / "integrity-check.mjs"',
    'print("t-bound-controller")',
  ].join('\n'));
  fs.writeFileSync(path.join(root,'evolution.json'),JSON.stringify({controller_command:{python:'python3',cwd:controllerRoot,module:'fixture_integrity_bridge'}}));
  const result=await enqueueLiveCheck(root,{packageRoot,python:'/unused/fallback-python'});
  assert.equal(result.task_id,'t-bound-controller');assert.equal(readLiveIntegrity(root,{}).manual_check.status,'QUEUED');
});
test('each submission refreshes the controller binding after a runtime revision changes',async t=>{
  const root=fixture(t),seen=[];
  const execute=async(python,argv,options)=>{seen.push({python,module:argv[1],cwd:options.cwd});return {stdout:`t-revision-${seen.length}\n`};};
  const first={python:'/runtime/first/python',cwd:'/runtime/first',module:'first.controller'};
  const second={python:'/runtime/second/python',cwd:'/runtime/second',module:'second.controller'};
  fs.writeFileSync(path.join(root,'evolution.json'),JSON.stringify({controller_command:first}));
  await enqueueLiveCheck(root,{execute});
  fs.writeFileSync(path.join(root,'reports/integrity-current.json'),JSON.stringify({manual_check:{status:'COMPLETED'}}));
  fs.writeFileSync(path.join(root,'evolution.json'),JSON.stringify({controller_command:second}));
  await enqueueLiveCheck(root,{execute});
  assert.deepEqual(seen,[first,second]);
});
test('source checkout keeps the default controller module and Python fallback',async t=>{
  const root=fixture(t),packageRoot=path.join(root,'checkout','tools','self-evolution-dashboard');
  await enqueueLiveCheck(root,{packageRoot,python:'/fixture/python',execute:async(python,argv,options)=>{
    assert.equal(python,'/fixture/python');assert.equal(argv[1],'tools.self_evolution');assert.equal(options.cwd,path.join(root,'checkout'));
    return {stdout:'t-source-checkout\n'};
  }});
});
test('enqueue failures carry useful structured diagnostics without leaking subprocess secrets',async t=>{
  const root=fixture(t),secret='private-api-key-example';
  for(const [failure,reason] of [
    [{code:1,stderr:`No module named controller.bridge; token=${secret}`,message:secret},'CONTROLLER_MODULE_UNAVAILABLE'],
    [{code:'ENOENT',path:secret,message:secret},'CONTROLLER_COMMAND_UNAVAILABLE'],
    [{code:'EACCES',message:secret},'CONTROLLER_COMMAND_DENIED'],
    [{code:null,killed:true,signal:'SIGTERM',stderr:secret},'CONTROLLER_COMMAND_TIMEOUT'],
    [{code:2,stderr:secret,message:secret},'CONTROLLER_COMMAND_FAILED'],
  ]){
    await assert.rejects(enqueueLiveCheck(root,{execute:async()=>{throw failure;}}),error=>{
      assert.equal(error.message,'INTEGRITY_CONTROLLER_ENQUEUE_FAILED');assert.equal(error.status,503);
      assert.equal(error.diagnostic.stage,'controller_enqueue');assert.equal(error.diagnostic.reason,reason);
      assert.equal(error.diagnostic.exit_code,Number.isInteger(failure.code)?failure.code:null);
      assert.equal(error.diagnostic.timed_out,Boolean(failure.killed));
      assert.equal(JSON.stringify(error).includes(secret),false);return true;
    });
  }
  // A failed submission does not leave the in-memory dedupe latch stuck.
  const recovery=await enqueueLiveCheck(root,{execute:async()=>({stdout:'t-recovered\n'})});
  assert.equal(recovery.task_id,'t-recovered');
});
test('reading completed Quick adds limited coverage interpretation without rewriting raw evidence',t=>{
 const root=fixture(t);fs.mkdirSync(path.join(root,'reports'));
 const keys=['models','liveness','identity','glitch_fingerprint','token_delta','echo_rewrite','stream_integrity'];
 const aig={algorithm:'quick',complete:true,serving_integrity_status:'FAILED',probes:Object.fromEntries([...keys.map(k=>[k,k==='token_delta'?'FAILED':'VERIFIED']),['context_canary','UNKNOWN']]),detail:{findings:[...keys.map(probe=>({probe,severity:'Passed',title:probe})),{probe:'token_delta',severity:'Failed',title:'Prompt token delta risk check'}]}};
 const raw={epochs:[{epoch_id:'e',identity_status:'VERIFIED',serving_integrity_status:'FAILED',integrity_state:'QUARANTINED',last_aig:aig}],manual_check:{status:'COMPLETED'}};
 const file=path.join(root,'reports/integrity-current.json');fs.writeFileSync(file,JSON.stringify(raw));const before=fs.readFileSync(file);
 const view=readLiveIntegrity(root,{});assert.equal(view.epochs[0].integrity_state,'QUARANTINED');assert.equal(view.epochs[0].display_policy.integrity_state,'PROBATIONARY');assert.equal(view.epochs[0].display_policy.effective_probes.context_canary,'NOT_TESTED');assert.deepEqual(fs.readFileSync(file),before);assert.deepEqual(view.epochs[0].last_aig,raw.epochs[0].last_aig);
});
test('capability samples use the bound route, separate their costs and never claim identity verification',async t=>{
 const root=fixture(t),secret='local-fixture-secret',keyFile=path.join(root,'key');fs.writeFileSync(keyFile,secret);
 const route={model:'gpt-6-astra',provider:'krill',protocol:'responses',reasoning_effort:'high',base_url:'https://relay.example/v1',api_key_file:keyFile};let index=0;
 const result=await runLiveIntegrity(root,{algorithm:'canary',dependencies:{discover:()=>({route,provenance:provenance({...route,requested_model:route.model,api_key:secret})}),clientFactory:()=>({complete:async(_prompt,options)=>{index++;return {model:route.model,input_tokens:10,output_tokens:5,output:index===1?'{"ys":[1,9],"xs":[1,2,3,4]}':index===2?'{"earliest_finish_minutes":6}':'',tool_calls:options.tools?[{name:'inspect_worker',arguments:'{"worker_id":"w-17"}'}]:[]};}})}});
 const view=readLiveIntegrity(root,{});assert.equal(index,3);assert.equal(result.outcome,'completed');assert.equal(view.capability_canary.passed,3);assert.equal(view.capability_cost.requests,3);assert.equal(view.probe_cost.integrity_probe_requests,0);assert.equal(view.epochs[0].identity_status,'UNKNOWN');assert.equal(result.usage.length,3);assert.equal(view.manual_check.algorithm,'canary');
});

test('periodic Quick runs one trace and AIG without an automatic full escalation, recording actual model usage',async t=>{
 const root=fixture(t),keyFile=path.join(root,'key');fs.writeFileSync(keyFile,'fixture');let calls=0,aig=0;
 const route={model:'gpt-6-sol',provider:'krill',protocol:'responses',base_url:'https://relay.example/v1',api_key_file:keyFile};
 const result=await runLiveIntegrity(root,{reason:'periodic',dependencies:{discover:()=>({route,provenance:provenance({...route,requested_model:route.model,api_key:'fixture'})}),clientFactory:()=>({complete:async()=>{calls++;return {model:route.model,output:'fixture',input_tokens:6,output_tokens:9};}}),trace:async q=>q.action==='challenges'?{models:[route.model],challenges:[{prompt:'test'}]}:{prediction:'gpt-6-astra',probability:.9,used_outputs:1,results:[{model:route.model,probability:.1}]},aigAdapter:{check:async({manual})=>{aig++;assert.equal(manual,false);return {serving_integrity_status:'VERIFIED',complete:true,cost:{aig_input_tokens:10,aig_output_tokens:1}};}}}});
 assert.equal(calls,1);assert.equal(aig,1);assert.equal(result.artifacts.integrity_binding.model,'gpt-6-sol');
 assert.equal(JSON.parse(fs.readFileSync(path.join(root,'reports/integrity-current.json'))).manual_check.periodic,true);assert.equal(result.usage.reduce((s,r)=>s+r.input_tokens,0),16);
});
