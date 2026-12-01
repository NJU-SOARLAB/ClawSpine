// Prospective diagnostic helper. No active/frozen worker imports this file.
import {spawn} from 'node:child_process';
import {writeFileSync,renameSync} from 'node:fs';
export async function boundedCommand(command,args,{signal,timeoutMs=120000,killGraceMs=1000,receiptPath,maxBytes=32768}={}) {
 if(!receiptPath || !Number.isInteger(maxBytes) || maxBytes<1 || maxBytes>65536) throw new Error('PRIVATE_RECEIPT_REQUIRED');
 const started=new Date().toISOString();let tail=Buffer.alloc(0),reason=null,termTimer;
 const child=spawn(command,args,{detached:true,stdio:['ignore','pipe','pipe']});
 const append=b=>{tail=Buffer.concat([tail,b]);if(tail.length>maxBytes)tail=tail.subarray(-maxBytes);};
 child.stdout.on('data',append);child.stderr.on('data',append);
 const kill=s=>{try{process.kill(-child.pid,s);}catch{}};
 const abort=()=>{if(reason)return;reason='ABORTED';kill('SIGTERM');termTimer=setTimeout(()=>kill('SIGKILL'),killGraceMs);};
 const timer=setTimeout(()=>{if(reason)return;abort();reason='TIMEOUT';},timeoutMs);
 signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)abort();
 const result=await new Promise(resolve=>{child.once('error',e=>resolve({exit_code:null,signal:null,spawn_error:e.code??'SPAWN_ERROR'}));child.once('close',(code,sig)=>resolve({exit_code:code,signal:sig,spawn_error:null}));});
 clearTimeout(timer);clearTimeout(termTimer);signal?.removeEventListener('abort',abort);
 // Always reap descendants before returning; command argv/env are deliberately omitted.
 kill('SIGKILL');
 const receipt={schema:'navigation.private-bootstrap-diagnostic.v1',started_at:started,ended_at:new Date().toISOString(),...result,abort_reason:reason,output_tail:tail.toString('utf8'),output_bytes:tail.length,private_only:true};
 const tmp=receiptPath+'.'+process.pid+'.tmp';writeFileSync(tmp,JSON.stringify(receipt)+'\n',{mode:0o600});renameSync(tmp,receiptPath);
 if(result.exit_code!==0||reason||result.spawn_error)throw new Error(reason==='TIMEOUT'?'BOOTSTRAP_TIMEOUT':reason?'BOOTSTRAP_ABORTED':result.spawn_error?'BOOTSTRAP_PROCESS_FAILED':'BOOTSTRAP_COMMAND_FAILED');
 return receipt;
}
