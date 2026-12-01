"""Incident recovery using CPU fixtures only; never model/robot/remote calls."""
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.conversation import send
from tools.self_evolution import recovery
from tools.self_evolution.store import Store
from tools.self_evolution.worker import Execution


POLICY={'code':'CODEX_POLICY_BLOCK','message':'Provider classified the fixture request as cyber risk',
        'retryable':False,'requires_external_resolution':True}


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run'
        self.cfg={'id':'recovery-fixture','deadline':time.time()+3600,'limits':{'max_workers':4,'max_gpus':0},
            'agent_native':{'enabled':True,'goal':'Compare navigation candidates','workspace':str(Path(self.tmp.name)),
                            'profile':'krill','provider':'krill'},
            'recovery_agent':{'enabled':True,'authorization':'User authorized one scoped recovery per new incident',
                              'enabled_after_event_id':0,'verify_seconds':900}}
        initialize(self.root,self.cfg);self.c=Controller(self.root);self.addCleanup(self.c.close);self.s=self.c.store

    def failure(self, *, release=True, sid='old-owner', related=True):
        related_ids=[]
        if related:
            tid=self.s.enqueue('smoke',{'kind':'command','argv':['true'],'gpus':0,'model':'qwen',
                'units':[{'episode_id':'public-one','instruction':'Observe the camera, turn left, compare images, then STOP.'}],
                'smoke_review_contract':'actor-task-v2'},scope='room/qwen',max_attempts=1)
            t=self.s.claim('worker',self.cfg['limits'])
            p=self.root/'attempts'/t['attempt_id']/'smoke-evidence.json';p.parent.mkdir(parents=True);p.write_text(json.dumps({
                'body_outcome':'completed','evidence':[{'model':{'description':'Actor compared two hallway images.'},
                'tools':{'calls':[{'name':'observe'},{'name':'navigation_act'}]}}]}))
            self.s.finish(tid,t['attempt_id'],{'outcome':'external_blocked','failure':POLICY,
                'release':{'scheduler_released':True},'smoke_review':{'verdict':'uncertain'},'artifacts':{'smoke_evidence':str(p)}})
            related_ids=[tid]
        tid=self.s.enqueue('controller',{'kind':'codex','native_controller':True,'prompt':'Owner task',
            'native_event_cutoff':0,'observed_event_ids':[],'gpus':0},max_attempts=1)
        task=self.s.claim('owner',self.cfg['limits'])
        self.assertEqual(task['id'],tid)
        result={'outcome':'external_blocked','failure':POLICY,'terminal_error':POLICY,'session_id':sid,
                'release':{'process_group_released':release},
                'execution_model':{'provider':'krill','model':'gpt-6-astra','session_id':sid}}
        self.s.finish(tid,task['attempt_id'],result)
        state=self.s.meta('native_controller');state.update(status='blocked',active_turn_task_id=None,
            current_session_id=sid,last_error=POLICY,last_handoff={'mode':'wait','task_ids':related_ids},
            execution={'provider':'krill','model':'gpt-6-astra','reasoning_effort':'high'})
        self.s.set_meta('native_controller',state)
        return tid,task['attempt_id'],related_ids

    def diagnostic(self, decision='resume_scoped', *, outcome='completed', release=True, binding=None):
        incident=self.s.meta(recovery.KEY)['active'];task=self.s.claim('diagnostic',self.cfg['limits'])
        self.assertEqual(task['id'],incident['diagnostic_task_id'])
        result={'outcome':outcome,'session_id':'diagnostic-sid','release':{'process_group_released':release},
            'execution_model':binding or {'provider':'krill','model':'gpt-6-astra','session_id':'diagnostic-sid'},
            'response':json.dumps({'outcome':'completed','recovery':{'decision':decision,
                'reason':'Public navigation evidence supports a bounded review continuation',
                'handoff':'Inspect the saved original navigation images and complete the unchanged eight checks.'}})}
        if outcome!='completed':result['failure']={'code':'CODEX_ERROR','message':'Diagnostic failed','retryable':True}
        self.s.finish(task['id'],task['attempt_id'],result)
        return task

    def resumed_owner(self, *, result=None, handoff=True):
        incident=self.s.meta(recovery.KEY)['active']
        tid=self.s.enqueue('controller',{'kind':'codex','native_controller':True,'prompt':'Continuation',
            'message_ids':[incident['message_task_id']],'native_event_cutoff':incident['applied_event_id'],
            'recovery_incident_id':incident['id']},max_attempts=1)
        task=self.s.claim('new-owner',self.cfg['limits']);self.assertEqual(task['id'],tid)
        state=self.s.meta('native_controller');state.update(current_session_id='new-owner',active_turn_task_id=tid)
        self.s.set_meta('native_controller',state)
        if handoff:self.s.set_meta('native_handoff:'+tid,{'mode':'continue','task_ids':[],'reason':'Work progressed'})
        self.s.finish(tid,task['attempt_id'],result or {'outcome':'completed','session_id':'new-owner','release':{'process_group_released':True}})
        state.update(active_turn_task_id=None,last_error=(result or {}).get('failure'));self.s.set_meta('native_controller',state)
        return tid

    def test_healthy_disabled_historic_and_local_only_failures_make_no_diagnostic(self):
        for _ in range(5):self.assertFalse(recovery.tick(self.c))
        self.failure()
        self.c.config['recovery_agent']['enabled']=False;self.assertFalse(recovery.tick(self.c))
        self.c.config['recovery_agent']['enabled']=True
        self.c.config['recovery_agent']['enabled_after_event_id']=self.s.db.execute('SELECT MAX(id) FROM events').fetchone()[0]
        self.assertFalse(recovery.tick(self.c))
        state=self.s.meta('native_controller');state['last_error']=None;self.s.set_meta('native_controller',state)
        self.c.config['recovery_agent']['enabled_after_event_id']=0;self.assertFalse(recovery.tick(self.c))
        self.assertFalse([t for t in self.s.tasks() if t['kind']=='controller_recovery'])

    def test_one_diagnostic_readonly_packet_and_one_atomic_application(self):
        original,attempt,related=self.failure();before=[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')]
        self.assertTrue(recovery.tick(self.c))
        for _ in range(5):self.assertFalse(recovery.tick(self.c))
        tasks=[t for t in self.s.tasks() if t['kind']=='controller_recovery'];self.assertEqual(len(tasks),1)
        spec=tasks[0]['spec'];self.assertEqual(spec['sandbox'],'read-only');self.assertTrue(spec['read_only_side'])
        self.assertTrue(spec['conversation']);self.assertTrue(spec['final_response_file']);self.assertEqual(tasks[0]['max_attempts'],1)
        self.assertEqual(spec['gpus'],0);self.assertNotIn('resume_session_id',spec)
        self.assertIn('Observe the camera',spec['prompt']);self.assertIn('actor-task-v2',spec['prompt'])
        with patch.object(Execution,'_expand',side_effect=lambda x:x):
            ex=Execution(spec,self.root/'fake');ex._result_file=self.root/'answer.json';args=ex._command()
        self.assertIn('features.shell_tool=false',args);self.assertIn('features.unified_exec=false',args)
        self.assertIn('sandbox_mode="read-only"',args);self.assertNotIn('resume',args)
        self.diagnostic();self.assertTrue(recovery.tick(self.c))
        meta=self.s.meta(recovery.KEY);self.assertEqual(meta['state'],'verifying')
        owner=self.s.meta('native_controller');self.assertIsNone(owner['current_session_id'])
        self.assertEqual(owner['last_error'],POLICY);self.assertIn('old-owner',owner['previous_session_ids'])
        msg=self.s.task(meta['active']['message_task_id']);self.assertEqual(msg['spec']['origin'],'controller_recovery')
        self.assertEqual(recovery.recovery_message(self.s,msg)['previous_failure'],POLICY)
        self.assertEqual(before,[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')][:len(before)])
        for _ in range(5):recovery.tick(self.c)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='conversation']),1)
        public=json.dumps(recovery.projection(self.s,self.cfg));self.assertNotIn(msg['spec']['message_text'],public)

    def test_real_review_and_valid_handoff_required_not_health_or_session(self):
        _,_,related=self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        turn=self.resumed_owner();self.s.event('dashboard_incident',reason='Healthy');self.s.event('task_finished',outcome='completed')
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'verifying')
        self.s.set_meta('smoke_recovery:'+related[0],{'verdict':'fail','owner_turn':turn})
        self.s.event('smoke_review_recovered',related[0],owner_turn=turn)
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'recovered')
        self.assertEqual(self.s.meta(recovery.KEY)['active']['verification']['verdict'],'fail')
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM evaluations').fetchone()[0],0)

    def test_second_refusal_or_generic_failure_or_missing_handoff_cannot_recurse(self):
        self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        self.resumed_owner(result={'outcome':'external_blocked','failure':POLICY,'session_id':'new-owner',
                                  'release':{'process_group_released':True}})
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        for _ in range(5):self.assertFalse(recovery.tick(self.c))
        self.assertTrue(recovery.hold_owner(self.s))
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)

    def test_failed_diagnostic_and_unreleased_owner_never_replaced(self):
        self.failure(release=False);self.assertFalse(recovery.tick(self.c))
        task=next(t for t in self.s.tasks() if t['kind']=='controller')
        result=task['result'];result['release']['process_group_released']=True
        self.s.db.execute('UPDATE attempts SET result=? WHERE task_id=?',(json.dumps(result),task['id']))
        recovery.tick(self.c);self.diagnostic(outcome='infra_error');recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')
        self.assertFalse([t for t in self.s.tasks() if t['kind']=='conversation'])

    def test_operator_takeover_discards_late_diagnostic(self):
        self.failure();recovery.tick(self.c);self.diagnostic()
        send(self.s,'I will handle this','human-takeover',mode='queue')
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertFalse(recovery.hold_owner(self.s));self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')
        self.assertFalse([t for t in self.s.tasks() if t['spec'].get('origin')=='controller_recovery'])

    def test_stop_deadline_disabled_and_deployment_discard_pending_application(self):
        self.failure();recovery.tick(self.c);self.diagnostic()
        self.s.set_meta('status','stopped');recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertFalse([t for t in self.s.tasks() if t['spec'].get('origin')=='controller_recovery'])

    def test_restart_keeps_incident_and_diagnostic_id(self):
        self.failure();recovery.tick(self.c);incident=self.s.meta(recovery.KEY)['active']
        self.c.close();self._cleanups.pop()
        self.c=Controller(self.root);self.addCleanup(self.c.close);self.s=self.c.store
        for _ in range(3):recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['active']['id'],incident['id'])
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)

    def test_timeout_has_no_model_call_and_no_worker_cancellation(self):
        self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        meta=self.s.meta(recovery.KEY);meta['active']['verify_until']=0;self.s.set_meta(recovery.KEY,meta)
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertFalse(self.s.meta('task_cancel_requests',{}))

    def test_user_takeover_cancels_unconsumed_automatic_handoff(self):
        self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        msg=self.s.meta(recovery.KEY)['active']['message_task_id']
        send(self.s,'Handle a different task first','takeover-after-apply',mode='queue')
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertEqual(self.s.task(msg)['state'],'cancelled')

    def test_same_session_condition_change_discards_stale_result(self):
        self.failure();recovery.tick(self.c);self.diagnostic()
        state=self.s.meta('native_controller');state['last_error']={'code':'DIFFERENT_ERROR'};self.s.set_meta('native_controller',state)
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')

    def test_disabled_paused_expired_and_deployment_never_apply(self):
        self.failure();recovery.tick(self.c);self.diagnostic()
        self.c.deadline=time.time()-1;recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')

    def test_diagnostic_release_and_model_binding_required(self):
        self.failure();recovery.tick(self.c);self.diagnostic(release=False);recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')

    def test_prepared_or_unrelated_work_does_not_establish_recovery(self):
        self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        self.resumed_owner()
        tid=self.s.enqueue('development',{'kind':'command','argv':['true']},scope='room/qwen')
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'verifying')
        self.s.db.execute("UPDATE tasks SET state='unavailable' WHERE id=?",(tid,))
        self.s.event('task_unavailable',tid,reason='Fixture preparation failed')
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'verifying')

    def test_completed_owner_without_handoff_needs_attention(self):
        self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        self.resumed_owner(handoff=False)
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        for _ in range(5):self.assertFalse(recovery.tick(self.c))

    def test_controller_fake_execution_runs_one_diagnostic_and_one_continuation(self):
        self.failure();seen=[]
        class Done:
            def __init__(self,spec):
                self.spec=spec;self.identity={'session_id':'diagnostic-sid' if spec.get('read_only_side') else 'replacement-sid'}
            def start(self):return self
            def poll(self):
                if self.spec.get('read_only_side'):
                    return {'outcome':'completed','response':json.dumps({'outcome':'completed','recovery':{
                        'decision':'resume_scoped','reason':'Ordinary fixture navigation review','handoff':'Read original saved navigation evidence'}}),
                        'session_id':'diagnostic-sid','release':{'process_group_released':True},
                        'execution_model':{'provider':'krill','model':'gpt-6-astra','session_id':'diagnostic-sid'}}
                return {'outcome':'external_blocked','failure':POLICY,'session_id':'replacement-sid',
                        'release':{'process_group_released':True}}
        def factory(spec,*_):
            seen.append(spec);return Done(spec)
        self.c.factory=factory
        for _ in range(7):self.c.tick()
        self.assertEqual(len(seen),2)
        self.assertTrue(seen[0]['read_only_side']);self.assertNotIn('resume_session_id',seen[1])
        self.assertIn('Authorized automatic recovery handoff',seen[1]['prompt'])
        self.assertIn('Provider classified the fixture',seen[1]['prompt'])
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'replacement-sid')
        from tools.self_evolution.conversation import messages
        self.assertFalse([m for m in messages(self.s)['messages'] if m.get('text')=='Read original saved navigation evidence'])

    def test_running_second_turn_cannot_borrow_first_turn_handoff(self):
        _,_,related=self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        self.resumed_owner();incident=self.s.meta(recovery.KEY)['active']
        second=self.s.enqueue('controller',{'kind':'codex','native_controller':True,'prompt':'Second owner turn',
            'recovery_incident_id':incident['id'],'native_event_cutoff':incident['applied_event_id']},max_attempts=1)
        claimed=self.s.claim('owner',self.cfg['limits']);self.assertEqual(claimed['id'],second)
        self.s.set_meta('smoke_recovery:'+related[0],{'verdict':'pass','owner_turn':second})
        self.s.event('smoke_review_recovered',related[0],owner_turn=second)
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'verifying')
        self.s.finish(second,claimed['attempt_id'],{'outcome':'external_blocked','failure':POLICY,
            'session_id':'new-owner','release':{'process_group_released':True}})
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')

    def test_invalid_diagnostic_cannot_inject_review_verdict(self):
        self.failure();recovery.tick(self.c);task=self.diagnostic()
        stored=self.s.task(task['id'])['result'];response=json.loads(stored['response'])
        response['smoke_review']={'verdict':'pass'};stored['response']=json.dumps(response)
        self.s.db.execute('UPDATE tasks SET result=? WHERE id=?',(json.dumps(stored),task['id']))
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertFalse([t for t in self.s.tasks() if t['spec'].get('origin')=='controller_recovery'])

    def test_route_change_before_result_discards_plan(self):
        self.failure();recovery.tick(self.c);self.diagnostic()
        self.c.config['agent_native']['profile']='changed-route'
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')
        self.assertFalse([t for t in self.s.tasks() if t['spec'].get('origin')=='controller_recovery'])

    def replace_response(self, task, response):
        result=self.s.task(task['id'])['result'];result['response']=response
        self.s.db.execute('UPDATE tasks SET result=? WHERE id=?',(json.dumps(result),task['id']))

    def test_saved_fenced_diagnostic_reconciles_once_without_new_model_or_changed_evidence(self):
        self.healthy_owner();tid=self.local_failure(kind='research',code='CODEX_ERROR')
        recovery.tick(self.c);task=self.diagnostic()
        response=json.loads(self.s.task(task['id'])['result']['response'])
        response.update(artifacts={'failed_execution':'saved/execution.json'},release={'process_group_released':True})
        self.replace_response(task,'```json\n'+json.dumps(response)+'\n```')
        before=[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')]
        meta=self.s.meta(recovery.KEY);incident=meta['active']
        recovery._save(self.s,meta,incident,'needs_attention','Expecting value: line 1 column 1 (char 0)')
        self.assertTrue(recovery.tick(self.c))
        current=self.s.meta(recovery.KEY)['active']
        self.assertEqual(current['state'],'verifying')
        self.assertEqual(current['diagnostic_task_id'],task['id'])
        self.assertIn('previous_reason',current['diagnostic_reconciliation'])
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'healthy-owner')
        for _ in range(4):recovery.tick(self.c)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='conversation']),1)
        self.assertEqual(before,[tuple(r) for r in self.s.db.execute('SELECT * FROM attempts')])
        self.assertEqual(self.s.task(tid)['state'],'unavailable')
        self.assertEqual(self.s.db.execute('SELECT COUNT(*) FROM evaluations').fetchone()[0],0)

    def test_format_reconciliation_cannot_override_actual_release_or_repeat_forever(self):
        self.failure();recovery.tick(self.c);task=self.diagnostic(release=False)
        response=json.loads(self.s.task(task['id'])['result']['response'])
        response['release']={'process_group_released':True}
        self.replace_response(task,'```json\n'+json.dumps(response)+'\n```')
        recovery.tick(self.c)
        for _ in range(4):recovery.tick(self.c)
        meta=self.s.meta(recovery.KEY)
        self.assertEqual(meta['state'],'needs_attention')
        self.assertFalse([t for t in self.s.tasks() if t['kind']=='conversation'])
        events=self.s.db.execute("SELECT COUNT(*) FROM events WHERE type='controller_recovery_state'").fetchone()[0]
        for _ in range(4):self.assertFalse(recovery.tick(self.c))
        self.assertEqual(events,self.s.db.execute("SELECT COUNT(*) FROM events WHERE type='controller_recovery_state'").fetchone()[0])

    def test_malformed_local_diagnostic_wakes_existing_owner_once_without_retry(self):
        self.healthy_owner();tid=self.local_failure(kind='research',code='CODEX_ERROR')
        recovery.tick(self.c);task=self.diagnostic();self.replace_response(task,'not JSON')
        recovery.tick(self.c)
        incident=self.s.meta(recovery.KEY)['active']
        self.assertEqual(incident['diagnostic_error']['code'],'INVALID_DIAGNOSTIC_RESPONSE')
        self.assertEqual(incident['state'],'needs_attention')
        notices=lambda:list(self.s.db.execute("SELECT * FROM events WHERE type='native_wake' AND task_id=?",(tid,)))
        self.assertEqual(len(notices()),1)
        for _ in range(4):recovery.tick(self.c)
        self.assertEqual(len(notices()),1)
        self.assertFalse(recovery.hold_owner(self.s))
        self.assertTrue(self.c.native.tick())
        owner=self.s.task(self.s.meta('native_controller')['active_turn_task_id'])
        self.assertEqual(self.c.native.execution_spec(owner)['resume_session_id'],'healthy-owner')
        self.assertEqual(self.s.task(tid)['state'],'unavailable')

    def test_response_parser_rejects_ambiguous_documents_and_claimed_measurements(self):
        proposal={'outcome':'completed','recovery':{'decision':'resume_scoped','reason':'Inspect failure','handoff':'Repair the interface'}}
        for response in ('prefix\n'+json.dumps(proposal),json.dumps(proposal)+'\n'+json.dumps(proposal),
                         '```json\n'+json.dumps(proposal)+'\n```\nextra',
                         json.dumps({**proposal,'evaluations':[{'success':True}]}),
                         json.dumps({**proposal,'usage':[{'input_tokens':100}]})):
            with self.subTest(response=response),self.assertRaises(ValueError):
                recovery._decision({'outcome':'completed','response':response})

    def test_saved_decline_is_not_changed_to_a_continuation(self):
        self.healthy_owner();self.local_failure(kind='research',code='CODEX_ERROR')
        recovery.tick(self.c);self.diagnostic(decision='needs_attention')
        meta=self.s.meta(recovery.KEY)
        recovery._save(self.s,meta,meta['active'],'needs_attention','Old parse failure')
        recovery.tick(self.c)
        for _ in range(3):recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertFalse([t for t in self.s.tasks() if t['kind']=='conversation'])

    def test_route_change_after_apply_cancels_unconsumed_handoff(self):
        self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        message=self.s.meta(recovery.KEY)['active']['message_task_id']
        self.c.config['agent_native']['profile']='changed-route'
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertEqual(self.s.task(message)['state'],'cancelled')

    def test_projection_shows_effective_authorization_not_raw_flag(self):
        self.c.config['recovery_agent']['authorization']=''
        self.assertFalse(recovery.projection(self.s,self.c.config)['enabled'])
        self.failure();self.assertFalse(recovery.tick(self.c))

    def test_user_takeover_does_not_reset_allowance_for_same_unresolved_review(self):
        _,_,related=self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        original=self.s.meta(recovery.KEY)['active']['id']
        message=send(self.s,'I will try this once','operator-one-try',mode='queue')
        recovery.tick(self.c)
        self.s.db.execute("UPDATE tasks SET state='done' WHERE id=?",(message['task_id'],))
        self.failure(related=False,sid='manual-new-session')
        owner=self.s.meta('native_controller');owner['last_handoff']={'mode':'wait','task_ids':related};self.s.set_meta('native_controller',owner)
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertEqual(self.s.meta(recovery.KEY)['active']['id'],original)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)

    def local_failure(self, *, kind='smoke', code='CODEX_POLICY_BLOCK', retryable=False, max_attempts=1):
        spec={'kind':'codex','prompt':'Inspect the saved navigation observations','gpus':0}
        tid=self.s.enqueue(kind,spec,scope='room/qwen',max_attempts=max_attempts)
        task=self.s.claim('local',self.cfg['limits'])
        self.assertEqual(task['id'],tid)
        issue={**POLICY,'code':code,'retryable':retryable,'phase':'codex_check'}
        if code!='CODEX_POLICY_BLOCK':issue.pop('requires_external_resolution')
        result={'outcome':'external_blocked' if code=='CODEX_POLICY_BLOCK' else 'infra_error',
                'failure':issue,'session_id':'local-session',
                'release':{'process_group_released':True},
                'execution_model':{'provider':'krill','model':'gpt-6-astra','session_id':'local-session'}}
        if kind=='smoke':
            directory=self.root/'attempts'/task['attempt_id'];directory.mkdir(parents=True,exist_ok=True)
            p=directory/'codex-check/execution.json';p.parent.mkdir();p.write_text(json.dumps(result))
            bundle=directory/'smoke-evidence.json';bundle.write_text(json.dumps({'body_outcome':'completed',
                'evidence':[{'model':{'description':'Actor compared original observations.'}}]}))
            result.update(release={'scheduler_released':True},smoke_review={'verdict':'uncertain'},
                          artifacts={'smoke_evidence':str(bundle)})
        self.s.finish(tid,task['attempt_id'],result)
        return tid

    def healthy_owner(self, busy=False):
        owner=self.s.meta('native_controller');owner.update(current_session_id='healthy-owner',
            status='running' if busy else 'waiting',active_turn_task_id='busy-turn' if busy else None,last_error=None)
        self.s.set_meta('native_controller',owner)
        return owner

    def test_local_reviewer_diagnosed_while_owner_busy_without_rotation(self):
        owner=self.healthy_owner(busy=True);tid=self.local_failure()
        self.assertTrue(recovery.tick(self.c))
        incident=self.s.meta(recovery.KEY)['active']
        self.assertEqual(incident['target'],'task');self.assertEqual(incident['failed_task_id'],tid)
        self.assertFalse(recovery.hold_owner(self.s))
        self.assertEqual(incident['failed_session_id'],'local-session')
        self.diagnostic();recovery.tick(self.c)
        self.assertEqual(self.s.meta('native_controller'),owner)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'verifying')
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='conversation']),1)

    def test_local_recovery_needs_real_review_and_preserves_original_attempt(self):
        self.healthy_owner();tid=self.local_failure();original=dict(self.s.db.execute(
            'SELECT * FROM attempts WHERE task_id=?',(tid,)).fetchone())
        recovery.tick(self.c);self.diagnostic();recovery.tick(self.c);turn=self.resumed_owner()
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'verifying')
        self.s.set_meta('smoke_recovery:'+tid,{'verdict':'fail','owner_turn':turn})
        self.s.event('smoke_review_recovered',tid,owner_turn=turn)
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'recovered')
        self.assertEqual(original,dict(self.s.db.execute('SELECT * FROM attempts WHERE task_id=?',(tid,)).fetchone()))

    def test_local_handoff_uses_native_existing_owner_session(self):
        self.healthy_owner();self.local_failure();recovery.tick(self.c)
        self.diagnostic();recovery.tick(self.c)
        self.assertTrue(self.c.native.tick())
        task=self.s.task(self.s.meta('native_controller')['active_turn_task_id'])
        spec=self.c.native.execution_spec(task)
        self.assertEqual(spec['resume_session_id'],'healthy-owner')
        self.assertNotIn('operator_retry_of',spec)
        self.assertEqual(self.s.meta('native_controller')['recovery_incident_id'],self.s.meta(recovery.KEY)['active']['id'])

    def test_failed_local_continuation_never_launches_recovery_of_recovery(self):
        self.healthy_owner();self.local_failure();recovery.tick(self.c)
        self.diagnostic();recovery.tick(self.c)
        self.resumed_owner(result={'outcome':'external_blocked','failure':POLICY,'session_id':'new-owner',
                                  'release':{'process_group_released':True}})
        recovery.tick(self.c)
        owner=self.s.meta('native_controller');owner.update(status='blocked',last_error=POLICY)
        self.s.set_meta('native_controller',owner)
        for _ in range(5):recovery.tick(self.c)
        self.assertTrue(recovery.hold_owner(self.s))
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)
        self.local_failure(kind='research',code='CODEX_ERROR')
        recovery.tick(self.c)
        self.assertTrue(recovery.hold_owner(self.s))
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)

    def test_unrelated_local_incident_proceeds_after_needs_attention(self):
        self.healthy_owner();first=self.local_failure();recovery.tick(self.c)
        self.diagnostic(decision='needs_attention');recovery.tick(self.c)
        self.assertFalse(recovery.hold_owner(self.s))
        for _ in range(3):recovery.tick(self.c)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)
        second=self.local_failure();recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['active']['failed_task_id'],second)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),2)

    def test_exhausted_research_error_diagnosed_but_pending_retry_not_stolen(self):
        self.healthy_owner();tid=self.local_failure(kind='research',code='CODEX_ERROR',retryable=True,max_attempts=2)
        self.assertEqual(self.s.task(tid)['state'],'ready');self.assertFalse(recovery.tick(self.c))
        self.s.db.execute("UPDATE tasks SET state='unavailable',attempts=max_attempts WHERE id=?",(tid,))
        # Fixture's completed attempt now represents the exhausted last attempt.
        self.s.db.execute('UPDATE attempts SET number=2 WHERE task_id=?',(tid,))
        self.assertTrue(recovery.tick(self.c));self.assertEqual(self.s.meta(recovery.KEY)['active']['failed_error']['code'],'CODEX_ERROR')

    def test_owner_nonpolicy_exhaustion_recovers_valid_handoff(self):
        self.failure(related=False);owner=self.s.meta('native_controller')
        owner.update(last_error={'code':'MISSING_HANDOFF','message':'No handoff'},recovery_count=3)
        self.s.set_meta('native_controller',owner)
        recovery.tick(self.c);self.diagnostic();recovery.tick(self.c);self.resumed_owner()
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'recovered')
        self.assertEqual(self.s.meta(recovery.KEY)['active']['verification']['kind'],'owner_handoff')

    def test_periodic_status_reconciliation_finds_missing_event_and_deduplicates(self):
        self.healthy_owner();self.assertFalse(recovery.tick(self.c))
        state=self.s.meta(recovery.KEY);self.assertEqual(state['next_check_at']-state['last_check_at'],1800)
        tid=self.local_failure(kind='research',code='CODEX_ERROR')
        self.s.db.execute("DELETE FROM events WHERE type='task_finished' AND task_id=?",(tid,))
        self.assertFalse(recovery.tick(self.c))
        state['next_check_at']=0;self.s.set_meta(recovery.KEY,state)
        self.assertTrue(recovery.tick(self.c));incident=self.s.meta(recovery.KEY)['active']
        self.assertEqual(incident['trigger'],'status_check')
        for _ in range(3):recovery.tick(self.c)
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller_recovery']),1)

    def test_scientific_verdict_and_closed_candidate_are_not_recovery_incidents(self):
        self.healthy_owner();tid=self.local_failure()
        result=self.s.task(tid)['result'];result['smoke_review']['verdict']='fail'
        self.s.db.execute('UPDATE tasks SET result=? WHERE id=?',(json.dumps(result),tid))
        self.assertFalse(recovery.tick(self.c))
        tid=self.local_failure()
        with patch.object(recovery,'_closed_version',return_value=True):self.assertFalse(recovery.tick(self.c))

    def test_periodic_scan_does_not_reopen_pre_enable_history(self):
        self.healthy_owner();self.local_failure()
        self.c.config['recovery_agent']['enabled_after_event_id']=self.s.db.execute('SELECT MAX(id) FROM events').fetchone()[0]
        self.assertFalse(recovery.tick(self.c))
        self.assertFalse([t for t in self.s.tasks() if t['kind']=='controller_recovery'])

    def test_same_local_task_completed_after_repair_verifies_recovery(self):
        self.healthy_owner();tid=self.local_failure(kind='research',code='CODEX_ERROR')
        recovery.tick(self.c);self.diagnostic();recovery.tick(self.c);self.resumed_owner()
        self.s.resume(tid);claimed=self.s.claim('repaired',self.cfg['limits'])
        self.s.finish(tid,claimed['attempt_id'],{'outcome':'completed','release':{'process_group_released':True}})
        recovery.tick(self.c);self.assertEqual(self.s.meta(recovery.KEY)['state'],'recovered')
        self.assertEqual(self.s.meta(recovery.KEY)['active']['verification']['kind'],'task_completed')

    def qwen_diagnostic(self):
        self.c.config['recovery_agent']['diagnostic']={'model':'qwen3.8-max','provider':'bailian-token-plan',
            'profile':'bailian-recovery','reasoning_effort':'high'}

    def test_independent_qwen_diagnostic_preserves_gpt_owner_route(self):
        self.qwen_diagnostic()
        idle=recovery.projection(self.s,self.c.config)
        self.assertEqual(idle['diagnostic'],{'model':'qwen3.8-max','provider':'bailian-token-plan',
            'profile':'bailian-recovery','reasoning_effort':'high','requested_effort':'high'})
        self.assertEqual(idle['state'],'idle')
        self.failure();recovery.tick(self.c)
        incident=self.s.meta(recovery.KEY)['active'];task=self.s.task(incident['diagnostic_task_id'])
        self.assertEqual(task['spec']['model'],'qwen3.8-max')
        self.assertEqual(task['spec']['provider'],'bailian-token-plan')
        self.assertEqual(task['spec']['profile'],'bailian-recovery')
        self.assertEqual(task['spec']['reasoning_effort'],'high')
        binding={'provider':'bailian-token-plan','model':'qwen3.8-max','session_id':'qwen-diagnostic-sid',
                 'reasoning_effort':'high','requested_reasoning_effort':'high','effective_reasoning_effort':'xhigh'}
        diagnostic=self.diagnostic(binding=binding)
        original_result=self.s.task(diagnostic['id'])['result']
        self.s.db.execute('UPDATE tasks SET result=? WHERE id=?',(json.dumps({**original_result,
            'session_id':'qwen-diagnostic-sid','usage':[{'provider':'bailian-token-plan','model':'qwen3.8-max',
                                                    'input_tokens':8,'output_tokens':2}]}),diagnostic['id']))
        recovery.tick(self.c);meta=self.s.meta(recovery.KEY)
        self.assertEqual(meta['state'],'verifying')
        message=self.s.task(meta['active']['message_task_id'])
        self.assertEqual(message['spec']['model'],'gpt-6-astra');self.assertEqual(message['spec']['provider'],'krill')
        self.assertEqual(meta['active']['diagnostic_session_id'],'qwen-diagnostic-sid')
        public=recovery.projection(self.s,self.c.config)['active']
        self.assertEqual(public['owner_binding']['model'],'gpt-6-astra')
        self.assertEqual(public['diagnostic_binding'],binding)
        self.assertEqual(public['diagnostic_route']['requested_effort'],'high')
        self.assertEqual(self.s.task(diagnostic['id'])['result']['usage'][0]['provider'],'bailian-token-plan')

    def test_diagnostic_route_change_discards_plan_without_changing_owner(self):
        self.qwen_diagnostic();self.failure();recovery.tick(self.c)
        self.diagnostic(binding={'provider':'bailian-token-plan','model':'qwen3.8-max','session_id':'qwen-sid'})
        self.c.config['recovery_agent']['diagnostic']['profile']='another-profile'
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')

    def test_owner_binding_is_not_accepted_as_independent_diagnostic_binding(self):
        self.qwen_diagnostic();self.failure();recovery.tick(self.c);self.diagnostic();recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'needs_attention')
        self.assertEqual(self.s.meta('native_controller')['current_session_id'],'old-owner')


    def test_sol_max_owner_survives_independent_qwen_recovery(self):
        self.qwen_diagnostic()
        self.c.config['agent_native'].update(model='gpt-6-sol',reasoning_effort='max')
        task_id,attempt_id,_=self.failure()
        task=self.s.task(task_id)
        result={**task['result'],'execution_model':{'provider':'krill','model':'gpt-6-sol',
            'reasoning_effort':'max','session_id':'old-owner'}}
        self.s.db.execute('UPDATE tasks SET result=? WHERE id=?',(json.dumps(result),task_id))
        self.s.db.execute('UPDATE attempts SET result=? WHERE id=?',(json.dumps(result),attempt_id))
        owner=self.s.meta('native_controller');owner['execution']=result['execution_model'];self.s.set_meta('native_controller',owner)
        recovery.tick(self.c)
        incident=self.s.meta(recovery.KEY)['active']
        self.assertEqual(incident['owner_route']['model'],'gpt-6-sol')
        self.assertEqual(incident['owner_route']['reasoning_effort'],'max')
        self.assertEqual(incident['model'],'gpt-6-sol')
        diagnostic=self.s.task(incident['diagnostic_task_id'])['spec']
        self.assertEqual(diagnostic['model'],'qwen3.8-max');self.assertEqual(diagnostic['reasoning_effort'],'high')
        self.diagnostic(binding={'provider':'bailian-token-plan','model':'qwen3.8-max','session_id':'qwen-sid'})
        recovery.tick(self.c)
        message=self.s.task(self.s.meta(recovery.KEY)['active']['message_task_id'])['spec']
        self.assertEqual(message['model'],'gpt-6-sol');self.assertEqual(message['reasoning_effort'],'max')
        self.assertEqual(message['provider'],'krill')
        public=recovery.projection(self.s,self.c.config)
        self.assertEqual(public['active']['owner_binding']['model'],'gpt-6-sol')
        self.assertEqual(public['diagnostic']['model'],'qwen3.8-max')

    def test_owner_model_change_supersedes_prior_recovery_plan(self):
        self.failure();recovery.tick(self.c);self.diagnostic()
        self.c.config['agent_native'].update(model='gpt-6-sol',reasoning_effort='max')
        recovery.tick(self.c)
        self.assertEqual(self.s.meta(recovery.KEY)['state'],'superseded')
        self.assertFalse([t for t in self.s.tasks() if t['spec'].get('origin')=='controller_recovery'])


if __name__=='__main__':unittest.main()
