import test from 'node:test';
import assert from 'node:assert/strict';
import {checkDashboardApi,monitorTransition,preservedPages} from '../src/dashboard-monitor.mjs';
import {assessCapabilityCase,capabilityCases,runCapabilityCanary} from '../src/integrity-canary.mjs';
import {controllerConversation} from '../src/controller-actions.mjs';
import {discoverIntegrityCapabilities} from '../src/integrity-capabilities.mjs';
import fs from 'node:fs';import os from 'node:os';import path from 'node:path';

test('monitor reads all feature APIs, has zero mutation and reports broken contract',async()=>{
 const calls=[];const result=await checkDashboardApi('http://fixture',{fetcher:async(url,options)=>{calls.push(options.method);const body=url.pathname==='/api/health'?{status:'healthy',snapshot_id:'fact',authentication:'none',source_allowlist:false,background_model_calls:false}:url.pathname==='/api/snapshot'?{snapshot_id:'fact'}:url.pathname==='/api/oversight'?{messages:[],service_connected:true}:url.pathname==='/api/integrity'?{epochs:[],probe_cost:{},manual_check:{}}:{};return {ok:true,json:async()=>body};}});
 assert.equal(result.status,'passed');assert(calls.every(m=>m==='GET'));assert.equal(preservedPages.length,11);assert.equal(result.model_calls,0);
});
test('same regression raises one incident and recovery resolves it once',()=>{
 const failure={checked_at:'now',status:'failed',checks:[{id:'page:integrity',status:'fail',reason:'missing'}]};const first=monitorTransition(null,failure);assert(first.changed);assert(!monitorTransition(first,failure).changed);const partial=monitorTransition(first,{checked_at:'later',status:'inconclusive',checks:[]});assert.equal(partial.incident.status,'open');const fixed=monitorTransition(first,{checked_at:'later',status:'passed',checks:[]});assert(fixed.changed);assert.equal(fixed.incident.status,'resolved');assert(!monitorTransition(fixed,{status:'passed',checks:[]}).changed);
});
test('capability samples validate actual tool receipt and preserve failure/inconclusive evidence',async()=>{
 assert(assessCapabilityCase(capabilityCases[2],{tool_calls:[{name:'inspect_worker',arguments:'{"worker_id":"w-17"}'}]}));assert(!assessCapabilityCase(capabilityCases[2],{output:'I called inspect_worker'}));
 const records=[];let index=0;const result=await runCapabilityCanary({model:'gpt-6-astra',provider:'fixture',protocol:'responses',reasoning_effort:'high'},{record:p=>records.push(p),client:{complete:async()=>{const i=index++;if(i===0)return {output:'{"ys":[1,9],"xs":[1,2,3,4]}',input_tokens:10,output_tokens:5};if(i===1)return {output:'{"earliest_finish_minutes":9}'};throw new Error('UPSTREAM_HTTP_503');}}});assert.equal(result.passed,1);assert.equal(result.status,'INCONCLUSIVE');assert.equal(records.length,3);assert.equal(result.results[2].error,'UPSTREAM_HTTP_503');
});
test('native conversation reports owner/session continuity and actual configured provider',()=>{
 const value=controllerConversation({native_controller:{controller_id:'owner',current_session_id:'sid-2',previous_session_ids:['sid-1'],active_turn_task_id:'turn',execution:{model:'gpt-6-astra',provider:'krill',profile:'krill',reasoning_effort:'high'},session_history:[{session_id:'sid-1',reason:'phase'}]},tasks:[{id:'turn',kind:'controller',state:'running'}],conversation:{messages:[]}},'csrf',true);
 assert.equal(value.thread_id,'sid-2');assert.equal(value.controller_id,'owner');assert.equal(value.provider,'krill');assert.equal(value.status,'running');assert.equal(value.session_history[0].reason,'phase');assert.equal(controllerConversation({},'csrf',true).model,null);
});
test('readonly configuration discovery has no database or model side effect and strips credentials',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'dashboard-route-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));fs.writeFileSync(path.join(root,'evolution.json'),JSON.stringify({agent_native:{execution:{profile:'fixture',model:'gpt-6-astra',reasoning_effort:'high'}}}));
 const value=await discoverIntegrityCapabilities(root,{}, {config:{codex_profile_discovery:{},aig:{enabled:true,base_url:'http://fixture'}},discover:request=>({route:{model:request.model,provider:'fixture',protocol:'responses',base_url:'https://fixture',reasoning_effort:request.reasoning_effort,api_key:'NEVER_PUBLIC'},provenance:{route_fingerprint:'fingerprint'}})});
 assert.equal(value.status,'CONFIGURED');assert.equal(value.model_calls,0);assert(!JSON.stringify(value).includes('NEVER_PUBLIC'));assert.deepEqual(fs.readdirSync(root),['evolution.json']);
});
