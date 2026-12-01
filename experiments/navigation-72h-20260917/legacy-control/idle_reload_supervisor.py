#!/usr/bin/env python3
"""Activate prepared routing only when the supervisor owns no active child."""
import hashlib,json,os,signal,subprocess,sys
from pathlib import Path
from supervisor import ROOT,read,save,now
from model_routing import select

def reload(proof,resume_maintenance=False):
 unit=read(ROOT/'control/supervisor-unit.json')['service']
 props=dict(x.split('=',1) for x in subprocess.check_output(['systemctl','--user','show',unit,'-p','MainPID','-p','ControlGroup'],text=True).splitlines())
 pid=int(props['MainPID']);group=Path('/sys/fs/cgroup'+props['ControlGroup'])/'cgroup.procs'
 active=read(ROOT/'control/active-review.json',{})
 if active.get('status') not in {'completed','failed'} or group.read_text().split()!=[str(pid)]:
  return {'status':'waiting_for_natural_idle','active_review':active.get('review_id')}
 os.kill(pid,signal.SIGSTOP)
 try:
  assert group.read_text().split()==[str(pid)],'Child appeared before freeze; refusing reload'
  assert read(ROOT/'control/active-review.json',{}).get('status') in {'completed','failed'}
  # A role that completed under the old code may have unvalidated prose in live state.
  current=read(ROOT/'control/active-review.json',{})
  if current.get('task_kind')=='analysis' and not current.get('analysis_publication_validation'):
   from analysis_evidence import scoped_packet,safe_result
   work=ROOT/'control/reviews'/current['review_id']
   raw=current.get('result',{})
   safe,validation=safe_result(raw,scoped_packet(ROOT,read(work/'input-snapshot.json',{})),str(work/'post-review-analysis-result.json'),str(work/'post-review-analysis-validation.json'))
   save(work/'post-review-analysis-result.json',raw)
   save(work/'post-review-analysis-validation.json',validation)
   current.update(result=safe,analysis_publication_validation=validation,next_review_at=now())
   save(ROOT/'control/active-review.json',current)
   run=read(ROOT/'run.json');run['monitoring']={**run.get('monitoring',{}),'reason':safe['summary'][:500]}
   save(ROOT/'run.json',run)
  sessions=read(ROOT/'control/phase-sessions.json',{})
  before=read(ROOT/'control/supervisor.json',{})
  if resume_maintenance:
   assert before.get('mode')=='maintenance' and before.get('maintenance_reason'),'Explicit maintenance hold required'
   assert read(ROOT/'control/research-cycle-request.json',{}).get('event_id'),'User-authorized pending research request required'
   before={**before,'mode':'autonomous','maintenance_completed_at':now()}
  assert before.get('mode')=='autonomous','Preserve operator or budget stop'
  cfg=select(before,'development');cfg.update(configuration_applied_at=now(),model_auto_compact_token_limit=180000,tool_output_token_limit=6000)
  save(ROOT/'control/supervisor.json',cfg)
  # Preserve queued current work and the existing stage session; reload adds no historical routing event.
  subprocess.run(['systemctl','--user','restart',unit],check=True,timeout=40)
 except BaseException:
  try:os.kill(pid,signal.SIGCONT)
  except ProcessLookupError:pass
  raise
 new=int(subprocess.check_output(['systemctl','--user','show',unit,'-p','MainPID','--value'],text=True))
 result={'status':'activated','at':now(),'old_pid':pid,'new_pid':new,'idle_review':active['review_id'],
  'cgroup_processes_before':[pid],'phase_sessions_before':sessions,'phase_sessions_after':read(ROOT/'control/phase-sessions.json'),
  'config':cfg,'source_sha256':{str(p.relative_to(ROOT)):hashlib.sha256(p.read_bytes()).hexdigest() for p in [ROOT/'control/supervisor.py',ROOT/'control/model_routing.py']}}
 assert {k:v['session_id'] for k,v in sessions.items()}=={k:v['session_id'] for k,v in result['phase_sessions_after'].items()}
 save(Path(proof),result);return result
if __name__=='__main__':
 print(json.dumps(reload(sys.argv[1])))
