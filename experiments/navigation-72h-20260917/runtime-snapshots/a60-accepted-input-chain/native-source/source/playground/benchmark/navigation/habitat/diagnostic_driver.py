"""One registered <=900s worker, two isolated sequential native diagnostics; no retries."""
import argparse,hashlib,json,os,signal,subprocess,time
from datetime import datetime,timezone
from pathlib import Path
from diagnostic_setup import verify_diagnostic
from baseline_batch import read_bound,DEADLINE

def save(path,value):
 with path.open('x') as f:os.fchmod(f.fileno(),0o600);json.dump(value,f,indent=2);f.write('\n')
def binding(path):return {'path':str(path.resolve()),'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}
def need(ok,code):
 if not ok:raise ValueError(code)
def validate_schedule(schedule,join,env,now):
 need(schedule['deadline']==DEADLINE and schedule['gpus']==1 and schedule['wall_seconds']==900,'DIAGNOSTIC_CEILING_CHANGED')
 need(join['run_id']==schedule['run_id'] and join['attempt_id']==schedule['attempt_id'] and str(join['job_id'])==env.get('NAVIGATION_SCHEDULER_JOB_ID') and join['gpus']==1 and join['wall_seconds']==900 and join['cluster']=='aliyun_sh_h100','DIAGNOSTIC_REGISTRY_JOIN_REQUIRED')
 end=datetime.fromisoformat(join['deadline']).timestamp();need(now+900<=end<=datetime.fromisoformat(DEADLINE).timestamp(),'DIAGNOSTIC_DEADLINE_INSUFFICIENT')
 rows=schedule['instances'];need(len(rows)==2 and {r['model'] for r in rows}=={'qwen3.8-flash','deepseek-v4.1-flash'},'DIAGNOSTIC_PAIR_REQUIRED')
 for key in ('trial_id','unit_id','actor_uid'):need(len({r[key] for r in rows})==2,'DIAGNOSTIC_ISOLATION_REQUIRED')
 return end

def main(schedule_path,join_path,output):
 os.umask(0o077);plan=json.loads(Path(schedule_path).read_text());schedule=read_bound(plan['schedule']);join=json.loads(Path(join_path).read_text())
 need(join['dispatch_plan']==binding(Path(schedule_path)) and join['schedule']==plan['schedule'],'DIAGNOSTIC_SCHEDULE_JOIN_CHANGED')
 need(set(plan['configurations'])=={r['trial_id'] for r in schedule['instances']},'DIAGNOSTIC_CONFIG_SET_CHANGED')
 for row in schedule['instances']:row['configuration']=plan['configurations'][row['trial_id']]
 end=validate_schedule(schedule,join,os.environ,time.time());out=Path(output);out.mkdir(parents=True,exist_ok=False,mode=0o700)
 started=time.monotonic();rows=[dict(trial_id=r['trial_id'],model=r['model'],state='NOT_RUN',reason='PLANNED') for r in schedule['instances']]
 def checkpoint():
  tmp=out/'outcomes.tmp';tmp.write_text(json.dumps({'planned':2,'scored':False,'rows':rows,'elapsed_seconds':time.monotonic()-started}));tmp.replace(out/'outcomes.private.json')
 checkpoint()
 # Hardware observation is worker-side only. It cannot itself establish renderer/native health.
 p=subprocess.run(['nvidia-smi','--query-gpu=index,uuid,name,driver_version','--format=csv,noheader'],capture_output=True,text=True,timeout=10)
 need(p.returncode==0,'DIAGNOSTIC_GPU_OBSERVATION_FAILED');save(out/'hardware.private.json',{'observed_at':datetime.now(timezone.utc).isoformat(),'job_id':str(join['job_id']),'devices':p.stdout.strip().splitlines(),'native_ready':False})
 for idx,row in enumerate(schedule['instances']):
  if time.monotonic()-started>465 or time.time()+425>end:
   rows[idx].update(reason='INSUFFICIENT_REMAINING_BUDGET');checkpoint();continue
  read_bound(row['configuration']);trial,*_=verify_diagnostic(row['configuration']['path'])
  need(all(trial[k]==row[k] for k in ('trial_id','unit_id','model','actor_uid')),'DIAGNOSTIC_CONFIG_ASSIGNMENT_CHANGED')
  env=dict(os.environ,NAVIGATION_RUN_ID=schedule['run_id'],NAVIGATION_NATIVE_IO_ATTEMPT=schedule['attempt_id'],NAVIGATION_RUNTIME_SOURCE_SHA256=trial['runtime_source_sha256'],NAVIGATION_JOB_DEADLINE=join['deadline'])
  target=out/('s'+str(idx));rows[idx].update(state='RUNNING',reason=None);checkpoint()
  with (out/f's{idx}.private.log').open('xb') as log:
   child=subprocess.Popen([env['PUBLIC_NODE'],str(Path(__file__).with_name('native-trial.mjs')),row['configuration']['path'],str(target)],env=env,stdout=log,stderr=subprocess.STDOUT,start_new_session=True)
   try:code=child.wait(timeout=425)
   except subprocess.TimeoutExpired:
    os.killpg(child.pid,signal.SIGKILL);code=child.wait();rows[idx]['reason']='OUTER_INSTANCE_TIMEOUT'
  receipt_path=target/'receipt.private.json';receipt=json.loads(receipt_path.read_text()) if receipt_path.exists() else {}
  rows[idx].update(state='TERMINAL',exit_code=code,worker_status=receipt.get('status','MISSING'),released=receipt.get('released',False),collection_error=receipt.get('collection_error'))
  names={'trace':'native-follow.private.json','wire':'generation-wire.private.json','body':'bound-body.private.json','attachments':'attachments.private.json','worker':'receipt.private.json'}
  if all((target/name).is_file() for name in names.values()):
   bundle={'files':{k:binding(target/name) for k,name in names.items()}};save(target/'bundle.private.json',bundle)
   from native_evidence import validate_bundle
   expected={**receipt.get('binding',{}),'model':trial['model'],'provider':'bailian-token-plan'}
   validation=validate_bundle(expected,bundle['files']);save(target/'validation.private.json',validation);rows[idx]['component_status']=validation['status']
  else:rows[idx]['component_status']='UNKNOWN'
  checkpoint()
 return rows
if __name__=='__main__':
 p=argparse.ArgumentParser();p.add_argument('schedule');p.add_argument('registry_join');p.add_argument('output');a=p.parse_args();main(a.schedule,a.registry_join,a.output)
