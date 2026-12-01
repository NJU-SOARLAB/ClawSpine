"""Event-driven diagnostics and periodic reconciliation of blocked Codex work."""
import hashlib
import json
import math
import os
from pathlib import Path
import re
import time

from .store import dump
from .wait_contract import wake_condition

KEY = 'controller_recovery'
OWNER = 'native_controller'
OPEN = {'diagnosing', 'verifying'}
WORK = {'proposal', 'development', 'repair', 'evaluate', 'smoke'}
DECISION_FORMAT = 2


def _owner_incident(incident):
    return incident.get('target', 'owner') == 'owner'


def _check_interval(cfg):
    seconds = cfg.get('check_interval_seconds', 1800)
    return seconds if type(seconds) is int and seconds >= 60 else 1800


def _closed_version(store, task):
    return any(c['id'] == task.get('candidate_id') and c['status'] in {'rejected','superseded','retired'}
               for c in store.candidates())


def verified_tree_adoption(store, task):
    """A preserved failed implementation is historical once its artifact exists.

    Require the exact task/attempt/proposal link, captured candidate hash and
    successful CPU-validation receipt. An orphan metadata flag cannot hide a
    current blocker or another task's failure.
    """
    if not task or task.get('kind') != 'proposal':return None
    proposal_id = task.get('spec', {}).get('tree_proposal_id')
    if not proposal_id:return None
    receipt = store.meta('tree_adoption:' + proposal_id)
    if not isinstance(receipt,dict) or receipt.get('implementation_task_id') != task['id']:return None
    if not store.db.execute("SELECT 1 FROM sqlite_master WHERE name='tree_proposals'").fetchone():return None
    proposal = store.db.execute('SELECT * FROM tree_proposals WHERE id=?',(proposal_id,)).fetchone()
    candidate = store.db.execute('SELECT * FROM candidates WHERE id=?',(receipt.get('candidate_id'),)).fetchone()
    attempt = _attempt(store, task)
    if (not proposal or proposal['state']!='materialized' or proposal['implementation_task_id']!=task['id']
            or proposal['candidate_id']!=receipt.get('candidate_id') or not candidate or not attempt
            or attempt['id']!=receipt.get('attempt_id') or not _released(attempt)):
        return None
    hashes = {row[0] for row in store.db.execute('SELECT artifact_sha256 FROM candidate_benchmarks WHERE candidate_id=?',(candidate['id'],))}
    if hashes!={receipt.get('source_sha256')} or not Path(candidate['artifact']).is_dir():return None
    try:
        path=Path(receipt['validation_receipt']).resolve()
        if not path.is_relative_to(store.root) or hashlib.sha256(path.read_bytes()).hexdigest()!=receipt.get('validation_receipt_sha256'):return None
        validation=json.loads(path.read_text())
        if validation.get('status')!='passed' or validation.get('candidate_sha256')!=receipt['source_sha256']:return None
    except (OSError,ValueError,KeyError,TypeError):return None
    return receipt


def _blocking_error(store, task, owner):
    """Use execution facts, not failure wording or navigation scores."""
    if not task or task['state'] in {'ready','running','cancelled'}:return None
    if (task['kind'] == 'controller_recovery' or task['spec'].get('origin') == 'controller_recovery' or
            task['spec'].get('recovery_incident_id')):return None
    if task['kind'] == 'controller':
        issue = owner.get('last_error') or {}
        if owner.get('active_turn_task_id') or owner.get('status') != 'blocked' or not issue:return None
        if not (issue.get('requires_external_resolution') or issue.get('needs_attention') or
                issue.get('retryable') is False or owner.get('recovery_count',0) >= 3 or
                (owner.get('liveness') or {}).get('status') == 'needs_attention'):return None
        return issue
    if _closed_version(store,task) or verified_tree_adoption(store,task):return None
    result=task.get('result') or {};issue=task.get('failure') or {}
    if not issue or task['state'] not in {'unavailable','waiting_external'}:return None
    if issue.get('code') == 'DEPENDENCY_UNAVAILABLE':return None
    if task['kind'] == 'smoke':
        if result.get('smoke_review',{}).get('verdict') in {'pass','fail'}:return None
        if issue.get('phase') != 'codex_check':return None
    elif task['spec'].get('kind') != 'codex' or task['spec'].get('native_message'):
        return None
    if result.get('outcome') not in {'infra_error','external_blocked'}:return None
    if issue.get('retryable') and task['attempts'] < task['max_attempts']:return None
    return issue


def _review_execution(store, attempt):
    try:return json.loads((store.root/'attempts'/attempt['id']/'codex-check/execution.json').read_text())
    except (OSError,ValueError):return {}


def _source_released(store, task, attempt):
    if task['kind'] != 'smoke':return _released(attempt)
    if not attempt or attempt['ended_at'] is None:return False
    if attempt['result'].get('release',{}).get('scheduler_released') is not True:return False
    reviewer=_review_execution(store,attempt)
    return _released({'ended_at':attempt['ended_at'],'result':reviewer,'process':reviewer.get('process',{})})


def _settings(controller):
    cfg = controller.config.get('recovery_agent') or {}
    return cfg, bool(cfg.get('enabled') and isinstance(cfg.get('authorization'), str) and cfg['authorization'].strip())


def _allowed(controller):
    _, enabled = _settings(controller)
    return (enabled and controller.config.get('agent_native', {}).get('enabled') and not controller.conversation_only and
            controller.store.meta('status') not in {'paused', 'stopped', 'finished', 'completed', 'cancelled'} and
            (controller.deadline is None or time.time() < controller.deadline))


def _owner_route(config):
    cfg=config.get('agent_native',{})
    return {'profile':cfg.get('profile','krill'),'provider':cfg.get('provider','krill'),
            'model':cfg.get('model','gpt-6-astra'),'reasoning_effort':cfg.get('reasoning_effort','high'),
            'sandbox':cfg.get('sandbox','danger-full-access'),'workspace':cfg.get('workspace'),
            'codex_binary':cfg.get('codex_binary')}


def _diagnostic_route(config):
    owner=_owner_route(config)
    cfg=config.get('recovery_agent',{}).get('diagnostic') or {}
    return {key:cfg.get(key,owner[key]) for key in ('model','provider','profile','reasoning_effort')}


def _route(controller):
    return {'owner':_owner_route(controller.config),'diagnostic':_diagnostic_route(controller.config),
            'authorization':_settings(controller)[0].get('authorization')}


def _incident_route(incident):
    route=incident.get('route') or {}
    if 'owner' in route:return route
    # Previously captured incidents used the owner route for both roles.
    owner={k:v for k,v in route.items() if k!='authorization'}
    return {'owner':owner,'diagnostic':{k:owner.get(k) for k in ('model','provider','profile','reasoning_effort')},
            'authorization':route.get('authorization')}


def _binding(value):
    keys=('provider','model','profile','session_id','reasoning_effort','requested_reasoning_effort',
          'effective_reasoning_effort','binding_source','session_id_source')
    return {k:value[k] for k in keys if k in value}


def _public_route(route):
    return {**{k:route[k] for k in ('model','provider','profile','reasoning_effort') if k in route},
            'requested_effort':route.get('reasoning_effort')}


def _operator_pending(store):
    return any(t['kind'] == 'conversation' and t['spec'].get('native_message') and
               t['spec'].get('origin') != 'controller_recovery' and t['state'] in {'ready','running'} for t in store.tasks())


def _deployment(store):
    return any(t['spec'].get('native_deployment') and t['state'] in {'ready','running'} for t in store.tasks())


def _attempt(store, task):
    if not task:return None
    row = store.db.execute('SELECT * FROM attempts WHERE task_id=? AND number=?', (task['id'],task['attempts'])).fetchone()
    if not row:return None
    value = dict(row)
    for k in ('process','result'):value[k] = json.loads(value[k] or '{}')
    return value


def _released(attempt):
    if not attempt or attempt['ended_at'] is None:return False
    result = attempt['result']
    if not any(result.get('release',{}).get(k) is True for k in ('process_group_released','local_process_group_released')):return False
    process = result.get('process') or attempt.get('process') or {}
    if process.get('pid') and process.get('start_ticks'):
        from .controller import process_alive
        if process_alive(process):return False
        if process.get('pgid'):
            try:os.killpg(process['pgid'],0)
            except ProcessLookupError:pass
            except PermissionError:return False
            else:return False
    return True


def _brief(value, limit=1600):
    text = value if isinstance(value,str) else json.dumps(value,ensure_ascii=False)
    return {'text':text[:limit], 'truncated':len(text)>limit, 'characters':len(text)}


def _related(store, task, owner):
    ids = list((owner.get('last_handoff') or {}).get('task_ids', []))
    for event_id in task['spec'].get('observed_event_ids', []):
        row=store.db.execute('SELECT task_id FROM events WHERE id=?',(event_id,)).fetchone()
        if row and row['task_id']:ids.append(row['task_id'])
    tasks = [store.task(tid) for tid in dict.fromkeys(ids)]
    return [t for t in tasks if t and t['kind']=='smoke' and (t.get('failure') or {}).get('code')=='CODEX_POLICY_BLOCK']


def _packet(controller, incident, owner, task, related):
    store=controller.store;cfg=controller.config;work=[]
    for item in related[-2:]:
        attempt=_attempt(store,item);result=item.get('result') or {};source={}
        evidence_path=(result.get('artifacts') or {}).get('smoke_evidence')
        if evidence_path:
            path=Path(evidence_path)
            try:
                if path.resolve().is_relative_to(store.root) and path.stat().st_size<=2*1024*1024:
                    source=json.loads(path.read_text())
            except (OSError,ValueError):pass
        evidence=(source.get('evidence') or [{}])[0]
        work.append({'task_id':item['id'],'candidate_id':item['candidate_id'],'scope':item['scope'],
            'attempt_id':attempt['id'] if attempt else None, 'public_units':_brief(item['spec'].get('units',[]),2200),
            'review_contract':item['spec'].get('smoke_review_contract','legacy-v1'),
            'body_outcome':source.get('body_outcome'), 'release':result.get('release'),
            'actor_description':_brief(evidence.get('model',{}).get('description',''),1800),
            'tool_names':[x.get('name') for x in evidence.get('tools',{}).get('calls',[])[:16]],
            'action':_brief(evidence.get('action',{}),800),'stop':_brief(evidence.get('stop',{}),500),
            'evidence_path':evidence_path, 'failure':_brief(item.get('failure'),1000)})
    return {'incident_id':incident['id'],'run_root':str(store.root),'failed_task_id':task['id'],
        'target':incident.get('target','owner'),'trigger':incident.get('trigger','event'),
        'task_kind':task['kind'],'task_scope':task['scope'],
        'task_request':_brief(task['spec'].get('prompt') or task['spec'].get('request',''),3500),
        'owner_status':owner.get('status'),'owner_session_id':owner.get('current_session_id'),
        'failed_attempt_id':incident['failed_attempt_id'],'failed_session_id':incident['failed_session_id'],
        'failure':_brief(incident['failed_error'],1800),'authorization':_brief(incident['authorization'],1200),
        'goal':_brief(cfg.get('agent_native',{}).get('goal',''),1800),
        'invariants':{'deadline':cfg.get('deadline'),'run_status':store.meta('status'),
            'preserve':'same owner model/provider, original frozen code/inputs/criteria, user stop, history and scores',
            'owner_execution':owner.get('execution'),'diagnostic_execution':_diagnostic_route(cfg)},
        'interrupted_work':work,'linked_work_truncated':len(related)>2,
        'failed_execution':str(store.root/'attempts'/incident['failed_attempt_id']/'execution.json'),
        'configuration':str(store.root/'evolution.json')}


def _save(store, meta, incident, state=None, reason=None, *, activate=True):
    if state:incident['state']=state
    if reason:incident['reason']=reason[:600]
    incident['updated_at']=time.time()
    if activate:meta.update(state=incident['state'],active=incident)
    else:meta['history']=[incident if old.get('id')==incident['id'] else old for old in meta.get('history',[])]
    if state in {'recovered','needs_attention','superseded'}:
        incident['closed_at']=time.time()
    if (state=='needs_attention' and not _owner_incident(incident) and not incident.get('owner_failed')
            and not incident.get('attention_notified_at')):
        incident['attention_notified_at']=time.time()
        store.event('native_wake',task_id=incident['failed_task_id'],incident_id=incident['id'],
            reason='Local recovery needs an owner disposition',diagnostic_task_id=incident.get('diagnostic_task_id'),
            recovery_error=incident.get('diagnostic_error'),
            action='Inspect the original failure and diagnostic receipt. Repair engineering/format errors within existing '
                   'authorization; preserve genuine access restrictions and continue independent work. '
                   'A failed diagnostic is not evidence that the original task requires new permission.')
    if state in {'needs_attention','superseded'}:
        for key in ('diagnostic_task_id','message_task_id'):
            task=store.task(incident.get(key))
            if task and task['state']=='ready':
                store.db.execute("UPDATE tasks SET state='cancelled',updated_at=? WHERE id=?",(time.time(),task['id']))
                store.event('task_cancelled',task['id'],reason='Recovery incident '+state,incident_id=incident['id'])
            elif task and task['state']=='running' and key=='diagnostic_task_id':
                requests=store.meta('task_cancel_requests',{})
                requests[task['id']]='Recovery incident '+state
                store.set_meta('task_cancel_requests',requests)
    store.set_meta(KEY,meta)
    store.set_meta(KEY+':incident:'+incident['id'],incident)
    store.set_meta(KEY+':attempt:'+incident['failed_attempt_id'],incident['id'])
    for tid in incident.get('related_task_ids',[]):store.set_meta(KEY+':work:'+tid,incident['id'])
    for sid in ((incident.get('failed_session_id'),incident.get('new_session_id')) if _owner_incident(incident) else ()):
        if sid:store.set_meta(KEY+':session:'+sid,incident['id'])
    store.event('controller_recovery_state',incident_id=incident['id'],state=incident['state'],reason=incident.get('reason'))


def supersede_adopted_work(store, task):
    """Close only incidents for the exact engineering attempt just recovered.

    Called inside tree.adopt's transaction. Inactive incident records can be
    updated without replacing an unrelated current recovery owner.
    """
    receipt=verified_tree_adoption(store,task)
    if not receipt:return []
    meta=store.meta(KEY,{})
    records={}
    for row in store.db.execute('SELECT value FROM meta WHERE key LIKE ?', (KEY+':incident:%',)):
        item=json.loads(row[0]);records[item['id']]=item
    active=meta.get('active') or {}
    if active:records[active['id']]=active
    changed=[]
    for incident in records.values():
        if (_owner_incident(incident) or incident.get('failed_task_id')!=task['id']
                or incident.get('failed_attempt_id')!=receipt['attempt_id']
                or incident.get('state') in {'recovered','superseded'}):continue
        incident['resolution']={'kind':'tree_artifact_adoption','proposal_id':receipt['proposal_id'],
            'candidate_id':receipt['candidate_id'],'attempt_id':receipt['attempt_id'],
            'validation_receipt':receipt['validation_receipt'],'adopted_at':receipt['adopted_at']}
        _save(store,meta,incident,'superseded','Validated engineering artifact adopted as '+receipt['candidate_id']+
            '; original implementation and diagnostic failures remain recorded',activate=active.get('id')==incident['id'])
        changed.append(incident['id'])
    return changed


def _superseded(controller, incident, *, applying=False):
    store=controller.store;owner=store.meta(OWNER,{})
    if not _allowed(controller):return 'Recovery disabled, run paused/stopped, or deadline reached'
    if _operator_pending(store):return 'An explicit operator message took over'
    if applying and _deployment(store):return 'A deployment took over before recovery application'
    if _route(controller)!=_incident_route(incident):
        return 'Recovery authorization or model/profile/workspace configuration changed'
    if not _owner_incident(incident):
        task=store.task(incident['failed_task_id']);attempt=_attempt(store,task)
        if not task or not attempt or (applying and attempt['id']!=incident['failed_attempt_id']):
            return 'The blocked task or attempt changed'
        if applying and not _blocking_error(store,task,owner):return 'The blocked work was resolved or explicitly closed'
        return None
    if applying and (owner.get('current_session_id')!=incident['failed_session_id'] or owner.get('active_turn_task_id')):
        return 'The current owner changed before recovery application'
    if applying and (owner.get('status')!='blocked' or owner.get('last_error')!=incident['failed_error']):
        return 'The failed owner condition changed before recovery application'
    if applying and any(t['kind']=='controller' and t['created_at']>incident['created_at'] for t in store.tasks()):
        return 'Another owner turn took responsibility after this incident'
    return None


def _decision(result):
    if result.get('outcome')!='completed':raise ValueError('Recovery diagnostic did not complete')
    response=result.get('response')
    if not isinstance(response,str) or len(response)>16000:raise ValueError('Missing or excessive diagnostic response')
    text=response.strip().removeprefix('\ufeff').strip()
    fence=re.fullmatch(r'```(?:json)?[ \t]*\r?\n(.*?)\r?\n```',text,re.DOTALL|re.IGNORECASE)
    value=json.loads(fence.group(1) if fence else text)
    proposal=value.get('recovery') if isinstance(value,dict) else None
    if (not isinstance(value,dict) or value.get('outcome')!='completed' or
            set(value)-{'outcome','recovery','evaluations','usage','artifacts','release'}):
        raise ValueError('Diagnostic response must contain only the recovery proposal and empty worker fields')
    if not isinstance(proposal,dict) or proposal.get('decision') not in {'resume_scoped','needs_attention'}:
        raise ValueError('Invalid recovery decision')
    if set(proposal)!={'decision','reason','handoff'}:raise ValueError('Recovery proposal requires exactly decision, reason and handoff')
    for key,limit in [('reason',3000),('handoff',6000)]:
        if not isinstance(proposal.get(key),str) or not proposal[key].strip() or len(proposal[key])>limit:
            raise ValueError('Invalid recovery '+key)
    if any(value.get(k) for k in ('evaluations','usage')):
        raise ValueError('Diagnostic cannot provide scores or accounting')
    # Older advisers repeat evidence paths and release descriptions in the worker
    # envelope. These are untrusted annotations, never merged into task results.
    # Release/model checks use the executor's receipt, not this response text.
    if any(k in value and not isinstance(value[k],dict) for k in ('artifacts','release')):
        raise ValueError('Diagnostic annotations must be objects')
    return proposal


def _apply(controller, meta, incident, task):
    store=controller.store;owner=store.meta(OWNER,{})
    stale=_superseded(controller,incident,applying=True)
    original=store.task(incident['failed_task_id']);attempt=_attempt(store,original)
    if stale or not attempt or attempt['id']!=incident['failed_attempt_id'] or not (
            _released(attempt) if _owner_incident(incident) else _source_released(store,original,attempt)):
        _save(store,meta,incident,'superseded',stale or 'Original failed owner identity or release no longer matches');return
    if not _released(_attempt(store,task)):
        _save(store,meta,incident,'needs_attention','Diagnostic execution release is unconfirmed');return
    incident['decision_format']=DECISION_FORMAT
    try:proposal=_decision(task.get('result') or {})
    except (ValueError,TypeError) as exc:
        incident['diagnostic_error']={'code':'INVALID_DIAGNOSTIC_RESPONSE','message':str(exc)[:600]}
        _save(store,meta,incident,'needs_attention',str(exc));return
    incident.pop('diagnostic_error',None)
    model=(task.get('result') or {}).get('execution_model') or {}
    incident['diagnostic_session_id']=model.get('session_id') or (task.get('result') or {}).get('session_id')
    incident['diagnostic_binding']=_binding(model)
    diagnostic=_incident_route(incident)['diagnostic']
    if (not incident['diagnostic_session_id'] or model.get('provider')!=diagnostic['provider'] or
            model.get('model')!=diagnostic['model']):
        _save(store,meta,incident,'needs_attention','Diagnostic model/provider binding is missing or differs');return
    if proposal['decision']=='needs_attention':
        _save(store,meta,incident,'needs_attention',proposal['reason']);return
    if incident.get('applied_at'):
        _save(store,meta,incident,'needs_attention','This incident already used its one continuation');return
    now=time.time();sid=incident['failed_session_id']
    if _owner_incident(incident):
        previous=owner.setdefault('previous_session_ids',[])
        if sid and sid not in previous:previous.append(sid)
        owner.update(current_session_id=None,rotation_previous_session_id=sid,
            rotation_reason='Authorized scoped recovery '+incident['id'],status='idle',active_turn_task_id=None,
            next_wake_at=None,wait=None,recovery_count=0,recovery_incident_id=incident['id'])
        # Keep last_error and failed-event provenance. Origin is never an operator message.
        store.set_meta(OWNER,owner)
    # A local incident queues work for the existing owner, never rotates or interrupts it.
    owner_route=_incident_route(incident)['owner']
    message_id=store._enqueue_record('conversation',{'kind':'codex','native_message':True,
        'conversation':True,'conversation_mode':'queue','category':'engineering','gpus':0,
        'resource_class':'codex','resource_key':'controller-conversation',
        'model':owner_route['model'],'provider':owner_route['provider'],'reasoning_effort':owner_route['reasoning_effort'],
        'origin':'controller_recovery','recovery_incident_id':incident['id'],
        'message_id':'recovery:'+incident['id'],'message_text':proposal['handoff'],'prompt':proposal['handoff'],
        'recovery_reason':proposal['reason']},dedupe_key='recovery-handoff:'+incident['id'],max_attempts=1,priority=105)
    incident.update(applied_at=now,message_task_id=message_id,applied_event_id=store.db.execute('SELECT MAX(id) FROM events').fetchone()[0],
                    verify_until=now+incident['verify_seconds'])
    _save(store,meta,incident,'verifying','Scoped continuation applied; waiting for actual work and a valid owner handoff')


def _verify(controller, meta, incident):
    store=controller.store;owner=store.meta(OWNER,{})
    stale=_superseded(controller,incident)
    if stale:_save(store,meta,incident,'superseded',stale);return
    turns=[t for t in store.tasks() if t['kind']=='controller' and
           (t['spec'].get('recovery_incident_id')==incident['id'] or incident['message_task_id'] in t['spec'].get('message_ids',[]))]
    valid_turns=[]
    for turn in turns:
        result=turn.get('result') or {};sid=result.get('session_id')
        if sid:incident['new_session_id']=sid
        if turn['state'] in {'ready','running'}:continue
        handoff=store.meta('native_handoff:'+turn['id'])
        if (turn['state']!='done' or not handoff or handoff.get('mode') not in {'wait','continue','complete'} or
                handoff.get('mode')=='wait' and wake_condition(store,handoff) is None or not _released(_attempt(store,turn))):
            incident['continuation_failure']={k:(result.get('failure') or {}).get(k) for k in ('code','message')}
            incident['owner_failed']=True
            _save(store,meta,incident,'needs_attention','Scoped owner failed, was refused again, or ended without a valid handoff');return
        valid_turns.append(turn)
    proof=None
    if valid_turns and not incident['related_task_ids'] and not owner.get('last_error'):
        proof={'kind':'owner_handoff','owner_task_id':valid_turns[-1]['id']}
    scopes=set(incident.get('related_scopes',[]));candidates=set(incident.get('related_candidates',[]))
    for row in store.db.execute('SELECT * FROM events WHERE id>? ORDER BY id',(incident['applied_event_id'],)):
        detail=json.loads(row['detail'])
        if row['type']=='smoke_review_recovered' and row['task_id'] in incident['related_task_ids']:
            receipt=store.meta('smoke_recovery:'+row['task_id'],{})
            if receipt.get('verdict') in {'pass','fail'} and receipt.get('owner_turn') in [t['id'] for t in valid_turns]:
                proof={'event_id':row['id'],'task_id':row['task_id'],'kind':'saved_review','verdict':receipt['verdict'],
                       'owner_task_id':receipt['owner_turn']};break
        task=store.task(row['task_id']) if row['task_id'] else None
        if (valid_turns and row['type']=='task_finished' and row['task_id'] in incident['related_task_ids'] and
                task and task['kind']!='smoke' and task['state']=='done' and
                _source_released(store,task,_attempt(store,task))):
            proof={'kind':'task_completed','task_id':task['id'],'event_id':row['id'],
                   'owner_task_id':valid_turns[-1]['id']};break
        if (valid_turns and row['type']=='algorithm_version_closed' and detail.get('candidate_id') in candidates and
                any(t['created_at']<=row['at']<=t['updated_at'] for t in valid_turns)):
            proof={'kind':'version_disposition','candidate_id':detail['candidate_id'],'event_id':row['id'],
                   'disposition':detail.get('disposition'),'owner_task_id':valid_turns[-1]['id']};break
        scientific_failure=any(((store.task(tid) or {}).get('result') or {}).get('smoke_review',{}).get('verdict')=='fail'
                               for tid in incident['related_task_ids'])
        creating_turn=next((t for t in valid_turns if t['created_at']<=task['created_at']<=t['updated_at']),None) if task else None
        if (row['type'] in {'task_started','task_finished'} and task and task['kind'] in WORK and
                (task['scope'] in scopes or task.get('candidate_id') in candidates) and
                task['created_at']>=incident['applied_at'] and task['attempts']>0 and scientific_failure and creating_turn):
            proof={'event_id':row['id'],'task_id':task['id'],'kind':'related_work','owner_task_id':creating_turn['id']}
    if proof:
        incident['verification']={**proof,'status':'verified'}
        _save(store,meta,incident,'recovered','Owner completed a valid handoff and the blocked work progressed');return
    if time.time()>=incident['verify_until']:
        _save(store,meta,incident,'needs_attention','Recovery verification timed out without both a valid owner handoff and related work progress');return
    # Save new SID once; no event or model calls for unchanged verification polls.
    if incident!=meta.get('active'):meta['active']=incident;store.set_meta(KEY,meta)


def tick(controller):
    """Called after ordinary completions and before owner decisions. No nested model loop."""
    store=controller.store;cfg,enabled=_settings(controller)
    with store.transaction():
        meta=store.meta(KEY,{'enabled':enabled,'state':'idle','active':None,'history':[]})
        if meta.get('enabled')!=enabled:meta['enabled']=enabled;store.set_meta(KEY,meta)
        incident=dict(meta['active']) if meta.get('active') else None
        if (incident and incident['state']=='needs_attention' and not incident.get('applied_at')
                and incident.get('decision_format',0)<DECISION_FORMAT and _allowed(controller)
                and not _operator_pending(store) and not _deployment(store)):
            # Reparse a saved diagnostic once after a format fix. No new model
            # request, changed authorization, or second continuation is granted.
            task=store.task(incident.get('diagnostic_task_id'))
            if task and task['state']=='done':
                incident['diagnostic_reconciliation']={'at':time.time(),'previous_reason':incident.get('reason'),
                                                       'previous_state':incident['state']}
                incident['decision_format']=DECISION_FORMAT
                _apply(controller,meta,incident,task)
                return True
        if incident and incident['state'] in OPEN:
            if not _allowed(controller):_save(store,meta,incident,'superseded','Recovery disabled or experiment no longer active');return True
            if incident['state']=='verifying':
                old=dump(meta);_verify(controller,meta,incident);return dump(store.meta(KEY,meta))!=old
            task=store.task(incident.get('diagnostic_task_id'))
            stale=_superseded(controller,incident,applying=True)
            if stale:_save(store,meta,incident,'superseded',stale);return True
            if task and task['state'] in {'ready','running'}:return False
            if not task:_save(store,meta,incident,'needs_attention','Diagnostic task is missing');return True
            _apply(controller,meta,incident,task);return True
        if incident and incident['state']=='needs_attention' and (not enabled or _operator_pending(store)):
            _save(store,meta,incident,'superseded','An explicit operator message took over');return True
        if incident and incident['state']=='needs_attention' and (_owner_incident(incident) or incident.get('owner_failed')):
            return False  # A different local incident cannot spend another blocked-owner continuation.
        if not _allowed(controller) or _operator_pending(store) or _deployment(store):return False
        owner=store.meta(OWNER,{})
        now=time.time();interval=_check_interval(cfg)
        periodic=now >= meta.get('next_check_at',0)
        watermark=int(cfg.get('enabled_after_event_id',0))
        rows=list(store.db.execute("SELECT * FROM events WHERE id>? AND type='task_finished' ORDER BY id DESC",(watermark,)))
        candidates=[(row,store.task(row['task_id']),'event') for row in rows]
        if periodic:
            # Reconcile durable task/owner state even if its completion event was missed.
            event_tasks={row['task_id'] for row in rows}
            boundary=store.db.execute('SELECT at FROM events WHERE id=?',(watermark,)).fetchone()
            check_after=max(cfg.get('check_after',0),boundary['at'] if boundary else 0)
            candidates.extend((None,t,'status_check') for t in store.tasks()
                              if t['id'] not in event_tasks and t['updated_at'] > check_after)
            meta.update(last_check_at=now,next_check_at=now+interval,check_interval_seconds=interval)
            meta['last_check']={'at':now,'owner_status':owner.get('status'),
                'blocked_tasks':sum(bool(_blocking_error(store,t,owner)) for _,t,_ in candidates)}
            store.set_meta(KEY,meta)
        # A blocked owner takes precedence; local incidents may be diagnosed while it is busy.
        candidates.sort(key=lambda row:row[1] is None or row[1]['kind']!='controller')
        found=None
        for row,task,trigger in candidates:
            issue=_blocking_error(store,task,owner)
            if not issue:continue
            attempt=_attempt(store,task)
            if not attempt:continue
            is_owner=task['kind']=='controller'
            if is_owner:
                if attempt['result'].get('session_id')!=owner.get('current_session_id'):continue
                if not _released(attempt):continue
            elif not _source_released(store,task,attempt):continue
            if store.meta(KEY+':attempt:'+attempt['id']):continue
            related=_related(store,task,owner) if is_owner else [task]
            related_ids={t['id'] for t in related}
            indexed=[store.meta(KEY+':work:'+tid) for tid in related_ids]
            if is_owner:indexed.append(store.meta(KEY+':session:'+str(owner.get('current_session_id'))))
            records=[store.meta(KEY+':incident:'+iid) for iid in dict.fromkeys(indexed) if iid]
            previous=next((r for r in records if r and r.get('state')!='recovered'),None)
            if previous:
                # Rotation/operator takeover never grants another automatic attempt at the same work.
                if is_owner and previous.get('continuation_failure',{}).get('attempt_id')!=attempt['id']:
                    previous=dict(previous)
                    previous['continuation_failure']={'task_id':task['id'],'attempt_id':attempt['id'],
                        'session_id':owner.get('current_session_id'),'code':issue.get('code')}
                    _save(store,meta,previous,'needs_attention','The same unresolved blocked work failed again; its automatic recovery is already used')
                    store.set_meta(KEY+':attempt:'+attempt['id'],previous['id'])
                    return True
                continue
            found=(row,task,attempt,issue,related,trigger);break
        if not found:return False
        row,task,attempt,issue,related,trigger=found
        is_owner=task['kind']=='controller'
        failed_execution=_review_execution(store,attempt) if task['kind']=='smoke' else attempt['result']
        native=controller.config.get('agent_native',{})
        binding=(attempt['result'].get('execution_model') or owner.get('execution',{})) if is_owner else owner.get('execution',{})
        iid='r-'+hashlib.sha256((str(store.root)+':'+attempt['id']).encode()).hexdigest()[:20]
        seconds=cfg.get('verify_seconds',900)
        if isinstance(seconds,bool) or not isinstance(seconds,(int,float)) or not math.isfinite(seconds) or seconds<=0:seconds=900
        incident={'id':iid,'state':'diagnosing','created_at':time.time(),'event_id':row['id'] if row else None,'target':'owner' if is_owner else 'task','trigger':trigger,
            'owner_session_id':owner.get('current_session_id'),
            'failed_task_id':task['id'],'failed_attempt_id':attempt['id'],'failed_session_id':failed_execution.get('session_id') if not is_owner else owner.get('current_session_id'),
            'failed_error':issue,'authorization':cfg['authorization'],
            'route':_route(controller),
            'owner_binding':_binding(binding),'owner_route':_owner_route(controller.config),
            'diagnostic_route':_diagnostic_route(controller.config),
            'related_task_ids':[t['id'] for t in related], 'related_scopes':list(dict.fromkeys(t['scope'] for t in related)),
            'related_candidates':list(dict.fromkeys(t['candidate_id'] for t in related)),
            'provider':native.get('provider','krill'),'model':native.get('model','gpt-6-astra'),'profile':native.get('profile','krill'),
            'reasoning_effort':native.get('reasoning_effort','high'),'verify_seconds':seconds}
        if meta.get('active'):
            history=meta.setdefault('history',[]);history.append(meta['active']);meta['history']=history[-10:]
        if row:meta['last_event_id']=max(meta.get('last_event_id',0),row['id'])
        if binding.get('provider')!=incident['provider'] or binding.get('model')!=incident['model']:
            _save(store,meta,incident,'needs_attention','Owner model/provider binding differs from configured recovery route');return True
        try:packet=_packet(controller,incident,owner,task,related)
        except (OSError,ValueError,TypeError,AttributeError,IndexError):
            _save(store,meta,incident,'needs_attention','Linked incident evidence is malformed or unavailable');return True
        prompt=Path(__file__).with_name('recovery_prompt.md').read_text()+'\nIncident facts:\n'+dump(packet)
        diagnostic_seconds=cfg.get('diagnostic_seconds',600)
        if isinstance(diagnostic_seconds,bool) or not isinstance(diagnostic_seconds,(int,float)) or not math.isfinite(diagnostic_seconds) or diagnostic_seconds<=0:diagnostic_seconds=600
        diagnostic=incident['diagnostic_route']
        spec={'kind':'codex','conversation':True,'read_only_side':True,'sandbox':'read-only','final_response_file':True,
              'category':'engineering',**diagnostic,'cwd':native.get('workspace',str(store.root)),
              'prompt':prompt,'gpus':0,'resource_class':'codex','resource_key':'controller-recovery',
              'recovery_incident_id':iid,'estimated_seconds':0,'timeout_seconds':diagnostic_seconds}
        if native.get('codex_binary'):spec['codex_binary']=native['codex_binary']
        incident['diagnostic_task_id']=store._enqueue_record('controller_recovery',spec,
            dedupe_key='recovery-diagnostic:'+iid,max_attempts=1,priority=95)
        _save(store,meta,incident,'diagnosing','One authorized read-only diagnostic queued')
        return True


def hold_owner(store):
    """Never prevents a genuine operator takeover or cancels an active owner."""
    if _operator_pending(store):return False
    meta=store.meta(KEY,{})
    if not meta.get('enabled'):return False
    incident=meta.get('active') or {}
    return (_owner_incident(incident) or incident.get('owner_failed')) and incident.get('state') in {'diagnosing','needs_attention'}


def recovery_message(store, task):
    incident=store.meta(KEY,{}).get('active') or {}
    if task['kind']=='controller':
        task=next((store.task(tid) for tid in task['spec'].get('message_ids',[]) if
                   (store.task(tid) or {}).get('spec',{}).get('origin')=='controller_recovery'),None)
        if not task:return None
    if task['spec'].get('origin')!='controller_recovery' or task['spec'].get('recovery_incident_id')!=incident.get('id'):return None
    return {'incident_id':incident['id'],'origin':'controller_recovery','handoff':task['spec']['message_text'],
            'reason':task['spec'].get('recovery_reason'),'authorization':incident['authorization'],
            'previous_failure':incident['failed_error'],'previous_session_id':incident['failed_session_id'],
            'failed_attempt_id':incident['failed_attempt_id'],'related_task_ids':incident['related_task_ids'],
            'diagnostic_task_id':incident['diagnostic_task_id'],'target':incident.get('target','owner')}


def projection(store, config=None):
    """Allowlisted UI facts; never diagnostic prompts, full handoffs or raw responses."""
    meta=store.meta(KEY,{})
    keys={'id','state','created_at','updated_at','closed_at','event_id','failed_task_id','failed_attempt_id',
          'failed_session_id','related_task_ids','diagnostic_task_id','diagnostic_session_id','message_task_id',
          'applied_at','verify_until','new_session_id','reason','verification','resolution','target','trigger','owner_session_id'}
    def public(item):
        if not item:return None
        row={k:v for k,v in item.items() if k in keys}
        row['failed_error']={k:(item.get('failed_error') or {}).get(k) for k in ('code','message')}
        routes=_incident_route(item)
        row['owner_route']=_public_route(routes['owner'])
        row['diagnostic_route']=_public_route(routes['diagnostic'])
        row['owner_binding']=_binding(item.get('owner_binding',{}))
        row['diagnostic_binding']=_binding(item.get('diagnostic_binding',{}))
        return row
    cfg=(config or {}).get('recovery_agent') or {}
    enabled=bool(cfg.get('enabled') and isinstance(cfg.get('authorization'),str) and cfg['authorization'].strip()) if config else bool(meta.get('enabled'))
    diagnostic=_diagnostic_route(config) if config is not None else _incident_route(meta.get('active') or {})['diagnostic']
    return {'enabled':enabled,'diagnostic':_public_route(diagnostic),
            'state':meta.get('state','idle'),'active':public(meta.get('active')),
            'status_check':{'interval_seconds':_check_interval(cfg),'last_check_at':meta.get('last_check_at'),
                            'next_check_at':meta.get('next_check_at'),'last_check':meta.get('last_check')},
            'history':[public(x) for x in meta.get('history',[])]}
