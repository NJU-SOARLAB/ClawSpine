"""Finite natural-idle reload and runtime hash witness; never resume a SID."""
import argparse
import fcntl
import os
from pathlib import Path
import time
from benchmark_cycle import read, save, sha, utc

FILES=['supervisor.py','research_cycle.py','benchmark_cycle.py','navigation_benchmark.py','benchmark_trends.py','benchmark-cycle-config.json']

def activate(root, proof, wait_seconds=0):
 root=Path(root).resolve();proof=Path(proof).resolve()
 end=time.monotonic()+wait_seconds
 with (root/'control/supervisor-reload.lock').open('a') as lock:
  try:fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
  except BlockingIOError:
   result={'status':'pending_other_activation_owner','at':utc()};save(proof,result);return result
  sessions=read(root/'control/phase-sessions.json',{})
  expected={name:sha(root/'control'/name) for name in FILES}
  while True:
   cfg=read(root/'control/supervisor.json',{})
   if cfg.get('mode')!='autonomous' or cfg.get('pause_current'):
    result={'status':'pending_operator_stop_preserved','at':utc(),'mode':cfg.get('mode')};save(proof,result);return result
   if any(sha(root/'control'/name)!=value for name,value in expected.items()):
    result={'status':'pending_source_changed_revalidate','at':utc()};save(proof,result);return result
   from idle_reload_supervisor import reload
   result=reload(str(proof.with_name('idle-reload-receipt.json')))
   if result['status']=='activated':
    for _ in range(30):
     runtime=read(root/'control/supervisor-runtime.json',{})
     if runtime.get('pid')==result['new_pid'] and all(runtime.get('source_sha256',{}).get(k)==v for k,v in expected.items()):break
     time.sleep(0.2)
    after=read(root/'control/phase-sessions.json',{})
    verified=(runtime.get('pid')==result['new_pid'] and all(runtime.get('source_sha256',{}).get(k)==v for k,v in expected.items())
      and all(after.get(k,{}).get('session_id')==v['session_id'] for k,v in sessions.items()))
    proof_value={'status':'activated_verified' if verified else 'pending_runtime_witness','at':utc(),
      'old_pid':result['old_pid'],'new_pid':result['new_pid'],'runtime_pid':runtime.get('pid'),
      'expected_source_sha256':expected,'loaded_source_sha256':{k:runtime.get('source_sha256',{}).get(k) for k in FILES},
      'phase_sids_before':{k:v['session_id']for k,v in sessions.items()},'phase_sids_after':{k:v['session_id']for k,v in after.items()},
      'same_phase_sids':all(after.get(k,{}).get('session_id')==v['session_id'] for k,v in sessions.items()),
      'active_review':{k:read(root/'control/active-review.json',{}).get(k)for k in ['review_id','status','benchmark_checkpoint_id','session_id']},
      'native_submissions_by_maintenance':0}
    save(proof,proof_value);return proof_value
   result.update(at=utc(),expected_source_sha256=expected,next_action='Run this finite helper after the original supervisor has no child; do not resume or interrupt primary')
   save(proof,result)
   if time.monotonic()>=end:return result
   time.sleep(min(5,max(0,end-time.monotonic())))

if __name__=='__main__':
 p=argparse.ArgumentParser(description=__doc__);p.add_argument('--root',type=Path,default=Path(__file__).resolve().parents[1]);p.add_argument('--proof',type=Path,required=True);p.add_argument('--wait-seconds',type=int,default=0);a=p.parse_args()
 import json
 print(json.dumps(activate(a.root,a.proof,a.wait_seconds)))
