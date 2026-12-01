"""Deterministic current-plan projection. Never writes HANDOFF, science or frozen inputs."""
import fcntl,hashlib,json,os
from pathlib import Path
from datetime import datetime,timezone

def read(path):
 try:return json.loads(path.read_text())
 except (OSError,ValueError):return {}
def atomic(path,value):
 path.parent.mkdir(parents=True,exist_ok=True);tmp=path.with_name(path.name+'.'+str(os.getpid())+'.tmp')
 tmp.write_text(value);tmp.replace(path)
def source(root,path):
 p=root/path
 try:
  raw=p.read_bytes();v=json.loads(raw) if p.suffix=='.json' else {}
  if not isinstance(v,dict):raise ValueError('Expected JSON object')
 except (OSError,ValueError):return {'path':path,'available':False,'reason':'missing_or_invalid_source'}
 return {'path':path,'available':True,'sha256':hashlib.sha256(raw).hexdigest(),
  'source_at':v.get('at') or v.get('updated_at') or v.get('checked_at'),
  'mtime_utc':datetime.fromtimestamp(p.stat().st_mtime,timezone.utc).isoformat()}
def latest_checkpoint(root):
 values=[]
 for p in list((root/'control/habitat').glob('*/checkpoint.json'))+list((root/'control/habitat').glob('*/execution-checkpoint.json')):
  v=read(p)
  try:stamp=datetime.fromisoformat(v['at'].replace('Z','+00:00')).timestamp()
  except (KeyError,TypeError,ValueError):continue
  values.append((stamp,str(p.relative_to(root)),v))
 return max(values,default=(0,None,{}),key=lambda x:x[0])
def project(root):
 root=Path(root);(root/'control').mkdir(exist_ok=True)
 # Shared lock serializes projections with atomic checkpoint writers; read sources inside it.
 with (root/'control/checkpoint-write.lock').open('a') as lock:
  fcntl.flock(lock,fcntl.LOCK_EX)
  _,checkpoint_path,checkpoint=latest_checkpoint(root)
  run=read(root/'run.json');ops=read(root/'reports/operations-status.json');disp=read(root/'control/continuation-dispositions.json')
  paths=['capture/plan.md','src/ClawSpine/docs/dev_plan/navigation_2026_9_18.md','run.json','control/HANDOFF.md','reports/operations-status.json','control/continuation-dispositions.json']
  comparison_path=checkpoint.get('pair_comparison') or (str(Path(checkpoint_path).parent/'live-comparison.json') if checkpoint_path else None)
  comparison=read(root/comparison_path) if comparison_path else {}
  if checkpoint_path:paths.append(checkpoint_path)
  if comparison_path:paths.append(comparison_path)
  sources=[source(root,p) for p in paths]
  comparison_available=(isinstance(comparison,dict) and type(comparison.get('planned')) is int and comparison['planned']>0
   and any(type(comparison.get(k)) is int and 0<=comparison[k]<=comparison['planned'] for k in ('finished','valid')))
  if comparison_path and not comparison_available:
   for row in sources:
    if row['path']==comparison_path:row.update(available=False,reason='missing_or_invalid_paired_comparison')
  if not comparison_available:comparison={}
  signature=hashlib.sha256(json.dumps({'projection_version':2,'sources':sources},sort_keys=True).encode()).hexdigest()
  old=read(root/'reports/live-plan.json')
  if old.get('source_signature')==signature:return old
  # Refuse rollback even if a source is temporarily missing or an older checkpoint is rewritten.
  if (old.get('checkpoint_at') or '')>(checkpoint.get('at') or ''):return old
  value={'schema':'navigation.live-plan.v1','generated_at':datetime.now(timezone.utc).isoformat(),'source_signature':signature,
   'priority':'Prioritize bounded native navigation and failure-driven paired iteration. Exhaustive historical inventory is deferred and nonblocking; preserve frozen evidence and report semantic results honestly.',
   'run':{k:run.get(k) for k in ('run_id','stage_id','deadline','limits')},
   'checkpoint_path':checkpoint_path,'checkpoint_at':checkpoint.get('at'),'progress':checkpoint.get('summary'),
   'comparison_available':comparison_available,
   'computed_progress':{k:comparison.get(k) for k in ('at','planned','finished','valid','complete_matched_coverage','promotion')},
   'next_action':checkpoint.get('next_action'),'dependencies':disp.get('primary',{}),'operations':ops.get('summary',{}),
   'branches':[{k:b.get(k) for k in ('branch_id','state','dependency','next_owner','next_action')} for b in disp.get('branches',[])],
   'sources':sources,'authority':'Latest timestamped habitat checkpoint + run/operations/dispositions; HANDOFF is linked, never treated as newer science just because maintenance prepends text.'}
  atomic(root/'reports/live-plan.json',json.dumps(value,ensure_ascii=False,indent=2)+'\n')
  doc=root/'src/ClawSpine/docs/self-evolution/live-plan.md';prefix='../../../../'
  text='# Current evolution plan — deterministic projection\n\nGenerated '+value['generated_at']+'. Owner: deterministic watchdog/supervisor tick (`control/live_plan.py`); refresh on source change. This projection never rewrites the full design, frozen plan or HANDOFF.\n\n'+value['priority']+'\n\n'
  text+='[Full role matrix](model-routing.md) · [Prior full design](../dev_plan/navigation_2026_9_18.md) · [Immutable captured plan]('+prefix+'capture/plan.md) · [Current HANDOFF]('+prefix+'control/HANDOFF.md) · [Structured current view]('+prefix+'reports/live-plan.json)\n\n'
  text+='Current stage: '+str(run.get('stage_id'))+'. Deadline: '+str(run.get('deadline'))+'. Limits: `'+json.dumps(run.get('limits',{}))+'`. Original228 and exact closed50 remain retained; hidden holdout stays hidden.\n\n'
  checkpoint_link=' ([source]('+prefix+checkpoint_path+'))' if checkpoint_path else ' (unavailable)'
  text+='Latest current checkpoint: '+str(value['checkpoint_at'])+checkpoint_link+'.\n\n'+str(value['progress'] or 'No verified checkpoint available.')+'\n\nNext action: '+str(value['next_action'] or 'Consult current owner.')+'\n\n'
  if comparison_available:text+='Latest deterministic coverage: `'+json.dumps(value['computed_progress'])+'`. These counts may be newer than the narrative checkpoint; each keeps its own source timestamp.\n\n'
  else:text+='Paired comparison unavailable for this checkpoint; no cohort counts are inferred or borrowed.\n\n'
  text+='Dependency/owner: `'+json.dumps(value['dependencies'],ensure_ascii=False)+'`.\n\nOperations: `'+json.dumps(value['operations'],ensure_ascii=False)+'`.\n\n'
  text+='Pipeline closure does not establish navigation success. G1 semantic gaps, context-confounded prior comparisons, original-plan coverage and billing limits remain in the [completeness audit]('+prefix+'reports/self-evolution-docs-audit.md). Do not reopen exact closed attempts.\n\n| Source | Evidence timestamp | File timestamp |\n|---|---|---|\n'
  for row in sources:
   label=('['+row['path']+']('+prefix+row['path']+')') if row['available'] else ('`'+row['path']+'` — unavailable ('+row.get('reason','missing source')+')')
   text+='| '+label+' | '+str(row.get('source_at') or 'not supplied')+' | '+str(row.get('mtime_utc') or 'unavailable')+' |\n'
  atomic(doc,text);return value
if __name__=='__main__':
 v=project(Path(__file__).resolve().parents[1]);print(json.dumps({k:v.get(k) for k in ('generated_at','checkpoint_path','checkpoint_at','source_signature')}))
