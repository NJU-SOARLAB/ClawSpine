import {evaluateAIGPolicy} from './integrity-policy.mjs';
import {routeCredential} from './integrity-credentials.mjs';
import {AIGAdapter} from './aig-adapter.mjs';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {provenance} from './integrity.mjs';
import {createProbeClient} from './integrity-provider.mjs';
export function modelTrace(input,{python='python3'}={}){return new Promise((resolve,reject)=>{const child=spawn(python,[fileURLToPath(new URL('../vendor/modeltrace/bridge.py',import.meta.url))],{stdio:['pipe','pipe','pipe']});let out='';const timer=setTimeout(()=>child.kill(),30000);child.stdout.on('data',b=>{out+=b;if(out.length>4000000)child.kill();});child.stderr.resume();child.on('error',()=>{clearTimeout(timer);reject(new Error('MODELTRACE_UNAVAILABLE'));});child.on('close',code=>{clearTimeout(timer);try{if(code!==0)throw Error();resolve(JSON.parse(out));}catch{reject(new Error('MODELTRACE_UNAVAILABLE'));}});child.stdin.on('error',()=>{});child.stdin.end(JSON.stringify(input));});}
export class IntegrityScheduler{
  constructor(guard,{clientFactory=createProbeClient,trace,aigAdapter}={}){this.guard=guard;this.clientFactory=clientFactory;this.trace=trace||(input=>modelTrace(input,{python:guard.config.modeltrace.python_executable}));this.aig=aigAdapter||new AIGAdapter(guard.config.aig);this.running=new Set();}
  route(e){return this.guard.config.routes.find(r=>{
    if(r.model!==e.requested_model||r.protocol!==e.protocol)return false;
    let key;try{key=routeCredential(r);}catch{return false;}
    return provenance({base_url:r.base_url,api_key:key,requested_model:r.model,protocol:r.protocol}).route_fingerprint===e.route_fingerprint;
  });}
  async tick(){
    if(!this.guard.config.enabled)return;
    this.guard.expire();
    for(const e of this.guard.snapshot().epochs)if(this.guard.due(e)&&!this.running.has(e.epoch_id)){
      const route=this.route(e);if(!route)continue;
      if(route.verification_mode==='relaxed'&&route.trusted_official===true&&!this.guard.config.trusted_official_endpoints.active_check)continue;
      const pending=this.guard.checks.get(e.epoch_id);
      await this.verify(e.epoch_id,{reason:pending&&['INTERRUPTED','RETRY_PENDING'].includes(pending.status)?(pending.reason==='manual'?'anomaly':pending.reason):!e.last_attempt_at?'new_route':e.anomalies.length?'anomaly':'periodic'});
    }
  }
  async verify(id,{reason='manual',algorithm='quick',traceMode}={}){
    if(!['new_route','periodic','anomaly','manual'].includes(reason))throw new Error('Invalid verification reason');
    if(algorithm!=='quick'&&(reason!=='manual'||!this.guard.config.aig['allow_manual_'+algorithm]))throw new Error('AIG_ADVANCED_ACTION_REQUIRED');
    if(!['quick','full'].includes(algorithm))throw new Error('AIG_ALGORITHM_NOT_SUPPORTED_BY_SIDECAR');
    if(traceMode&&!['FAST','FULL'].includes(traceMode))throw new Error('INVALID_TRACE_MODE');
    if(this.running.has(id))return {status:'ALREADY_RUNNING'};
    const epoch=this.guard.epoch(id);if(!epoch)throw new Error('Unknown epoch');
    if(!this.guard.inScope(epoch.requested_model))throw new Error('MODEL_OUTSIDE_INTEGRITY_SCOPE');
    const route=this.route(epoch);if(!route)throw new Error('EXACT_ROUTE_CREDENTIAL_BINDING_MISSING');
    const job=this.guard.checks.claim(id,reason);if(!job)return {status:'ALREADY_RUNNING'};
    this.running.add(id);let completed=false;
    try{
      const c=this.guard.config;
      const runTrace=async count=>{
        try{
          const challenge=await this.trace({action:'challenges',count});
          if(!challenge.models.includes(route.model))return {used_outputs:0,results:[],reason:'MODEL_NOT_IN_BANK'};
          const client=this.clientFactory(route),outputs=[];
          for(const q of challenge.challenges){const r=await this.call(id,'modeltrace',()=>client.complete(q.prompt,{max_output_tokens:c.modeltrace.max_output_tokens}),job.token);outputs.push({...q,text:r.output});}
          return await this.trace({action:'analyze',outputs});
        }catch{return {used_outputs:0,results:[],reason:'MODELTRACE_UNAVAILABLE'};}
      };
      const runAIG=async()=>{
        if(!c.aig.enabled)return null;
        let result;
        try{result=await this.aig.check({route,apiKey:routeCredential(route),algorithm,manual:reason==='manual',onProgress:p=>this.guard.aigProgress(id,p)});}
        catch{result={serving_integrity_status:'UNKNOWN',complete:false,error:'AIG_UNAVAILABLE',algorithm,cost:{aig_probe_requests:null,aig_input_tokens:null,aig_output_tokens:null,aig_cost:null}};}
        this.guard.recordAIG(id,result);return result;
      };
      let mode=traceMode||(['anomaly','manual'].includes(reason)?'FULL':'FAST');
      // Periodic Quick explicitly includes AIG only when enabled by its controller-owned task.
      let result=await runTrace(mode==='FULL'?c.modeltrace.full_queries:c.modeltrace.fast_queries);
      let aig=(reason==='new_route'&&c.aig.run_on_new_route||reason==='anomaly'&&c.aig.run_on_anomaly||reason==='manual'||reason==='periodic'&&c.aig.periodic_check===true)?await runAIG():null;
      let record=this.guard.verify(id,mode,result,aig,{check_token:job.token});
      if(reason!=='periodic'&&mode==='FAST'&&(record.verdict==='FAST_SUSPECT'||['SUSPECT','FAILED'].includes(evaluateAIGPolicy(aig,c.decision_policy).serving_integrity_status))){
        if(!aig&&c.aig.run_on_anomaly)aig=await runAIG();
        result=await runTrace(c.modeltrace.full_queries);record=this.guard.verify(id,'FULL',result,aig,{check_token:job.token});
      }
      completed=record.verdict!=='MODELTRACE_INCONCLUSIVE'&&(!aig||aig.complete!==false);
      if(completed){const current=this.guard.epoch(id);current.anomaly_checked=createHash('sha256').update(JSON.stringify(current.anomalies)).digest('hex');this.guard.save(current);}
      return record;
    }finally{this.guard.checks.finish(job,completed);this.running.delete(id);}
  }
  async call(id,kind,fn,check_token){const receipt=this.guard.startProbe(id,kind,check_token);try{const r=await fn();this.guard.finishProbe(receipt,r);return r;}catch(e){this.guard.finishProbe(receipt,{status:'ERROR'});throw e;}}
}
