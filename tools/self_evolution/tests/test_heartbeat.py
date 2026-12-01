"""Timer/owner integration using durable facts only; no model or cloud calls."""
import json
from pathlib import Path
import tempfile
import time
import unittest

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.heartbeat import fire, eligible, projection, PROMPT
from tools.self_evolution.ai_routes import effective_config, save_private, SCHEMA


class HeartbeatTests(unittest.TestCase):
    def test_local_incident_does_not_suppress_healthy_owner_heartbeat(self):
        for status in ['diagnosing','verifying','needs_attention']:
            self.store.set_meta('controller_recovery',{'active':{'target':'task','state':status}})
            self.assertIsNone(eligible(self.store,self.config))
        self.store.set_meta('controller_recovery',{'active':{'target':'task','state':'needs_attention','owner_failed':True}})
        self.assertEqual(eligible(self.store,self.config),'recovery_owns_incident')

    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)/'run'
        self.config={'id':'heartbeat-fixture','deadline':time.time()+20000,
            'limits':{'max_workers':3,'max_gpus':0},'controller_heartbeat':{'enabled':True,'interval_seconds':1800},
            'agent_native':{'enabled':True,'goal':'Continue the authorized experiment','model':'gpt-6-sol','reasoning_effort':'high'}}
        initialize(self.root,self.config);self.controller=Controller(self.root);self.addCleanup(self.controller.close)
        self.store=self.controller.store
        cursor=self.store.db.execute('SELECT MAX(id) FROM events').fetchone()[0]
        state=self.store.meta('native_controller');state.update(status='waiting',current_session_id='original-owner',
            handled_event_id=cursor,read_event_id=cursor,active_turn_task_id=None,last_error=None,next_wake_at=None,
            wait={'mode':'wait','task_ids':[],'recorded_at':time.time()-10,
                  'external_dependency':{'kind':'external','scope':'both benchmarks','needed_action':'Check whether service availability changed'}})
        self.store.set_meta('native_controller',state)

    def test_external_wait_wakes_same_owner_and_receives_prompt_without_user_message(self):
        result=fire(self.store,self.config);self.assertEqual(result['status'],'queued')
        self.assertEqual(self.store.tasks(),[])
        self.assertTrue(self.controller.native.tick())
        task=self.store.task(self.store.meta('native_controller')['active_turn_task_id'])
        self.assertEqual(task['kind'],'controller');self.assertEqual(task['spec']['heartbeat_event_ids'],[result['event_id']])
        self.assertEqual(task['spec']['message_ids'],[])
        spec=self.controller.native.execution_spec(task)
        self.assertEqual(spec['resume_session_id'],'original-owner');self.assertEqual(spec['model'],'gpt-6-sol')
        self.assertEqual(spec['reasoning_effort'],'high');self.assertIn(PROMPT.read_text(),spec['prompt'])
        self.assertIn('benchmark_progress',spec['prompt']);self.assertNotIn('operator_retry_of',spec)

    def test_repeated_and_missed_intervals_coalesce_without_paid_backlog(self):
        now=time.time();first=fire(self.store,self.config,now=now)
        self.assertEqual(fire(self.store,self.config,now=now)['reason'],'same_interval')
        self.assertEqual(fire(self.store,self.config,now=now+3601)['status'],'coalesced')
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='native_heartbeat'").fetchone()[0],1)
        state=self.store.meta('native_controller');state['handled_event_id']=first['event_id'];self.store.set_meta('native_controller',state)
        self.assertEqual(fire(self.store,self.config,now=now+3601)['status'],'queued')

    def test_busy_owner_or_explicit_work_is_not_interrupted(self):
        turn=self.store.enqueue('controller',{'kind':'command'})
        state=self.store.meta('native_controller');state['active_turn_task_id']=turn;self.store.set_meta('native_controller',state)
        self.assertEqual(fire(self.store,self.config)['reason'],'owner_busy')
        self.assertIsNone(self.store.meta('conversation_cancel'))
        self.store.db.execute("UPDATE tasks SET state='done' WHERE id=?",(turn,))
        self.store.enqueue('deployment',{'kind':'command','native_deployment':True})
        self.assertEqual(fire(self.store,self.config)['reason'],'explicit_work_pending')
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='native_heartbeat'").fetchone()[0],0)

    def test_stop_pause_deadline_and_disable_are_checked_twice(self):
        fire(self.store,self.config)
        for status in ['paused','stopped','finished','completed','cancelled']:
            self.store.set_meta('status',status)
            self.assertEqual(fire(self.store,self.config)['reason'],'run_inactive')
            self.assertFalse(self.controller.native.tick())
        self.store.set_meta('status','ready');self.config['controller_heartbeat']['enabled']=False
        self.controller.config['controller_heartbeat']['enabled']=False
        self.assertEqual(fire(self.store,self.config)['reason'],'disabled')
        self.assertFalse(self.controller.native.tick())
        self.config['controller_heartbeat']['enabled']=True;self.config['deadline']=time.time()-1
        self.assertEqual(fire(self.store,self.config)['reason'],'deadline_reached')

    def test_restrictions_and_recovery_never_become_automatic_owner_retries(self):
        state=self.store.meta('native_controller')
        for patch in [{'last_error':{'code':'CODEX_POLICY_BLOCK','requires_external_resolution':True}},
                      {'blocked_owner':{'task_id':'old'}},{'status':'blocked','recovery_count':3},
                      {'status':'interrupted'}]:
            self.store.set_meta('native_controller',{**state,**patch})
            self.assertEqual(fire(self.store,self.config)['status'],'skipped')
        self.store.set_meta('native_controller',state)
        self.store.set_meta('controller_recovery',{'active':{'state':'diagnosing'}})
        self.assertEqual(fire(self.store,self.config)['reason'],'recovery_owns_incident')
        self.assertEqual(self.store.tasks(),[])

    def test_quiet_turn_receipt_then_next_interval_rechecks_without_conversation_spam(self):
        first=fire(self.store,self.config);self.controller.native.tick()
        task=self.store.claim('test',self.config['limits']);self.controller.native.execution_spec(task)
        self.store.set_meta('native_handoff:'+task['id'],{'mode':'wait','task_ids':[],
            'external_dependency':{'kind':'external','scope':'all','needed_action':'Observe service availability at next heartbeat'}})
        self.store.finish(task['id'],task['attempt_id'],{'outcome':'completed','response':'HEARTBEAT_OK','session_id':'original-owner','release':{'process_group_released':True}})
        self.controller.native.completed(self.store.task(task['id']))
        receipt=projection(self.store,self.config)['last_turn']
        self.assertTrue(receipt['quiet']);self.assertTrue(receipt['acknowledged'])
        self.assertEqual(receipt['session_id'],'original-owner');self.assertFalse(self.controller.native.tick())
        self.assertEqual(fire(self.store,self.config,now=time.time()+1801)['status'],'queued')
        self.assertEqual([t for t in self.store.tasks() if t['kind']=='conversation'],[])

    def test_unified_toml_is_the_settings_source_without_secret_projection(self):
        path=Path(self.tmp.name)/'ai-routes.toml'
        config={'schema':SCHEMA,'providers':{'fixture':{'base_url':'https://example.test','keys':[{'id':'key','api_key':'fixture-private'}]}},
            'routes':{k:{'provider':'fixture','model':'model','profile':'profile','reasoning_effort':'high'} for k in ['controller','recovery']},
            'controller_heartbeat':{'enabled':True,'interval_seconds':1800}}
        save_private(path,config)
        result=effective_config({'ai_routes_file':str(path),'controller_heartbeat':{'enabled':False}})
        self.assertEqual(result['controller_heartbeat'],config['controller_heartbeat'])
        self.assertNotIn('fixture-private',json.dumps(result))


if __name__=='__main__':unittest.main()
