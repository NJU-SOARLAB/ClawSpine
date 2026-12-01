"""Periodic owner wake event; never a second scheduler or a separate model process."""
import argparse
import hashlib
import json
from pathlib import Path
import time

from .store import Store, epoch

KEY = 'controller_heartbeat'
PROMPT = Path(__file__).with_name('heartbeat_prompt.md')
INACTIVE = {'paused','stopped','finished','completed','cancelled'}


def settings(config):
    value=config.get(KEY,{})
    if not isinstance(value,dict) or type(value.get('enabled',False)) is not bool:
        raise ValueError('Invalid heartbeat settings')
    seconds=value.get('interval_seconds',1800)
    if type(seconds) is not int or seconds<60:raise ValueError('Heartbeat interval must be an integer of at least 60 seconds')
    return bool(value.get('enabled')), seconds


def eligible(store,config,*,now=None):
    """Recheck at delivery as well as at timer time; a queued event cannot undo stop."""
    now=time.time() if now is None else now
    enabled,_=settings(config)
    if not enabled:return 'disabled'
    native=config.get('agent_native',{})
    if not native.get('enabled') or not native.get('goal'):return 'no_active_owner_goal'
    if store.meta('status') in INACTIVE:return 'run_inactive'
    if config.get('deadline') is not None and now>=epoch(config['deadline']):return 'deadline_reached'
    owner=store.meta('native_controller',{})
    if owner.get('status') in {'paused','complete','interrupted'}:return 'owner_inactive'
    if owner.get('blocked_owner'):return 'owner_release_unconfirmed'
    error=owner.get('last_error') or {}
    if error.get('requires_external_resolution') or error.get('provider_refusal') or error.get('code')=='CODEX_POLICY_BLOCK':
        return 'owner_provider_restriction'
    if (owner.get('liveness') or {}).get('status')=='needs_attention':return 'owner_needs_attention'
    if owner.get('status')=='blocked' and owner.get('recovery_count',0)>=3:return 'owner_retry_exhausted'
    recovery=(store.meta('controller_recovery',{}) or {}).get('active') or {}
    if (recovery.get('target','owner')=='owner' or recovery.get('owner_failed')) and recovery.get('state') in {'diagnosing','verifying','needs_attention'}:
        return 'recovery_owns_incident'
    return None


def fire(store,config,*,now=None):
    """Record at most one pending heartbeat; duplicate timer invocations are harmless."""
    now=time.time() if now is None else now
    _,interval=settings(config)
    slot=int(now//interval)
    with store.transaction():
        previous=store.meta(KEY,{})
        reason=eligible(store,config,now=now)
        if reason:return {'status':'skipped','reason':reason}
        tasks=store.tasks()
        active_owner=store.meta('native_controller',{}).get('active_turn_task_id')
        if active_owner and any(t['id']==active_owner and t['state'] in {'ready','running'} for t in tasks):
            # Its current round already owns progress inspection. Do not interrupt
            # it or queue an obsolete review behind a long-running model turn.
            receipt={'status':'skipped','reason':'owner_busy','at':now,'slot':slot}
        elif any(t['state'] in {'ready','running'} and
                 (t['spec'].get('native_deployment') or t['spec'].get('native_message')) for t in tasks):
            receipt={'status':'skipped','reason':'explicit_work_pending','at':now,'slot':slot}
        elif previous.get('last_slot')==slot:
            return {'status':'skipped','reason':'same_interval','event_id':previous.get('last_event_id')}
        elif previous.get('pending_event_id',0)>store.meta('native_controller',{}).get('handled_event_id',0):
            return {'status':'coalesced','event_id':previous['pending_event_id']}
        else:
            prompt=PROMPT.read_text()
            store.event('native_heartbeat',interval_seconds=interval,slot=slot,
                        prompt_sha256=hashlib.sha256(prompt.encode()).hexdigest(),prompt=prompt)
            event_id=store.db.execute('SELECT last_insert_rowid()').fetchone()[0]
            receipt={'status':'queued','event_id':event_id,'at':now,'slot':slot}
            previous.update(pending_event_id=event_id,last_event_id=event_id,last_queued_at=now,
                            prompt_sha256=hashlib.sha256(prompt.encode()).hexdigest())
        store.set_meta(KEY,{**previous,'last_slot':slot,'last_tick_at':now,'last_tick':receipt})
        return receipt


def projection(store,config):
    enabled,interval=settings(config)
    state=store.meta(KEY,{})
    return {'enabled':enabled,'interval_seconds':interval,'prompt_file':str(PROMPT),**state}


def main(argv=None):
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('--root',type=Path,required=True)
    args=parser.parse_args(argv)
    from .ai_routes import effective_config
    config=effective_config(json.loads((args.root/'evolution.json').read_text()))
    store=Store(args.root)
    try:print(json.dumps(fire(store,config)))
    finally:store.close()


if __name__=='__main__':main()
