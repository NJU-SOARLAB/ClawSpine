"""One explicit user continuation; stopped science remains immutable, no launch here."""
import argparse, copy, hashlib, json, time
from pathlib import Path
from research_cycle import read, save, locked, source_path, project, dispatch, packet, utc, stamp, recovery_stop

KIND='research.explicit-user-continuation.v1'
AUTH='control/reviews/review-20260920T072356Z-d5c7be/oversight-task.json'

def digest(v): return hashlib.sha256(json.dumps(v,sort_keys=True).encode()).hexdigest()
def validate(root, req, state):
    if req.get('kind')!=KIND or req['authorization']['path']!=AUTH: raise ValueError('Explicit authorization required')
    p=source_path(root,req['authorization']['path'])
    if hashlib.sha256(p.read_bytes()).hexdigest()!=req['authorization']['sha256']: raise ValueError('Authorization hash mismatch')
    task=read(p); active=read(root/'control/active-review.json')
    if (task['id']!=req['task_id'] or task.get('dedupe_key')!=req['event_id'] or
        active.get('review_id')!=Path(AUTH).parent.name or active.get('status')!='running' or
        active.get('session_id')!=req['session_id']): raise ValueError('Owner/task binding mismatch')
    run=read(root/'run.json'); recovery_stop(root,run['deadline'])
    # Use the resident supervisor's allocation formula plus retained reservations.
    now=time.time(); total=0
    for j in read(root/'control/jobs.json',{'jobs':[]})['jobs']:
        if j.get('run_id')!=run['run_id'] or not j.get('submitted_at'): continue
        end=j.get('ended_at') or j.get('finished_at') or j.get('terminal_observed_at')
        sec=j.get('gpu_allocation_seconds_observed')
        if sec is None: sec=max(0,(min(now,stamp(end)) if end else now)-stamp(j['submitted_at']))
        total+=max(float(j.get('reserved_gpu_hours') or 0),max(0,sec)/3600*int(j['gpus']))
    remaining=run['limits']['max_gpu_hours']-total
    if remaining<=0: raise ValueError('Global GPU budget exhausted')
    c=state['current']
    if c['id']!=req['parent_cycle_id'] or c['status']!='needs_attention' or digest(c)!=req['parent_sha256']:
        raise ValueError('Stopped parent changed')
    if not c.get('latest_scientific_disposition'): raise ValueError('Scientific stop disposition missing')
    return min(2,remaining),run['deadline']

def ingest(root,req):
    root=Path(root).resolve()
    with locked(root):
        sp=root/'control/research-cycle-state.json'; state=read(sp)
        old=state.get('explicit_user_continuations',{}).get(req['event_id'])
        if old:
            if old['request_sha256']!=digest(req): raise ValueError('Event collision')
            return {**old,'status':'already_accepted'}
        hours,deadline=validate(root,req,state); parent=copy.deepcopy(state['current'])
        expected=str(Path(AUTH).parent/'repair/accepted-continuation.json')
        if req['receipt_path']!=expected: raise ValueError('Receipt path binding mismatch')
        dest=root/expected
        parent_path=dest.parent/'preserved-parent-cycle.json'
        if parent_path.exists() and read(parent_path)!=parent: raise ValueError('Parent archive collision')
        save(parent_path,parent)
        ref={'path':str(parent_path.relative_to(root)),'sha256':hashlib.sha256(parent_path.read_bytes()).hexdigest()}
        cycle={'id':req['new_cycle_id'],'status':'pending_review','created_at':utc(),
          'reason':'Explicit user continuation of the overall 72h objective. Select a DISTINCT, high-information, actually testable next capability or reliability question; do not retry the stopped content-search attempts or redo their disposition. Complete positive, negative, falsification and stop criteria before implementation. Parent is validation UNMEASURED/inconclusive: 16 UNRUN, job 53921 cause/import crossing/actual calls UNKNOWN (recorded zero), 0.5 GPUh retained reservations. Read the source-bound parent below once. Review uses zero GPU/native/embedding/provider probes; accepted decision automatically proceeds to Astra high implementation within this bounded cycle.',
          'launches':0,'max_launches':2,'budget':{'review_seconds':1200,'implementation_seconds':2100,'gpu_hours':hours,'max_concurrent_gpus':2,'max_trials':8,'additional_model_probes_in_review':0},
          'basis_ids':[],'parent_outcome':{'cycle_id':parent['id'],'outcome':'validation_unmeasured_inconclusive','source':ref,'explicit_user_event':req['event_id']}}
        state.setdefault('history',[]).append(parent)
        state['current']=cycle
        record={'kind':KIND,'status':'accepted','at':utc(),'event_id':req['event_id'],'request_sha256':digest(req),'authorization':req['authorization'],'parent':ref,'new_cycle_id':cycle['id'],'session_id':req['session_id'],'deadline':deadline,'next_owner':'original primary Astra xhigh via existing supervisor; then Astra high implementation','budget':cycle['budget'],'receipt_path':req['receipt_path']}
        state.setdefault('explicit_user_continuations',{})[req['event_id']]=record
        knowledge=read(root/'control/research-knowledge.json')
        knowledge.setdefault('stopped_cycles',{})[parent['id']]={'source':ref,'status':parent['status'],'latest_scientific_disposition':parent['latest_scientific_disposition'],'latest_engineering_correction':parent.get('latest_engineering_correction'),'continuation':record}
        save(root/'control/research-knowledge.json',knowledge);save(dest,record);save(sp,state)
    report=project(root); d=dispatch(root); preview=packet(root,d)
    save(dest.parent/'dispatch-preflight.json',{'dispatch':d,'packet':preview,'loaded_source_sha256':hashlib.sha256(Path(__file__).read_bytes()).hexdigest()})
    assert report['current']['id']==req['new_cycle_id'] and d['research_effort']=='xhigh'
    return record

if __name__=='__main__':
    ap=argparse.ArgumentParser();ap.add_argument('--root',required=True);ap.add_argument('--request',required=True);a=ap.parse_args()
    print(json.dumps(ingest(Path(a.root),read(Path(a.request))),ensure_ascii=False))
