/** Installed SDK output-clamp regression; local HTTP and synthetic content only. */
import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {navigationModelRows} from '../model-profile.mjs';
import {createTrialProxy} from './trial-proxy.mjs';

const require = createRequire(import.meta.url);
const dsh = createRequire(require.resolve('@deepseek-ai/dsh/package.json'));
const pluginURL = pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm-pi-ai'));
const piPlugin = await import(pluginURL);
const llm = await import(pathToFileURL(dsh.resolve('@deepseek-ai/dsh-llm')));
const {clampMaxTokensToContext} = await import(new URL('../../../@earendil-works/pi-ai/dist/api/simple-options.js', pluginURL));

test('real installed native adapter may lower 8192 within the same frozen output ceiling', async () => {
  const sent = [];
  const gateway = await createTrialProxy({model:'deepseek-flash',credential:'fixture-local',instructions:'public fixture',
    upstreamKey:'fixture-upstream',fetchImpl:async (_url,options)=>{
      sent.push(JSON.parse(options.body));
      return new Response('data: {"id":"fixture","model":"deepseek-flash","choices":[{"index":0,"delta":{"content":"done"},"finish_reason":null}]}\n\ndata: {"id":"fixture","model":"deepseek-flash","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        {headers:{'content-type':'text/event-stream'}});
    }});
  try {
    let adapter;
    piPlugin.apply({get:name=>name==='credentials'?{resolve:async()=>({value:'fixture-local'}),readRecord:async()=>undefined}:undefined,
      inject:()=>{},logger:{warn:()=>{},error:()=>{}},llm:{registerConfigurableProviders:()=>({replace(){}}),
        registerModelDiscovery:()=>{},registerAdapter:(_names,value)=>{adapter=value;return{replace(){}};}}},
      navigationModelRows({model:'deepseek-flash',baseURL:gateway.baseURL}).find(row=>row.id==='llm-pi-ai').config);
    const text='x'.repeat(1_000_000);
    const expected=clampMaxTokensToContext({contextWindow:262144},{messages:[{role:'user',content:text,timestamp:0}]},8192);
    assert.equal(expected,8048,'installed SDK context reservation reduces the upper bound');
    const message=llm.createUserMessage({content:[{type:'text',text}],source:{kind:'plugin',plugin:'fixture'}});
    for await (const _chunk of adapter.stream({provider:'deepseek-direct',model:'deepseek-flash',temperature:0,
      reasoningEffort:'off',maxTokens:8192,messages:[message],signal:new AbortController().signal})) {}
    assert.equal(sent.length,1);
    assert.equal(sent[0].max_tokens,expected);
    assert.equal(sent[0].model,'deepseek-flash');assert.equal(sent[0].temperature,0);
    assert.deepEqual(sent[0].thinking,{type:'disabled'});
    assert.equal(gateway.wire[0].max_tokens,expected);assert.equal(gateway.wire[0].max_tokens_cap,8192);
    assert.equal(gateway.wire[0].upstream_parameters.max_tokens,expected);
    assert(gateway.wire[0].response_bytes>0);assert.equal(gateway.rejections.length,0);
  } finally {await gateway.close();}
});

test('route ceilings, unambiguous token fields and fixed generation identity remain enforced', async () => {
  const sent=[];
  const gateway=await createTrialProxy({model:'deepseek-flash',credential:'fixture-local',instructions:'public fixture',
    upstreamKey:'fixture-upstream',compaction:{maxTokens:128},fetchImpl:async (_url,options)=>{
      sent.push(JSON.parse(options.body));return Response.json({model:'deepseek-flash'});
    }});
  const base={model:'deepseek-flash',temperature:0,enable_thinking:false,messages:[{role:'user',content:'PRIVATE_PROMPT_SENTINEL'}]};
  const request=async (parameters,url=gateway.baseURL)=>{
    const response=await fetch(url+'/chat/completions',{method:'POST',headers:{authorization:'Bearer fixture-local'},body:JSON.stringify({...base,...parameters})});
    const body=await response.json();return {status:response.status,body};
  };
  try {
    for(const tokens of [1,8192])assert.equal((await request({max_tokens:tokens})).status,200);
    assert.equal((await request({max_completion_tokens:17})).status,200);
    assert.equal(sent.at(-1).max_completion_tokens,17);assert.equal(sent.at(-1).max_tokens,undefined);
    for(const tokens of [1,128])assert.equal((await request({max_tokens:tokens},gateway.compactionBaseURL)).status,200);
    const accepted=sent.length;
    const invalid=[{}, {max_tokens:0}, {max_tokens:-1}, {max_tokens:1.5}, {max_tokens:8193},
      {max_tokens:Number.MAX_SAFE_INTEGER+1}, {max_tokens:null}, {max_tokens:'PRIVATE_TOKEN_SENTINEL'},
      {max_tokens:{secret:'PRIVATE_TOKEN_SENTINEL'}}, {max_tokens:8,max_completion_tokens:8},
      {max_tokens:8,max_completion_tokens:9}, {max_tokens:8,max_completion_tokens:null},
      {max_tokens:8,model:'different-model'}, {max_tokens:8,temperature:1},
      {max_tokens:8,enable_thinking:true}, {max_tokens:8,tool_choice:'required'}];
    for(const parameters of invalid){
      const response=await request(parameters);assert.equal(response.status,400,JSON.stringify(parameters));
      assert.equal(response.body.error.code,'LOCAL_GENERATION_CONFIGURATION_REQUIRED');
      assert.equal(response.body.error.upstream_started,false);
    }
    assert.equal((await request({max_tokens:129},gateway.compactionBaseURL)).status,400);
    assert.equal(sent.length,accepted,'rejected requests never reach the provider');
    assert.deepEqual(gateway.rejections.at(-1).token_limits,{max_tokens:129,max_completion_tokens:null,cap:128});
    assert.deepEqual(gateway.rejections.find(row=>row.token_limits.max_tokens===8193).token_limits,
      {max_tokens:8193,max_completion_tokens:null,cap:8192});
    const audit=JSON.stringify(gateway.rejections);
    for(const secret of ['PRIVATE_PROMPT_SENTINEL','PRIVATE_TOKEN_SENTINEL','fixture-upstream','fixture-local'])assert(!audit.includes(secret));
    assert(gateway.rejections.every(row=>Object.values(row.token_limits).every(value=>value===null||typeof value==='number')));
  } finally {await gateway.close();}
});
