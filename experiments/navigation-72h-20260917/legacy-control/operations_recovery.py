"""Small incident ledger + deterministic projection/wake hook. No network/model calls.
CLI: python control/operations_recovery.py upsert --input /path/to/incident.json
     python control/operations_recovery.py project
"""
from pathlib import Path
from datetime import datetime,timezone
import argparse,fcntl,hashlib,json,re,time
from continuation import read,save,stamp,digest,TERMINAL,LIVE
from codex_records import Sanitizer

STATES={'INVESTIGATING','RECOVERING','NEEDS_EXTERNAL','RESOLVED','CLOSED','UNKNOWN'}
CLOSED={'RESOLVED','CLOSED'}
TEXT=('id','component','scope','cause_id','attempt','owner','title','impact','requested_owner',
      'requested_action','external_reason','next_action','next_check_at','first_seen_at',
      'last_seen_at','last_progress_at','resolution','recovery_verified_at','status','severity')


def utc(t=None):return datetime.fromtimestamp(time.time() if t is None else t,timezone.utc).isoformat()


def evidence(root,path):
    p=root/path
    return {'path':path,'observed_at':utc(p.stat().st_mtime),'sha256':hashlib.sha256(p.read_bytes()).hexdigest()}


def clean(root,value):
    sanitizer=Sanitizer(root)
    def walk(v):
        if isinstance(v,str):return sanitizer.content(v)[0][:3000]
        if isinstance(v,list):return [walk(x) for x in v[:100]]
        if isinstance(v,dict):return {k:walk(x) for k,x in v.items() if not re.search(r'(?i)secret|password|token|credential|private_goal|holdout|raw_log',k)}
        return v if v is None or isinstance(v,(bool,int,float)) else None
    return walk(value)


def validate(root,item):
    if not isinstance(item,dict):raise ValueError('incident must be an object')
    if not re.fullmatch(r'[a-zA-Z0-9_.:-]{3,150}',str(item.get('id',''))):raise ValueError('stable incident id required')
    for k in ('component','scope','owner','title','next_action','last_seen_at'):
        if not isinstance(item.get(k),str) or not item[k].strip():raise ValueError(k+' required')
    if not stamp(item['last_seen_at']):raise ValueError('last_seen_at must be ISO timestamp')
    if item.get('status') not in STATES:raise ValueError('invalid status')
    result={k:item[k] for k in TEXT if k in item}
    result.update({k:item.get(k) for k in ('retry_budget','expected_duration_seconds','failed_checks')})
    for k in ('retry_budget','expected_duration_seconds','failed_checks'):
        if result[k] is not None and (type(result[k]) is not int or result[k]<0):raise ValueError(k+' must be nonnegative integer or null')
    for k in ('attempted_actions','evidence'):
        if not isinstance(item.get(k,[]),list):raise ValueError(k+' must be a list')
    result['attempted_actions']=[]
    for action in item.get('attempted_actions',[]):
        if not isinstance(action,dict) or not all(action.get(k) for k in ('id','action','outcome','at')):raise ValueError('action requires id/action/outcome/at')
        result['attempted_actions'].append({k:action[k] for k in ('id','action','outcome','at')})
    result['evidence']=[]
    for e in item.get('evidence',[]):
        if not isinstance(e,dict) or not e.get('path') or not stamp(e.get('observed_at')):raise ValueError('evidence needs path and observed_at')
        p=Path(e['path'])
        if p.is_absolute() or '..' in p.parts:raise ValueError('evidence must be run-relative')
        if not (root/p).is_file():raise ValueError('evidence does not exist: '+str(p))
        actual=hashlib.sha256((root/p).read_bytes()).hexdigest()
        if e.get('sha256') and e['sha256']!=actual:raise ValueError('evidence hash mismatch')
        result['evidence'].append({'path':str(p),'observed_at':e['observed_at'],'sha256':actual})
    result['retrospective']=item.get('retrospective') is True
    result['requires_external_action']=False
    if result['status']=='NEEDS_EXTERNAL':
        missing=[k for k in ('requested_owner','requested_action','impact','external_reason') if not result.get(k)]
        if missing or not result['evidence']:
            result.update(status='UNKNOWN',validation_issue='Incomplete external ask; primary must audit once')
        else:result['requires_external_action']=True
    if result['status']=='RESOLVED' and (not result.get('recovery_verified_at') or not result['evidence']):
        raise ValueError('resolution requires verified time and evidence')
    result['active']=result['status'] not in CLOSED
    result['severity']='warning' if result['requires_external_action'] else 'info'
    result.setdefault('first_seen_at',result['last_seen_at']);result.setdefault('last_progress_at',result['first_seen_at'])
    return clean(root,result)


def ledger_read(root):
    path=root/'control/operations-incidents.json'
    value=read(path)
    if path.exists() and (value is None or not isinstance(value.get('incidents'),dict) or not isinstance(value.get('history'),list)):
        return {'incidents':{},'history':[],'ledger_issue':'malformed incident ledger; repair with owner audit'}
    return value or {'incidents':{},'history':[]}


def upsert(root,item):
    value=validate(root,item)
    with (root/'control/operations.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        ledger=ledger_read(root)
        if ledger.get('ledger_issue'):raise ValueError(ledger['ledger_issue'])
        old=ledger['incidents'].get(value['id'])
        if old and stamp(value['last_seen_at'])<stamp(old['last_seen_at']):raise ValueError('stale update rejected')
        if old and value['status']=='RESOLVED':
            if any(value.get(k)!=old.get(k) for k in ('component','scope','attempt')):
                raise ValueError('recovery must match component/scope/attempt')
            if stamp(value.get('recovery_verified_at'))<stamp(old['last_seen_at']):
                raise ValueError('old recovery cannot clear a newer failure')
        if old and old.get('status') in CLOSED and value['active'] and stamp(value['last_seen_at'])<=stamp(old['last_seen_at']):raise ValueError('closed incident requires new evidence')
        if old:
            value['first_seen_at']=old['first_seen_at']
            actions={a['id']:a for a in old.get('attempted_actions',[])}
            actions.update({a['id']:a for a in value['attempted_actions']});value['attempted_actions']=list(actions.values())[-100:]
            if old['status']!=value['status']:ledger['history'].append(old)
        ledger['incidents'][value['id']]=value
        ledger['history']=ledger['history'][-50:];save(root/'control/operations-incidents.json',ledger)
    return value


def latest_jobs(root):
    """Terminal evidence supersedes stale RUNNING per job; never across new IDs."""
    registry=read(root/'control/jobs.json')
    if registry is None or not isinstance(registry.get('jobs'),list):return None
    records=list(registry.get('jobs',[]));close=read(root/'reports/blocker-closeout.json',{})
    records+=close.get('focused_navigation_jobs',[])+close.get('focused_navigation_terminal',[])
    current={}
    for j in records:
        if not isinstance(j,dict) or j.get('job_id') is None:continue
        j={**j,'status':str(j.get('scheduler_status',j.get('status','UNKNOWN'))).upper()}
        key=str(j['job_id']);old=current.get(key,{})
        def rank(x):return (x.get('status') in TERMINAL,max(stamp(x.get(k)) for k in ('ended_at','finished_at','observed_at','updated_at','submitted_at')))
        if not old or rank(j)>=rank(old):current[key]={**old,**j}
    return list(current.values())


def closed_attempt(root,observation):
    manifest=read(root/'control/continuation-closures.json',{})
    for closure in manifest.get('closures',[]):
        if any(closure.get(k)!=observation.get(k) for k in ('branch_id','attempt','fingerprint')):continue
        ledger_path=root/closure['ledger']
        if not ledger_path.exists() or hashlib.sha256(ledger_path.read_bytes()).hexdigest()!=closure['ledger_sha256']:continue
        ledger=read(ledger_path,{})
        rows={r.get('unit_id'):r for r in ledger.get('rows',[])}
        ids=closure.get('covered_rows',[])
        if not ids or not ledger.get('request_complete'):continue
        if all(rows.get(i,{}).get('disposition') in {'SKIPPED_THIS_ROUND','FAILED_TERMINAL','RESOLVED_EXECUTED'} for i in ids):
            return {'state':'CLOSED','disposition':'TERMINAL_SKIP','closure_evidence':closure['ledger'],'covered_rows':len(ids),'next_owner':None}
    return None


def queue(root,event):
    """Automatic requests never mutate the manual channel, including raw writers."""
    event_id=event.get('event_id','')
    if not re.fullmatch(r'[A-Za-z0-9_.:-]{3,180}',event_id):raise ValueError('invalid automatic event id')
    with (root/'control/automatic-review.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        path=root/'control/automatic-review-requests'/(event_id+'.json')
        if not path.exists():save(path,event)
    return True


def next_automatic(root,created_after=None):
    consumed=read(root/'control/automatic-review-consumed.json',{}).get('events',{})
    incidents=ledger_read(root).get('incidents',{})
    candidates=[]
    for path in (root/'control/automatic-review-requests').glob('*.json'):
        event=read(path,{})
        if not event.get('event_id') or event['event_id'] in consumed:continue
        incident=incidents.get(event.get('incident_id'),{})
        if (event.get('source')=='operations-recovery' and event.get('kind') in {'bounded-diagnosis','owner-audit'}
            and incident.get('status') in CLOSED):
            # Preserve obsolete events and an explicit disposition without a paid wake.
            with (root/'control/automatic-review.lock').open('a') as lock:
                fcntl.flock(lock,fcntl.LOCK_EX)
                state=read(root/'control/automatic-review-consumed.json',{'events':{}})
                state['events'].setdefault(event['event_id'],utc())
                state.setdefault('dispositions',{})[event['event_id']]={'status':'obsolete_closed_incident','incident_id':event['incident_id'],'observed_status':incident['status'],'at':utc()}
                save(root/'control/automatic-review-consumed.json',state)
            continue
        if created_after and stamp(event.get('created_at'))<=stamp(created_after):continue
        candidates.append(event)
    return min(candidates,key=lambda e:(e.get('created_at',''),e['event_id']),default=None)


def consume_automatic(root,event):
    with (root/'control/automatic-review.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        state=read(root/'control/automatic-review-consumed.json',{'events':{}})
        if event['event_id'] in state['events']:return False
        state['events'][event['event_id']]=utc();save(root/'control/automatic-review-consumed.json',state)
        save(root/'control/automatic-review-current.json',event)
    return True


def project(root,current=None):
    current=time.time() if current is None else current
    config=read(root/'control/operations-config.json',{})
    if not config.get('enabled'):return {}
    with (root/'control/operations.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        ledger=ledger_read(root);state=read(root/'control/operations-state.json',{'emitted':{},'review_seen':[]})
        primary=read(root/'control/active-review.json',{});dispositions=read(root/'control/continuation-dispositions.json',{})
        # Backward-compatible seeding only from a NEW terminal review, never old history.
        if primary.get('status') in {'completed','failed'} and stamp(primary.get('ended_at'))>=stamp(config.get('enabled_at')) and primary.get('review_id') not in state['review_seen']:
            result=primary.get('result',{});error=result.get('blocker') or primary.get('failure')
            if error and not ledger.get('ledger_issue'):
                key='review-blocker:'+digest(str(error))[:16]
                previous=ledger['incidents'].get(key)
                if previous is None or (previous.get('status') in CLOSED and stamp(primary['ended_at'])>stamp(previous.get('last_seen_at'))):
                    if previous:ledger['history'].append(previous)
                    item={'id':key,'component':'primary-review','scope':'unclassified review dependency','owner':'primary','attempt':primary['review_id'],'title':'Review reports a blocker; classify exact dependency','status':'UNKNOWN','next_action':'Audit exact stage/error and one cheap discriminating check; register scoped cause and bounded action. Do not infer external intervention from free text.','last_seen_at':primary['ended_at'],'first_seen_at':primary['ended_at'],'last_progress_at':primary['ended_at'],'impact':str(error),'retry_budget':1,'expected_duration_seconds':900,'failed_checks':1,'evidence':[evidence(root,'control/active-review.json')],'attempted_actions':[]}
                    if primary.get('failure_kind')=='capacity_exhausted':
                        item.update(status='NEEDS_EXTERNAL',component='outer-provider-capacity',
                          scope='Configured outer CLI account capacity; independent registered workers remain separate',
                          requested_owner='Account capacity owner',requested_action='Restore confirmed provider capacity and set an explicit capacity_resume_request_id in control/supervisor.json',
                          external_reason='Provider explicitly reported capacity exhausted; no authorized account/model fallback',
                          next_action='Keep deterministic watchdog and registered jobs running; await confirmed capacity restoration')
                    ledger['incidents'][key]=validate(root,item)
            state['review_seen']=(state['review_seen']+[primary['review_id']])[-100:]
        items=list(ledger.get('incidents',{}).values())
        if ledger.get('ledger_issue'):
            items.append({'id':'operations-ledger-invalid','component':'coordination','scope':'incident metadata','owner':'primary','status':'UNKNOWN','title':'Incident metadata is unverified','active':True,'requires_external_action':False,'severity':'info','next_action':'Repair malformed incident ledger without discarding prior evidence','first_seen_at':config['enabled_at'],'last_seen_at':config['enabled_at'],'last_progress_at':config['enabled_at'],'evidence':[]})
        candidates=[];public=[]
        for item in items:
            i=dict(item) if isinstance(item,dict) else {}
            if i.get('status') not in STATES or not i.get('id'):
                i={'id':'malformed-incident:'+digest(i)[:16],'component':'coordination','scope':'incident metadata','status':'UNKNOWN','active':True,'requires_external_action':False,'owner':'primary','title':'Malformed incident needs owner audit','next_action':'Validate malformed incident record','first_seen_at':config['enabled_at'],'last_seen_at':config['enabled_at'],'evidence':[]}
            age=current-stamp(i.get('last_progress_at',i.get('first_seen_at')))
            external_valid=all(i.get(k) for k in ('requested_owner','requested_action','impact','external_reason','evidence'))
            if i['status']=='NEEDS_EXTERNAL' and not external_valid:i.update(status='UNKNOWN',requires_external_action=False,validation_issue='Incomplete external ask')
            i['active']=i['status'] not in CLOSED
            i['requires_external_action']=i['status']=='NEEDS_EXTERNAL' and bool(external_valid)
            i['severity']='warning' if i['requires_external_action'] else 'info'
            i['freshness']='stale' if current-stamp(i.get('last_seen_at'))>config.get('stale_seconds',7200) else 'observed'
            kind=None
            if i['status'] in CLOSED:
                if i.get('recovery_verified_at') and not i.get('retrospective'):kind='recovered'
            elif i['status']=='UNKNOWN':kind='owner-audit'
            elif i['status'] in {'INVESTIGATING','RECOVERING'} and ((i.get('failed_checks') or 0)>=config.get('failed_check_threshold',2) or age>=config.get('diagnostic_after_seconds',900)):
                kind='bounded-diagnosis'
            elif i['freshness']=='stale':kind='stale-owner-audit'
            # One wake per cause/attempt/kind, not per repeated observation/time tick.
            if kind:
                version=i.get('recovery_verified_at') if kind=='recovered' else i.get('attempt') or i.get('first_seen_at')
                event_id='operations-'+digest([i['id'],kind,version])[:24]
                if event_id not in state['emitted']:
                    candidates.append({'event_id':event_id,'source':'operations-recovery','created_at':utc(current),'incident_id':i['id'],'kind':kind,
                     'reason':f"Operations {kind}: {i['id']}. Owner {i.get('owner','primary')}. Read reports/operations-status.json and control/operations-policy.md. Execute one cause-specific bounded diagnosis/alternate-path investigation or consume verified recovery. Continue independent ready work; no blind GPU retry and no closed-row reopening."})
            public.append(clean(root,i))
        if candidates:
            event=candidates[0]
            if queue(root,event):state['emitted'][event['event_id']]=utc(current)
        jobs=latest_jobs(root)
        active=None if jobs is None else [j for j in jobs if j['status'] not in TERMINAL]
        claimed_running=primary.get('status')=='running'
        pid=primary.get('pid')
        running=claimed_running and isinstance(pid,int) and (Path('/proc')/str(pid)).exists()
        primary_state='running' if running else 'unverified' if claimed_running else primary.get('status','unknown')
        current_disposition=dispositions.get('primary',{})
        alerts=[i for i in public if i['active'] and i['requires_external_action']]
        investigating=[i for i in public if i['active'] and not i['requires_external_action']]
        summary_state='WORKING' if running or active else ('NEEDS_EXTERNAL' if alerts else 'INVESTIGATING' if investigating else current_disposition.get('state','UNKNOWN'))
        if jobs is None or primary_state in {'unverified','unknown'}:summary_state='UNKNOWN'
        next_actions=primary.get('result',{}).get('next_actions',[])
        next_action=current_disposition.get('next_action') or (next_actions[0] if next_actions else None)
        summary={'state':summary_state,'headline':('Primary CLI is working' if running else 'Registered jobs active' if active else 'Independent work ready' if summary_state=='READY' else 'Current operations '+summary_state.lower()),
          'next_action':next_action,
          'next_check_at':primary.get('next_review_at') or primary.get('next_checkpoint_at'),
          'active_job_count':None if active is None else len(active),'primary_cli_state':primary_state,
          'primary_review_id':primary.get('review_id'),'primary_observed_at':primary.get('ended_at') or primary.get('started_at'),
          'disposition_observed_at':dispositions.get('at'),'current_human_alerts':len(alerts),'automatic_recovery_count':len(investigating),
          'active_job_ids':None if active is None else [j['job_id'] for j in active],
          'phase_basis':'current review + dispositions + latest per-job terminal evidence; historical run.phase excluded'}
        from experiment_progress import project as experiment_project
        experiment = experiment_project(root, current, primary)
        if experiment is not None:
            summary['experiment_progress'] = experiment
            if experiment['state'] == 'EXPERIMENT_STALLED':
                summary['next_action'] = experiment['next_action']
        report={'schema':'navigation.operations.v1','updated_at':utc(current),'summary':clean(root,summary),
          'incidents':[i for i in public if i['active']],
          'history':([i for i in public if not i['active']]+clean(root,ledger.get('history',[])))[-50:],
          'source_facts':{'jobs_verified':jobs is not None,'current_review_path':'control/active-review.json','dispositions_path':'control/continuation-dispositions.json','ledger_issue':ledger.get('ledger_issue')},
          'pending_actionable_events':[e['event_id'] for e in candidates if e['event_id'] not in state['emitted']]}
        if not ledger.get('ledger_issue'):save(root/'control/operations-incidents.json',ledger)
        save(root/'control/operations-state.json',state);save(root/'reports/operations-status.json',report)
        return report


def main():
    p=argparse.ArgumentParser();p.add_argument('command',choices=['upsert','project']);p.add_argument('--input');args=p.parse_args()
    root=Path(__file__).resolve().parents[1]
    if args.command=='upsert':
        if not args.input:p.error('--input required')
        result=upsert(root,json.loads(Path(args.input).read_text()));print(json.dumps({'id':result['id'],'status':result['status']}))
    else:print(json.dumps(project(root).get('summary',{})))

if __name__=='__main__':main()


def compact(root):
    """Bounded primary input, full evidence remains at the report/ledger paths."""
    report=read(root/'reports/operations-status.json',{})
    fields=('id','component','scope','status','owner','attempt','requires_external_action',
            'requested_owner','requested_action','external_reason','next_action','next_check_at',
            'failed_checks','retry_budget','expected_duration_seconds','last_seen_at','freshness')
    active=report.get('incidents',[])
    return {'schema':report.get('schema'),'updated_at':report.get('updated_at'),
      'summary':report.get('summary',{'state':'UNKNOWN'}),
      'incidents':[{k:i.get(k) for k in fields if k in i} for i in active[:12]],
      'active_incident_count':len(active),'omitted_active_incidents':max(0,len(active)-12),
      'recent_resolved':[{k:i.get(k) for k in ('id','status','recovery_verified_at','retrospective')} for i in report.get('history',[])[-3:]],
      'report_path':'reports/operations-status.json','ledger_path':'control/operations-incidents.json'}
