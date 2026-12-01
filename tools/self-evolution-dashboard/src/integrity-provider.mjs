/** Lowest-level probe adapter; no agent prompts, memory, tools, or implicit protocol fallback. */
import {routeCredential} from './integrity-credentials.mjs';
import {performance} from 'node:perf_hooks';
export function normalizeUsage(u){return {input_tokens:u?.prompt_tokens??u?.input_tokens??null,output_tokens:u?.completion_tokens??u?.output_tokens??null,total_tokens:u?.total_tokens??null};}
export function createProbeClient(route,fetcher=fetch){
  const key=routeCredential(route);
  if(!key)throw new Error('CREDENTIAL_UNAVAILABLE');
  const base=route.base_url.replace(/\/+$/,''),protocol=route.protocol;
  if(!['chat_completions','responses','anthropic'].includes(protocol))throw new Error('UNSUPPORTED_PROTOCOL');
  const headers={'Content-Type':'application/json',...(protocol==='anthropic'?{'x-api-key':key,'anthropic-version':'2023-06-01'}:{Authorization:'Bearer '+key})};
  return {
    async complete(prompt,{max_output_tokens=4096,temperature,tools}={}){
      const body={model:route.model,stream:false};
      if(protocol==='responses'){body.store=false;if(route.reasoning_effort)body.reasoning={effort:route.reasoning_effort};}
      if(protocol==='responses'){body.input=[{role:'user',content:prompt}];body.max_output_tokens=max_output_tokens;}
      else {body.messages=[{role:'user',content:prompt}];body[protocol==='anthropic'?'max_tokens':'max_completion_tokens']=max_output_tokens;}
      if(tools?.length){if(protocol!=='responses')throw new Error('CANARY_TOOL_PROTOCOL_UNSUPPORTED');body.tools=tools;body.tool_choice='required';body.parallel_tool_calls=false;}
      if(temperature!=null&&route.supports_temperature!==false)body.temperature=temperature;
      const start=performance.now();
      const r=await fetcher(base+({chat_completions:'/chat/completions',responses:'/responses',anthropic:'/messages'})[protocol],{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(120000),redirect:'error'});
      if(!r.ok)throw new Error('UPSTREAM_HTTP_'+r.status);
      const text=await r.text(),latency_ms=performance.now()-start;
      const b=JSON.parse(text),u=normalizeUsage(b.usage);
      return {status:'PASS',tool_calls:protocol==='responses'?(b.output||[]).filter(x=>x.type==='function_call').map(x=>({name:x.name,arguments:x.arguments,call_id:x.call_id})):[],output:protocol==='responses'?(b.output||[]).flatMap(x=>x.content||[]).filter(x=>x.type==='output_text').map(x=>x.text).join(''):protocol==='anthropic'?(b.content||[]).filter(x=>x.type==='text').map(x=>x.text).join(''):b.choices?.[0]?.message?.content??'',model:b.model??null,response_id:b.id??null,finish_reason:b.choices?.[0]?.finish_reason??b.stop_reason??b.status??null,latency_ms,http_status:r.status,...u};
    }
  };
}
