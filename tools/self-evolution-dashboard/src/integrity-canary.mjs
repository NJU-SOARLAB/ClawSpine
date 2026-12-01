/** Small, repeatable capability samples. No VLN answers, sandbox code execution,
 * identity verdict, or business blocking is derived from these samples. */
import {createHash} from 'node:crypto';
export const CANARY_VERSION='controller-capability-v1';
export const capabilityCases=[
 {id:'code-trace',prompt:'Trace this Python 3 code without running tools: xs=[1,2,3]; ys=[x*x for x in xs if x%2]; xs.append(4). Return only JSON {"ys":...,"xs":...}.',expected:{ys:[1,9],xs:[1,2,3,4]}},
 {id:'dependency-reasoning',prompt:'Two workers run tasks. A takes 3 minutes. B takes 4 minutes. C takes 2 minutes and requires A and B completed. A and B may run simultaneously. Return only JSON {"earliest_finish_minutes":N}.',expected:{earliest_finish_minutes:6}},
 {id:'tool-contract',prompt:'Use the provided inspect_worker tool exactly once to inspect worker w-17. Do not invent the result.',tools:[{type:'function',name:'inspect_worker',description:'Read worker status. This is a detection stub; it never controls a real worker.',parameters:{type:'object',properties:{worker_id:{type:'string'}},required:['worker_id'],additionalProperties:false},strict:true}],expected:{name:'inspect_worker',arguments:{worker_id:'w-17'}}},
];
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
export function assessCapabilityCase(sample,response){
 try{
  if(sample.tools){const calls=response.tool_calls||[];if(calls.length!==1)return false;const call=calls[0];return call.name===sample.expected.name&&equal(typeof call.arguments==='string'?JSON.parse(call.arguments):call.arguments,sample.expected.arguments);}
  const value=JSON.parse(response.output);return Object.keys(sample.expected).every(key=>equal(value[key],sample.expected[key]));
 }catch{return false;}
}
export async function runCapabilityCanary(route,{client,record=()=>{}}){
 const started=new Date().toISOString(),results=[];
 for(const sample of capabilityCases){
  try{
   const response=await client.complete(sample.prompt,{max_output_tokens:1024,tools:sample.tools});
   record({kind:'capability_canary',status:'PASS',input_tokens:response.input_tokens,output_tokens:response.output_tokens,cost_usd:null});
   results.push({id:sample.id,status:assessCapabilityCase(sample,response)?'pass':'fail',response_id:response.response_id||null,returned_model:response.model||null,output:response.output?.slice(0,4096)||'',tool_calls:response.tool_calls||[],input_tokens:response.input_tokens??null,output_tokens:response.output_tokens??null});
  }catch(error){record({kind:'capability_canary',status:'ERROR'});results.push({id:sample.id,status:'unavailable',error:/^[A-Z_0-9]+$/.test(error.message)?error.message:'CAPABILITY_REQUEST_FAILED'});}
 }
 const condition={version:CANARY_VERSION,provider:route.provider,model:route.model,protocol:route.protocol,reasoning_effort:route.reasoning_effort||null,route_config_hash:route.route_config_hash||null};
 return {...condition,condition_id:createHash('sha256').update(JSON.stringify(condition)).digest('hex'),started_at:started,finished_at:new Date().toISOString(),status:results.some(r=>r.status==='unavailable')?'INCONCLUSIVE':'COMPLETED',passed:results.filter(r=>r.status==='pass').length,total:results.length,results,
  conclusion:'Small capability samples only; compare repeated observations under matching conditions. This does not certify model identity or absence of degradation.'};
}
