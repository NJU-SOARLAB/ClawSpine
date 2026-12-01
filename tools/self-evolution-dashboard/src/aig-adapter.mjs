/** Upstream API Checker HTTP/SSE boundary. No probe algorithms live here.
 * Interface: check({route,apiKey,algorithm,manual,onProgress}) -> structured result.
 */
import {isIP} from 'node:net';
import {randomUUID} from 'node:crypto';
export const AIG_PROBES=['models','liveness','identity','glitch_fingerprint','token_delta','echo_rewrite','stream_integrity','context_canary'];
export const AIG_UPSTREAM_REVISION='f09b267fe3ba931ad7079f10f8becc245866dc64';
export function privateCheckerUrl(value){
  const u=new URL(value);let host=u.hostname.replace(/^\[|\]$/g,'');
  if(host==='localhost'){u.hostname='127.0.0.1';host='127.0.0.1';}
  const [a,b]=host.split('.').map(Number);
  const local=host==='::1'||isIP(host)===4&&(a===127||a===10||a===172&&b>=16&&b<=31||a===192&&b===168||a===100&&b>=64&&b<=127)||isIP(host)===6&&/^f[cd]/i.test(host);
  if(!['http:','https:'].includes(u.protocol)||!local||u.username||u.password||u.search||u.hash)throw new Error('AIG_REQUIRES_PRIVATE_LITERAL_ADDRESS');
  return u.href.replace(/\/+$/,'');
}
const number=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;
function sanitize(value,secret,depth=0){
  if(depth>15)return null;
  if(typeof value==='string')return value.replaceAll(secret,'[REDACTED]').slice(0,16000);
  if(value===null||typeof value==='boolean'||typeof value==='number')return value;
  if(Array.isArray(value))return value.slice(0,1000).map(x=>sanitize(x,secret,depth+1));
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).filter(([k])=>!/(key|authorization|password|secret|cookie)/i.test(k)&&!k.includes(secret)).map(([k,v])=>[k,sanitize(v,secret,depth+1)]));
  return null;
}
export function normalizeAIG(result,{complete=false,progress=null,apiKey='__no_key__',algorithm='quick',error=null}={}){
  const safe=sanitize(result||{},apiKey),detail=safe.detail||{},findings=Array.isArray(detail.findings)?detail.findings:[];
  const probes=Object.fromEntries(AIG_PROBES.map(name=>[name,'UNKNOWN']));
  for(const f of findings){if(!AIG_PROBES.includes(f.probe))continue;const severity=String(f.severity).toLowerCase();if(severity==='failed')probes[f.probe]='FAILED';else if(severity==='passed'&&probes[f.probe]!=='FAILED')probes[f.probe]='VERIFIED';}
  for(const p of detail.probe_results||[]){if(!AIG_PROBES.includes(p.name))continue;if(p.ok===false)probes[p.name]='FAILED';else if(p.ok===true&&probes[p.name]!=='FAILED')probes[p.name]='VERIFIED';}
  // A recorded failure survives malformed/truncated transport. A pass requires a complete envelope.
  const failed=safe.overall_verdict==='risk'||findings.some(f=>String(f.severity).toLowerCase()==='failed')||Object.values(probes).includes('FAILED');
  const validSchema=number(safe.score)!==null&&['none','low','medium','high','unknown'].includes(safe.risk_level)&&Array.isArray(detail.findings)&&detail.test_info&&typeof detail.test_info==='object';
  const status=failed?'FAILED':complete&&validSchema&&safe.overall_verdict==='pass'?'VERIFIED':result?'SUSPECT':'UNKNOWN';
  return {adapter_version:1,upstream_revision:AIG_UPSTREAM_REVISION,algorithm,request_purpose:'integrity_probe',serving_integrity_status:status,complete,error,score:number(safe.score),overall_verdict:safe.overall_verdict??null,risk_level:safe.risk_level??null,detail:{findings,test_info:detail.test_info??{},best_model:detail.best_model??null,...(detail.fingerprint?{fingerprint:detail.fingerprint}:{}),...(detail.glitch_fingerprint?{glitch_fingerprint:detail.glitch_fingerprint}:{})},probes,progress,cost:{aig_checker_requests:1,aig_probe_requests:number(progress?.completed),aig_input_tokens:number(detail.test_info?.input_tokens),aig_output_tokens:number(detail.test_info?.output_tokens),aig_cost:null,coverage:'reported_audit_tokens_only',currency:'USD'}};
}
export class AIGAdapter{
  constructor(config,{fetcher=fetch}={}){this.config=config;this.fetcher=fetcher;this.base=privateCheckerUrl(config.base_url);}
  capabilities(){return {quick:true,full:this.config.allow_manual_full===true,pamela:false,qtest:false,reason:'Pinned upstream HTTP API supports quick/full only; PAMELA/QTest require a separately installed adapter.'};}
  async check({route,apiKey,algorithm='quick',manual=false,onProgress=()=>{}}){
    if(!this.config.enabled)throw new Error('AIG_DISABLED');
    if(algorithm!=='quick'&&(!manual||!this.config['allow_manual_'+algorithm]))throw new Error('AIG_ADVANCED_ACTION_REQUIRED');
    if(!['quick','full'].includes(algorithm))throw new Error('AIG_ALGORITHM_NOT_SUPPORTED_BY_SIDECAR');
    if(!apiKey)throw new Error('AIG_CREDENTIAL_UNAVAILABLE');
    let result=null,progress=null,done=false,bad=false,error=null;
    try{
      // Upstream chooses Responses from the full endpoint suffix, not a protocol field.
      const base=route.base_url.replace(/\/+$/,''),target=route.protocol==='responses'&&!base.endsWith('/responses')?base+'/responses':base;
      const response=await this.fetcher(this.base+'/api/v1/relay/check/stream',{method:'POST',headers:{'Content-Type':'application/json',Accept:'text/event-stream','X-Request-ID':randomUUID()},body:JSON.stringify({algorithm,base_url:target,api_key:apiKey,model:route.model,language:'en',...(algorithm==='full'?{iterations:this.config.full_iterations??200}:{})}),redirect:'error',signal:AbortSignal.timeout(this.config.timeout_ms??600000)});
      if(!response.ok||!response.headers.get('content-type')?.includes('text/event-stream'))throw new Error('AIG_HTTP_ERROR');
      const decoder=new TextDecoder();let buffer='',bytes=0;
      const frame=text=>{
        if(!text.trim()||text.startsWith(':')&&!text.includes('\ndata:'))return;
        const lines=text.split(/\r?\n/),event=lines.find(x=>x.startsWith('event:'))?.slice(6).trim(),data=lines.filter(x=>x.startsWith('data:')).map(x=>x.slice(5).trimStart()).join('\n');
        if(!data)return;
        let value;try{value=JSON.parse(data);}catch{bad=true;error='MALFORMED_SSE';return;}
        if(value.status!==0){bad=true;error='UPSTREAM_ERROR';return;}
        if(event==='progress'){
          const p=value.data;progress=Object.fromEntries(['completed','total','success','error'].map(k=>[k,number(p?.[k])]));onProgress(progress);
        }else if(event==='result'){if(result){bad=true;if(normalizeAIG(value.data,{apiKey,algorithm}).serving_integrity_status==='FAILED')result=value.data;return;}if(done)bad=true;result=value.data;if(!result||result.algorithm!==algorithm)bad=true;}
        else if(event==='done'){if(!result||done)bad=true;done=true;}
        else if(event==='error'){bad=true;error='UPSTREAM_ERROR';}
      };
      if(!response.body)throw new Error('EMPTY_STREAM');
      for await(const chunk of response.body){bytes+=chunk.length;if(bytes>(this.config.max_sse_bytes??4194304))throw new Error('SSE_LIMIT');buffer+=decoder.decode(chunk,{stream:true});let m;while((m=/\r?\n\r?\n/.exec(buffer))){frame(buffer.slice(0,m.index));buffer=buffer.slice(m.index+m[0].length);}}
      buffer+=decoder.decode();if(buffer.trim())bad=true;
      if(!done)error??='INCOMPLETE_SSE';
    }catch{error='SIDECAR_UNAVAILABLE_OR_INVALID_STREAM';bad=true;}
    // No request bodies, provider errors, summary text, or raw SSE are persisted.
    return normalizeAIG(result,{complete:done&&!bad,progress,apiKey,algorithm,error});
  }
}
