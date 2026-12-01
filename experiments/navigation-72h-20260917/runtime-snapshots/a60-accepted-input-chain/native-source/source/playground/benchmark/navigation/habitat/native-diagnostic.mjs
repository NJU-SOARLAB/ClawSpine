/** Fresh DEV native I/O diagnostic. No benchmark retry and no outer body actions. */
import {readFileSync} from 'node:fs';
import {setTimeout as delay} from 'node:timers/promises';
import {createHash} from 'node:crypto';
import {EXACT_MODELS, IMMUTABLE_DEADLINE, nativeTurnEnded} from './native-trial.mjs';
const need=(ok,code)=>{if(!ok)throw new Error(code);};
export function diagnosticLaunch(trial,env=process.env,now=Date.now()) {
  need(trial.schema==='navigation.native-io-diagnostic.v1'&&trial.mode==='unscored_diagnostic'&&trial.scored===false&&trial.cohort==='dev','DIAGNOSTIC_SCOPE_REQUIRED');
  need(EXACT_MODELS.includes(trial.model)&&trial.deadline===IMMUTABLE_DEADLINE,'DIAGNOSTIC_MODEL_DEADLINE');
  need(trial.wall_seconds===180&&trial.startup_seconds===180&&trial.cleanup_seconds===60,'DIAGNOSTIC_BUDGET_CHANGED');
  need(env.NAVIGATION_SCHEDULER_JOB_ID&&env.NAVIGATION_RUN_ID===trial.run_id&&env.NAVIGATION_NATIVE_IO_ATTEMPT===trial.attempt_id&&env.NAVIGATION_RUNTIME_SOURCE_SHA256===trial.runtime_source_sha256,'DIAGNOSTIC_ASSIGNMENT_MISMATCH');
  need(/^[a-f0-9]{64}$/.test(trial.runtime_source_sha256)&&trial.trial_id.startsWith('native-io-a17-')&&trial.unit_id.startsWith('native-io-a17-'),'DIAGNOSTIC_FRESH_ID_REQUIRED');
  const hardEnd=Math.min(Date.parse(env.NAVIGATION_JOB_DEADLINE??''),Date.parse(trial.deadline));
  need(Number.isFinite(hardEnd)&&hardEnd<=Date.parse(trial.deadline)&&now+420000<=hardEnd,'INSUFFICIENT_BOUNDED_JOB_TIME');
  return {hardEnd,totalMs:420000};
}
export async function dispatchDiagnostic({trial,instructions,sessionId,client,admin,signal,onSnapshot,onIngress,now=()=>Date.now(),sleep=delay}) {
  const sha= s=>createHash('sha256').update(s).digest('hex');
  need(sha(instructions)===trial.prompt_sha256,'DIAGNOSTIC_PROMPT_CHANGED');
  await admin.request('admit');
  const start=now();const accepted=await client.prompt(sessionId,instructions,{mode:'queue',signal});
  await onIngress({request_id:accepted.requestId,prompt_sha256:sha(instructions),source:'native-session-user-prompt',scope:'native_io_diagnostic'});
  try {
    while(now()-start<trial.wall_seconds*1000) {
      signal.throwIfAborted();
      const snapshot=await client.snapshot(sessionId,{maxMessages:10000,signal});await onSnapshot(snapshot);
      if(nativeTurnEnded(snapshot,accepted.requestId))return {status:'model_ended',delivered_subgoals:0};
      await sleep(500,undefined,{signal});
    }
    return {status:'timeout',delivered_subgoals:0};
  } finally {await client.cancel(sessionId).catch(()=>{});}
}
