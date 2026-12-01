/** Real installed DSH summarizer + pi-ai adapter, local HTTP only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {navigationModelRows} from '../model-profile.mjs';
import {createTrialProxy} from './trial-proxy.mjs';

const require = createRequire(import.meta.url);
const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
const piPlugin = await import(pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm-pi-ai')));
const basic = await import(pathToFileURL(dsh.resolve('@deepseek-ai/dsh-compaction-basic')));
const llm = await import(pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm')));
const pi = await import(new URL('../../../@earendil-works/pi-ai/dist/index.js',
  pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm-pi-ai'))));

test('real DSH compaction resolves its explicit route, shared permit and usage; actor stays strict', async () => {
  let gateActive = 0, gateCalls = 0, upstreamCalls = 0;
  const upstream = [];
  const gate = http.createServer((req,res) => {
    assert.equal(req.url,'/permit');
    assert.equal(req.headers.authorization,'Bearer fixture-gate');
    assert.equal(req.headers['x-infra-task-id'],'fixture-episode');
    gateActive++;gateCalls++;
    res.on('close',()=>{gateActive--;});
    res.writeHead(200,{'content-type':'text/plain'});res.write('ready\n');
  });
  await new Promise(resolve=>gate.listen(0,'127.0.0.1',resolve));
  const names=['RSI_INFRA_PROVIDER_GATE_URL','RSI_INFRA_PROVIDER_GATE_TOKEN','RSI_INFRA_TASK_ID'];
  const prior=Object.fromEntries(names.map(name=>[name,process.env[name]]));
  Object.assign(process.env,{RSI_INFRA_PROVIDER_GATE_URL:`http://127.0.0.1:${gate.address().port}`,
    RSI_INFRA_PROVIDER_GATE_TOKEN:'fixture-gate',RSI_INFRA_TASK_ID:'fixture-episode'});
  const proxy=await createTrialProxy({model:'deepseek-flash',credential:'fixture-local',instructions:'public fixture',
    upstreamKey:'fixture-only',compaction:{maxTokens:128},fetchImpl:async (_url,options)=>{
      assert.equal(gateActive,1,'both purposes require a provider permit before sending');
      upstreamCalls++;upstream.push(JSON.parse(options.body));
      return new Response([
        'data: {"id":"fixture","model":"deepseek-flash","choices":[{"index":0,"delta":{"role":"assistant","content":"Compact fixture summary."},"finish_reason":null}]}',
        'data: {"id":"fixture","model":"deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
        'data: {"id":"fixture","model":"deepseek-flash","choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}',
        'data: [DONE]','',
      ].join('\n\n'),{headers:{'content-type':'text/event-stream'}});
    }});
  try {
    const rows=navigationModelRows({model:'deepseek-flash',baseURL:proxy.baseURL,
      compactionBaseURL:proxy.compactionBaseURL,contextPolicy:{threshold_ratio:.23,retain_ratio:.08,summary_tokens:128}});
    const providers=rows.find(row=>row.id==='llm-pi-ai').config;
    const compact=rows.find(row=>row.id==='compaction-basic').config;
    assert.equal(compact.summarizationProvider,'deepseek-direct.compaction');
    assert.equal(providers.providers['deepseek-direct'].baseURL,proxy.baseURL);
    assert.equal(providers.providers[compact.summarizationProvider].baseURL,proxy.compactionBaseURL);
    assert.equal(providers.providers['deepseek-direct'].models[0].contextWindow,262144);
    assert.equal(compact.thresholdRatio,.23);
    let adapter, routes;
    const ctx={
      get: name=>name==='credentials'?{resolve:async()=>({value:'fixture-local'}),readRecord:async()=>undefined}:undefined,
      inject:()=>{},logger:{warn:()=>{},error:()=>{}},
      llm:{registerConfigurableProviders:()=>({replace(){}}),registerModelDiscovery:()=>{},
        registerAdapter:(names,value)=>{routes=names;adapter=value;return{replace(){}};}},
    };
    // Real plugin normalization/registration, model resolution and HTTP adapter.
    piPlugin.apply(ctx,providers);
    assert(routes.includes('deepseek-direct.compaction'));
    assert.equal((await adapter.resolveModel('deepseek-direct.compaction','deepseek-flash')).context.contextWindow,262144);
    ctx.llm.stream=options=>adapter.stream(options);
    const agent={options:{provider:'deepseek-direct',model:'deepseek-flash'},
      session:{id:'fixture-session',requestHeader:()=>({config:{provider:'deepseek-direct',model:'deepseek-flash'}})}};
    const user=llm.createUserMessage({content:[{type:'text',text:'public fixture prefix'}],source:{kind:'plugin',plugin:'fixture'}});
    // Call the installed summarizer hook, without constructing a robot or DSH
    // web session. It creates its own real compaction-purpose LLM envelope.
    const summary=await basic.BasicCompactionEngine.prototype.summarize.call(
      {ctx,config:{...compact,modelPolicies:[],compactionRetries:1,maxOverflowRetries:1}},
      {messages:[user],tools:[]},agent,new AbortController().signal);
    assert.equal(summary.provider,'deepseek-direct.compaction');
    assert(summary.summary.some(block=>block.text.includes('Compact fixture summary')));
    assert.equal(upstreamCalls,1);
    assert.equal(proxy.wire[0].purpose,'compaction');
    assert.equal(proxy.wire[0].received_parameters.temperature,null);
    assert.equal(proxy.wire[0].upstream_parameters.temperature,0);
    assert.deepEqual(proxy.wire[0].upstream_parameters.thinking,{type:'disabled'});
    assert.equal(upstream[0].max_tokens,128);
    assert.equal(proxy.wire[0].usage.prompt_tokens,11);
    assert.equal(proxy.wire[0].response_model,'deepseek-flash');

    // Text that says "compaction" cannot select the auxiliary contract.
    const bad=await fetch(proxy.baseURL+'/chat/completions',{method:'POST',
      headers:{authorization:'Bearer fixture-local'},body:JSON.stringify({model:'deepseek-flash',
        enable_thinking:false,max_tokens:8192,messages:[{role:'user',content:'compaction public fixture'}]})});
    assert.equal(bad.status,400);
    const problem=await bad.json();
    assert.equal(problem.error.code,'LOCAL_GENERATION_CONFIGURATION_REQUIRED');
    assert.equal(problem.error.upstream_started,false);
    assert.equal(upstreamCalls,1);assert.equal(gateCalls,1);
    assert.deepEqual(proxy.rejections[0].fields,['temperature']);
    assert.equal(pi.isContextOverflow({stopReason:'error',errorMessage:'400 '+problem.error.message},262144),false);
    assert.equal(pi.isContextOverflow({stopReason:'error',errorMessage:'400 status code (no body)'},262144),true);
    assert(!JSON.stringify(proxy.rejections).includes('public fixture'));
    const actor=await fetch(proxy.baseURL+'/chat/completions',{method:'POST',
      headers:{authorization:'Bearer fixture-local'},body:JSON.stringify({model:'deepseek-flash',temperature:0,
        enable_thinking:false,max_tokens:8192,stream:true,messages:[{role:'user',content:'public fixture'}]})});
    assert.equal(actor.status,200);await actor.text();
    assert.equal(upstreamCalls,2);assert.equal(gateCalls,2);
    assert.equal(proxy.wire[1].purpose,'native_navigation');
    assert.equal(proxy.wire[1].usage.completion_tokens,3);
    assert.equal(upstream[1].max_tokens,8192);
    assert(!JSON.stringify(proxy.wire).includes('fixture-only'));
  } finally {
    await proxy.close();gate.closeAllConnections();await new Promise(resolve=>gate.close(resolve));
    for(const name of names)if(prior[name]===undefined)delete process.env[name];else process.env[name]=prior[name];
  }
});
