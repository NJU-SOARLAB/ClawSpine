"""Deterministic bounded-branch receipts -> existing serialized primary request.

No CLI resumption, scheduler submission, NAS probe or model call. The latest
registered dispatch, live unit/session and owned jobs take precedence over prose.
"""
from pathlib import Path
from datetime import datetime, timezone
import fcntl, hashlib, json, os, subprocess, time

TERMINAL={'SUCCEEDED','FAILED','STOPPED','CANCELLED','FINISHED','COMPLETED'}
LIVE={'active','activating','reloading','deactivating'}


def read(path, default=None):
    try:
        value=json.loads(path.read_text())
        return value if isinstance(value,dict) else default
    except (OSError,ValueError):return default


def save(path,value):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_name(path.name+'.'+str(os.getpid())+'.tmp')
    temp.write_text(json.dumps(value,ensure_ascii=False,indent=2)+'\n');temp.replace(path)


def digest(value):
    return hashlib.sha256(json.dumps(value,sort_keys=True).encode()).hexdigest()


def unit_state(unit):
    if not unit:return 'unknown'
    try:
        p=subprocess.run(['systemctl','--user','show',unit,'--property=ActiveState','--value'],
                         capture_output=True,text=True,timeout=5)
        return p.stdout.strip() if p.returncode==0 else 'unknown'
    except (OSError,subprocess.TimeoutExpired):return 'unknown'


def running_sessions():
    """Never expose argv (which may contain prompts); retain exact SID arguments only."""
    sessions=set()
    for path in Path('/proc').glob('[0-9]*/cmdline'):
        try:
            argv=path.read_bytes().decode(errors='replace').split('\0')
            if not any('codex' in Path(a).name for a in argv[:2]):continue
            if 'exec' not in argv or 'resume' not in argv:continue
            for a in argv:
                if len(a)==36 and a.count('-')==4:sessions.add(a)
        except OSError:pass
    return sessions


def stamp(value):
    try:return datetime.fromisoformat(value.replace('Z','+00:00')).timestamp()
    except (ValueError,TypeError,AttributeError):return 0


def collect(root, config, current):
    recovery=read(root/'control/recovery-parallel-current.json',{})
    parallel=read(root/'control/g1-parallel-current.json',{})
    specs=[]
    for name in ('memory','observation'):
        if recovery.get(name):specs.append({'branch_id':name,**recovery[name],
          'progress_report':'reports/g1-memory-recovery.json' if name=='memory' else 'reports/g1-lifecycle-recovery.json'})
    for branch in parallel.get('branches',[]):
        if branch.get('scope')=='g1-render':
            specs.append({'branch_id':'render',**branch,'blocked_report':'reports/g1-render-parallel.json'})
    specs.extend(config.get('branches',[]))
    sessions=running_sessions()
    registry=read(root/'control/jobs.json',{}).get('jobs',[])
    from operations_recovery import latest_jobs
    registry=latest_jobs(root) or registry
    jobs={str(j.get('job_id')):j for j in registry}
    observations=[]
    for spec in specs:
        folder=Path(spec['task_dir'])
        if not folder.is_absolute():folder=root/folder
        # A resumed attempt must never consume the old result.json as its output.
        dispatches=[(read(p,{}),p) for p in folder.glob('dispatch*.json')]
        dispatch,path=max(dispatches,key=lambda item:stamp(item[0].get('at',item[0].get('started_at'))),
                          default=({},folder/'dispatch.json'))
        attempt=dispatch.get('at',dispatch.get('started_at',''))
        sid=dispatch.get('session_id') or spec.get('session_id')
        result_path=folder/('result-recovery.json' if 'recovery' in path.name else 'result.json')
        continuation_path=folder/'continuation.json'
        receipt=read(continuation_path)
        result=read(result_path)
        fresh=lambda p:p.exists() and p.stat().st_mtime>=stamp(attempt)
        issue=None
        if continuation_path.exists() and receipt is None:issue='malformed_continuation'
        elif receipt is not None:
            required=('branch_id','session_id','status','unfinished_actions','blocking_dependencies',
                      'can_continue_without_external_change','ownership_released','artifacts','job_ids')
            if not fresh(continuation_path):issue='stale_continuation'
            elif any(k not in receipt for k in required):issue='incomplete_continuation'
            elif receipt['session_id']!=sid:issue='continuation_session_mismatch'
            elif (not isinstance(receipt['unfinished_actions'],list) or
                  not isinstance(receipt['job_ids'],list) or
                  not isinstance(receipt['ownership_released'],bool) or
                  not isinstance(receipt['can_continue_without_external_change'],bool)):
                issue='malformed_continuation_fields'
        else:issue='missing_continuation'
        if result_path.exists() and result is None:issue='malformed_result'
        elif result is not None and not fresh(result_path):issue='stale_result'
        elif result is None and receipt is not None:issue='missing_result'
        job_ids=(receipt or {}).get('job_ids',[])
        if not isinstance(job_ids,list):job_ids=[]
        progress=read(root/spec['progress_report'],{}) if spec.get('progress_report') else {}
        if progress.get('session_id')==sid and stamp(progress.get('last_progress_at'))>=stamp(attempt):
            job_ids=list(dict.fromkeys(job_ids+progress.get('job_ids',[])))
        active_jobs=[j for j in job_ids if str(j) in jobs and str(jobs[str(j)].get('status','')).upper() not in TERMINAL]
        missing_jobs=[j for j in job_ids if str(j) not in jobs]
        blocked=read(root/spec['blocked_report'],{}) if spec.get('blocked_report') else {}
        observation={'branch_id':spec['branch_id'],'attempt':attempt,'session_id':sid,
          'unit':dispatch.get('unit',spec.get('unit')),'unit_state':unit_state(dispatch.get('unit',spec.get('unit'))),
          'session_running':sid in sessions,'progress_report':spec.get('progress_report'),'job_ids':job_ids,'active_job_ids':active_jobs,'unknown_job_ids':missing_jobs,
          'receipt_issue':issue,'receipt':receipt if not issue else None,
          'result_present':result is not None and fresh(result_path),'result_work_remaining':(result or {}).get('work_remaining'),
          'continuation_path':str(continuation_path.relative_to(root)),
          'result_path':str(result_path.relative_to(root)),
          'blocked_without_new_evidence':blocked.get('status') in {'TEMPORARILY_UNAVAILABLE','WAITING_EXTERNAL'},
          'blocking_reason':blocked.get('remaining_unblock_condition'),
          'component_status':blocked.get('component_status'),
          'formal_admission':False}
        # Hash content, never file mtime/current clock, for stable per-attempt deduplication.
        observation['fingerprint']=digest({'branch':spec['branch_id'],'attempt':attempt,
          'receipt':receipt,'result':result,'issue':issue,'blocking_reason':observation['blocking_reason']})
        from operations_recovery import closed_attempt
        observation['exact_closure']=closed_attempt(root,observation)
        observations.append(observation)
    return observations,registry


def classify(observation, previous, current, grace=120):
    out=dict(observation)
    out['next_owner']='primary'
    if out['unit_state'] in LIVE or out['session_running'] or out['active_job_ids']:
        out.update(state='OWNED_WORKING',next_owner=out['unit'] or out['session_id']);return out
    if out['unit_state']=='unknown' or out['unknown_job_ids']:
        out.update(state='OWNERSHIP_UNVERIFIED',next_owner='verify_unit_and_job_status');return out
    if out.get('exact_closure'):
        out.update(out['exact_closure']);return out
    receipt=out.get('receipt')
    if out['blocked_without_new_evidence'] and not (receipt and receipt['can_continue_without_external_change']):
        out.update(state='WAITING_EXTERNAL',next_owner='primary_on_cause_specific_new_evidence');return out
    if receipt and receipt['ownership_released']:
        if not receipt['unfinished_actions']:
            out.update(state='BRANCH_DONE',next_owner=None);return out
        if receipt['can_continue_without_external_change']:
            out['state']='READY_FOR_PRIMARY';return out
        out.update(state='WAITING_EXTERNAL',next_owner='primary_on_dependency_change');return out
    # A completed/failed/timed-out CLI without a valid handoff needs one review,
    # not a blind worker restart. Give final atomic writes time to arrive.
    first=previous.get('orphan_since',current) if previous.get('fingerprint')==out['fingerprint'] else current
    out['orphan_since']=first
    out['state']='ORPHAN_REVIEW' if current-first>=grace else 'SETTLING'
    out['receipt_issue']=out.get('receipt_issue') or 'terminal_owner_did_not_release'
    return out


def adaptive_minutes(branches):
    states={b['state'] for b in branches}
    if states & {'READY_FOR_PRIMARY','ORPHAN_REVIEW'}:return 5
    if states & {'OWNED_WORKING','SETTLING','OWNERSHIP_UNVERIFIED'}:return 30
    return 90


def scan(root, current=None):
    current=time.time() if current is None else current
    config=read(root/'control/continuation-config.json',{})
    if not config.get('enabled'):return {}
    with (root/'control/continuation.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        state=read(root/'control/continuation-state.json',{'branches':{},'emitted':{}})
        observations,registry=collect(root,config,current)
        branches=[classify(o,state['branches'].get(o['branch_id'],{}),current,config.get('orphan_grace_seconds',120)) for o in observations]
        ready=[b for b in branches if b['state'] in {'READY_FOR_PRIMARY','ORPHAN_REVIEW'} and b['fingerprint'] not in state['emitted']]
        requested=read(root/'control/review-request.json',{})
        consumed=read(root/'control/review-request-consumed.json',{})
        if ready:
            event_id='branch-continuation-'+digest([b['fingerprint'] for b in ready])[:24]
            event={'event_id':event_id,'created_at':datetime.fromtimestamp(current,timezone.utc).isoformat(),
              'source':'deterministic_branch_continuation','branches':[{k:b[k] for k in ('branch_id','fingerprint','state','continuation_path','result_path')} for b in ready],
              'reason':'Released branch work requires primary integration/ownership: '+', '.join(b['branch_id']+':'+b['state'] for b in ready)+'. Read reports/continuation-status.json and fresh continuation receipts; write control/continuation-dispositions.json. Use current scoped operations evidence; verified recovery supersedes old blockers, and closed attempts never reopen automatically.'}
            from operations_recovery import queue
            queue(root,event)
            for b in ready:state['emitted'][b['fingerprint']]=event_id
            requested=event
        automatic_consumed=read(root/'control/automatic-review-consumed.json',{}).get('events',{})
        state.setdefault('consumed',{}).update(automatic_consumed)
        if consumed.get('event_id'):
            state.setdefault('consumed',{})[consumed['event_id']]=consumed.get('consumed_at')
        for b in branches:
            b['event_id']=state['emitted'].get(b['fingerprint'])
            b['event_consumed']=bool(b['event_id'] and b['event_id'] in state.get('consumed',{}))
            state['branches'][b['branch_id']]={k:b[k] for k in ('fingerprint','state','orphan_since') if k in b}
        save(root/'control/continuation-state.json',state)
        active=[j for j in registry if str(j.get('status','')).upper() not in TERMINAL]
        from operations_recovery import next_automatic
        automatic=next_automatic(root)
        report={'checked_at':datetime.fromtimestamp(current,timezone.utc).isoformat(),'branches':branches,
          'active_registered_gpu':sum(j.get('gpus',0) for j in active),'registered_jobs':len(registry),
          'recommended_review_minutes':adaptive_minutes(branches),'pending_event_id':requested.get('event_id') if requested.get('event_id')!=consumed.get('event_id') else (automatic or {}).get('event_id'),
          'scope':'Component readiness is not formal G1 admission. Per-site waits do not block independent branches.'}
        save(root/'reports/continuation-status.json',report)
        return report


def review_interval(proposed, report, dispositions, review_id):
    """Only a fresh primary dependency disposition can lengthen its own wait."""
    if dispositions.get('review_id')!=review_id:return proposed
    if dispositions.get('primary',{}).get('state')!='WAITING_EXTERNAL':return proposed
    if not dispositions.get('primary',{}).get('dependency'):return proposed
    if any(b['state'] in {'READY_FOR_PRIMARY','ORPHAN_REVIEW'} for b in report.get('branches',[])):return proposed
    return max(proposed,report.get('recommended_review_minutes',30))
