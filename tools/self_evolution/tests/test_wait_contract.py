"""Native wait liveness: fake owner and CPU facts only, no models or remote work."""
import argparse
import json
from pathlib import Path
import tempfile
import time
import unittest

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.native_controller import KEY
from tools.self_evolution.native_tools import run
from tools.self_evolution.wait_contract import validate_wait


class WaitContractTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root=Path(self.tmp.name)
        self.config={'id':'wait-test','deadline':time.time()+3600,'limits':{'max_workers':2,'max_gpus':0},
                     'agent_native':{'enabled':True,'goal':'Keep developing'}}
        initialize(self.root,self.config)
        self.c=Controller(self.root);self.addCleanup(self.c.close)
        self.s=self.c.store

    def owner(self):
        self.c.native.tick()
        task=self.s.claim('test',self.config['limits'])
        return task

    def wait(self, turn, **kw):
        args=dict(native_command='wait',turn=turn['id'],reason='Evidence-based wait',task=[],seconds=None,
                  wait_for=None,scope=None,needed_action=None)
        args.update(kw)
        return run(self.s,argparse.Namespace(**args))

    def worker(self, kind='development'):
        return self.s.enqueue(kind,{'kind':'command','argv':['true'],'require_result':False})

    def finish_owner(self,task,result=None):
        self.s.finish(task['id'],task['attempt_id'],result or {'outcome':'completed','session_id':'same-sid'})
        self.c.native.completed(self.s.task(task['id']))

    def legacy_wait(self, **changes):
        cursor=self.s.db.execute('SELECT MAX(id) FROM events').fetchone()[0]
        state=self.s.meta(KEY)
        state.update(status='waiting',handled_event_id=cursor,read_event_id=cursor,active_turn_task_id=None,
                     last_error=None,next_wake_at=None,wait={'mode':'wait','task_ids':[],'reason':'Nothing to do'})
        state.update(changes);self.s.set_meta(KEY,state)

    def test_empty_wait_rejected_and_unfinished_worker_inferred(self):
        turn=self.owner()
        with self.assertRaisesRegex(ValueError,'Autonomous wait needs'):self.wait(turn)
        self.assertIsNone(self.s.meta('native_handoff:'+turn['id']))
        worker=self.worker()
        handoff=self.wait(turn)
        self.assertEqual(handoff['task_ids'],[worker])
        self.finish_owner(turn)
        self.assertEqual(self.s.meta(KEY)['wait']['task_ids'],[worker])

    def test_terminal_external_and_control_tasks_cannot_be_wait_dependencies(self):
        turn=self.owner();ids=[turn['id']]
        integrity=self.worker('integrity')
        self.assertEqual(self.wait(turn,task=[integrity])['task_ids'],[integrity])
        self.s.db.execute("UPDATE tasks SET state='done' WHERE id=?",(integrity,));ids.append(integrity)
        terminal=self.worker();self.s.db.execute("UPDATE tasks SET state='done' WHERE id=?",(terminal,));ids.append(terminal)
        blocked=self.worker();self.s.db.execute("UPDATE tasks SET state='waiting_external' WHERE id=?",(blocked,));ids.append(blocked)
        for tid in ids+['missing']:
            with self.subTest(tid=tid),self.assertRaises(ValueError):self.wait(turn,task=[tid])
        with self.assertRaises(ValueError):self.wait(turn)

    def test_timer_and_structured_external_wait_are_valid(self):
        turn=self.owner()
        for seconds in [float('inf'),float('nan'),-1,0]:
            with self.assertRaises(ValueError):self.wait(turn,seconds=seconds)
        handoff=self.wait(turn,seconds=60);self.assertGreater(handoff['wake_at'],time.time())
        with self.assertRaises(ValueError):self.wait(turn,wait_for='external',scope='some-scope')
        handoff=self.wait(turn,wait_for='external',scope='some-scope',needed_action='Restore provider access')
        self.finish_owner(turn)
        self.assertEqual(handoff['external_dependency']['scope'],'some-scope')
        self.s.event('dashboard_incident',reason='Unrelated UI change')
        self.s.event('config_reloaded',reason='Unrelated setting')
        for _ in range(5):self.assertFalse(self.c.native.tick())
        self.s.event('native_wake',reason='External prerequisite updated')
        self.assertTrue(self.c.native.tick())


    def test_scoped_external_wait_does_not_hide_independent_worker_results(self):
        turn=self.owner()
        other=self.s.enqueue('development',{'kind':'command','argv':['true']},scope='independent-scope')
        self.wait(turn,wait_for='external',scope='blocked-scope',needed_action='Repair unavailable endpoint')
        self.finish_owner(turn)
        worker=self.s.claim('worker',self.config['limits']);self.assertEqual(worker['id'],other)
        self.s.finish(other,worker['attempt_id'],{'outcome':'completed'})
        self.assertTrue(self.c.native.tick())

    def test_substantive_work_or_user_message_resets_orphan_episode(self):
        self.legacy_wait();self.c.native.tick();task=self.s.claim('test',self.config['limits']);self.finish_owner(task)
        self.worker('analysis')
        self.assertFalse(self.c.native.tick())
        self.worker('development')
        self.assertTrue(self.c.native.tick())
        self.assertNotIn('wait_recovery',self.s.meta(KEY))

    def test_empty_recovery_continue_cannot_create_model_loop(self):
        self.legacy_wait();self.c.native.tick();task=self.s.claim('test',self.config['limits'])
        run(self.s,argparse.Namespace(native_command='continue',turn=task['id'],reason='Continue thinking',task=[]))
        self.finish_owner(task)
        self.assertEqual(self.s.meta(KEY)['liveness']['status'],'needs_attention')
        for _ in range(5):self.assertFalse(self.c.native.tick())

    def test_explicit_message_resets_attention_without_changing_scope_restrictions(self):
        from tools.self_evolution.conversation import send
        self.legacy_wait();self.c.native.tick();task=self.s.claim('test',self.config['limits']);self.finish_owner(task)
        send(self.s,'Continue independent authorized work','fresh-user-input')
        self.assertTrue(self.c.native.tick())
        self.assertNotIn('wait_recovery',self.s.meta(KEY))

    def test_unrelated_incidents_do_not_reset_missing_handoff_retry_count(self):
        task=self.owner();self.finish_owner(task)
        for count in (2,3):
            self.s.event('dashboard_incident',reason='unrelated UI incident')
            self.c.native.tick();task=self.s.claim('test',self.config['limits']);self.finish_owner(task)
            self.assertEqual(self.s.meta(KEY)['recovery_count'],count)
        self.assertEqual(self.s.meta(KEY)['status'],'blocked')
        for _ in range(5):
            self.s.event('dashboard_incident',reason='Still unrelated')
            self.s.event('native_wake',reason='A repeated generic notification')
            self.assertFalse(self.c.native.tick())
        self.assertEqual(len([t for t in self.s.tasks() if t['kind']=='controller']),3)


    def test_stopped_paused_completed_expired_and_provider_block_never_migrate(self):
        for status in ['stopped','paused','finished']:
            self.s.set_meta('status',status);self.legacy_wait();self.assertFalse(self.c.native.tick())
        self.s.set_meta('status','ready')
        for status in ['complete','paused','interrupted']:
            self.legacy_wait(status=status);self.assertFalse(self.c.native.tick())
        self.legacy_wait(last_error={'requires_external_resolution':True});self.assertFalse(self.c.native.tick())
        self.legacy_wait();self.c.deadline=time.time()-1;self.assertFalse(self.c.native.tick())
        self.assertFalse([t for t in self.s.tasks() if t['kind']=='controller'])

    def test_worker_finished_between_handoff_and_completion_continues(self):
        turn=self.owner();worker=self.worker();self.wait(turn,task=[worker])
        self.s.db.execute("UPDATE tasks SET state='done' WHERE id=?",(worker,))
        self.finish_owner(turn)
        state=self.s.meta(KEY)
        self.assertEqual(state['wait']['mode'],'continue');self.assertIsNotNone(state['next_wake_at'])

    def test_completion_without_handoff_infers_live_worker_instead_of_empty_wait(self):
        turn=self.owner();worker=self.worker();self.finish_owner(turn)
        self.assertEqual(self.s.meta(KEY)['wait']['task_ids'],[worker])

    def test_stopped_manual_reply_may_wait_for_next_operator_message(self):
        turn=self.owner();self.s.set_meta('status','stopped')
        self.wait(turn)
        self.finish_owner(turn)
        self.assertNotIn('liveness',self.s.meta(KEY))


if __name__=='__main__':unittest.main()
