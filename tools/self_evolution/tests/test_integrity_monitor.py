import json
from pathlib import Path
import tempfile
import time
import unittest
import sqlite3
from unittest.mock import patch

from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.integrity_monitor import _activity, tick


class IntegrityMonitorTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'run'
        initialize(self.root, {'id': 'monitor-test', 'limits': {'max_workers': 2, 'max_gpus': 0},
                               'search': {'enabled': False}, 'agent_native': {'profile': 'krill'}})
        self.controller = Controller(self.root); self.addCleanup(lambda: self.controller.close())
        self.cfg = {'enabled': True, 'profile': 'krill', 'interval_seconds': 1800,
                    'argv': ['node', '/fixture/integrity-check.mjs', '--run-root', str(self.root),
                             '--algorithm', 'quick', '--profile', 'krill']}
        self.controller.config['integrity_monitor'] = self.cfg
        self.store = self.controller.store

    def snapshot(self):
        return json.loads((self.root / 'reports/integrity-monitor.json').read_text())

    def run_tick(self, now, activity=None):
        with patch('tools.self_evolution.integrity_monitor.time.time', return_value=now), patch(
                'tools.self_evolution.integrity_monitor._activity', return_value=(activity or {}, None)):
            return tick(self.controller)

    def finish(self, task_id, outcome='completed'):
        task = self.store.claim(self.controller.owner, self.controller.config['limits'], conversation_only=self.controller.conversation_only)
        self.assertEqual(task['id'], task_id)
        self.store.finish(task_id, task['attempt_id'], {'outcome': outcome, **(
            {'failure': {'code': 'PROBE_FAILED', 'message': 'fixture', 'retryable': True}} if outcome != 'completed' else {})})

    def test_default_off_and_initial_immediate_on_existing_queue(self):
        self.controller.config.pop('integrity_monitor')
        self.run_tick(1000)
        self.assertEqual(self.snapshot()['status'], 'DISABLED'); self.assertEqual(self.store.tasks(), [])
        self.controller.config['integrity_monitor'] = self.cfg
        self.assertTrue(self.run_tick(1001))
        task = self.store.tasks()[0]
        self.assertEqual(task['kind'], 'integrity'); self.assertEqual(task['max_attempts'], 1)
        self.assertEqual(task['spec']['resource_key'], 'integrity-check')
        self.assertNotIn('token_budget', task['spec'])
        self.assertEqual(self.snapshot()['last_task_id'], task['id'])
        self.assertFalse(self.run_tick(1002)); self.assertEqual(len(self.store.tasks()), 1)

    def test_interval_and_response_activity_both_required(self):
        self.run_tick(1000, {'session': 'response-1'}); self.finish(self.store.tasks()[0]['id'])
        self.run_tick(2800, {'session': 'response-1'})
        self.assertEqual(self.snapshot()['status'], 'WAITING_ACTIVITY')
        self.run_tick(2801, {'session': 'response-2'})
        self.assertEqual(len(self.store.tasks()), 2)
        self.finish(self.store.tasks()[-1]['id'])
        self.run_tick(2802, {'session': 'response-3'})
        self.assertEqual(len(self.store.tasks()), 2)

    def test_failure_does_not_retry_or_spin(self):
        self.run_tick(1000, {'session': 'response-1'}); self.finish(self.store.tasks()[0]['id'], 'infra_error')
        self.assertEqual(self.store.tasks()[0]['state'], 'unavailable')
        for now in (1001, 1200, 2799):self.run_tick(now, {'session': 'response-2'})
        self.assertEqual(len(self.store.tasks()), 1)
        self.run_tick(2800, {'session': 'response-2'})
        self.assertEqual(len(self.store.tasks()), 2)

    def test_restart_and_enqueue_meta_crash_keep_checkpoint(self):
        self.run_tick(1000, {'session': 'response-1'}); self.finish(self.store.tasks()[0]['id'])
        self.store.db.execute("DELETE FROM meta WHERE key='integrity_monitor'")
        self.run_tick(3000, {'session': 'response-1'})
        self.assertEqual(len(self.store.tasks()), 1)
        self.assertEqual(self.snapshot()['status'], 'WAITING_ACTIVITY')
        self.controller.close(); self.controller = Controller(self.root)
        self.controller.config['integrity_monitor'] = self.cfg
        self.store = self.controller.store
        self.run_tick(3001, {'session': 'response-1'})
        self.assertEqual(len(self.store.tasks()), 1)

    def test_manual_quick_adopted_and_transactionally_coalesced(self):
        with patch('tools.self_evolution.store.time.time', return_value=900):
            manual = self.store.enqueue('integrity', {'argv': self.cfg['argv'], 'resource_key': 'integrity-check'})
        self.run_tick(1000, {'session': 'response-1'})
        self.assertEqual(len(self.store.tasks()), 1); self.assertEqual(self.snapshot()['last_task_id'], manual)
        duplicate = self.store.enqueue('integrity', {'argv': ['true'], 'resource_key': 'integrity-check'}, dedupe_key='manual-race')
        self.assertEqual(duplicate, manual)
        self.finish(manual)
        self.run_tick(1001, {'session': 'response-1'})
        self.assertEqual(self.snapshot()['status'], 'SCHEDULED')

    def test_canary_does_not_replace_quick_cadence(self):
        argv = [a if a != 'quick' else 'canary' for a in self.cfg['argv']]
        manual = self.store.enqueue('integrity', {'argv': argv, 'resource_key': 'integrity-check'})
        self.finish(manual)
        self.run_tick(1000)
        self.assertEqual(len(self.store.tasks()), 2)

    def test_deployment_drain_and_stopped_benchmark(self):
        self.store.enqueue('deployment', {'argv': ['true'], 'native_deployment': True})
        self.run_tick(1000)
        self.assertEqual(self.snapshot()['status'], 'PAUSED_DEPLOYMENT')
        self.assertEqual(len(self.store.tasks()), 1)
        self.store.stop('operator')
        self.run_tick(time.time() + 1)
        self.assertEqual(self.snapshot()['status'], 'STOPPED')
        self.controller.conversation_only = True
        self.run_tick(time.time() + 2)
        self.assertEqual(self.snapshot()['status'], 'STOPPED')
        self.assertEqual(self.store.meta('status'), 'stopped')

    def test_current_root_binding_fixed_cadence_and_runtime_script(self):
        self.cfg['argv'][self.cfg['argv'].index('--run-root')+1]='/old/run'
        self.run_tick(1000)
        self.assertEqual(self.snapshot()['status'],'ERROR');self.assertEqual(self.store.tasks(),[])
        self.controller.config['integrity_monitor']={'enabled':True,'interval_seconds':1800,'require_activity':False,'node':'node'}
        self.run_tick(1001);first=self.store.tasks()[0]
        argv=first['spec']['argv']
        self.assertEqual(argv[argv.index('--run-root')+1],str(self.root))
        self.assertEqual(argv[argv.index('--reason')+1],'periodic')
        self.assertTrue(Path(argv[1]).is_file())
        self.finish(first['id']);self.run_tick(2800);self.assertEqual(len(self.store.tasks()),1)
        self.run_tick(2801);self.assertEqual(len(self.store.tasks()),2)
        self.run_tick(5000);self.assertEqual(len(self.store.tasks()),2)

    def test_invalid_profile_and_argv_fail_closed(self):
        self.cfg['profile'] = 'other'
        self.run_tick(1000)
        self.assertEqual(self.snapshot()['error'], {'code': 'INTEGRITY_MONITOR_CONFIG_INVALID'})
        self.assertEqual(self.store.tasks(), [])

    def test_previously_finished_conversation_service_honors_new_stop_and_reenable(self):
        with patch('tools.self_evolution.store.time.time', return_value=900):self.store.stop('old benchmark', 'finished')
        self.controller.conversation_only = True
        self.run_tick(1000)
        self.assertEqual(self.snapshot()['status'], 'QUEUED')
        self.finish(self.store.tasks()[0]['id'])
        with patch('tools.self_evolution.store.time.time', return_value=1001):self.store.stop('operator')
        self.run_tick(1002)
        self.assertEqual(self.snapshot()['status'], 'STOPPED')
        self.cfg['enabled'] = False; self.run_tick(1003)
        self.cfg['enabled'] = True; self.run_tick(1004)
        self.assertEqual(self.snapshot()['status'], 'SCHEDULED')
        self.assertEqual(self.store.meta('status'), 'finished')

    def test_expired_experiment_and_database_error_do_not_enqueue_or_crash(self):
        self.controller.deadline = 999
        self.run_tick(1000)
        self.assertEqual(self.snapshot()['status'], 'STOPPED'); self.assertEqual(self.store.tasks(), [])
        self.controller.deadline = None
        with patch.object(self.store, 'enqueue', side_effect=sqlite3.OperationalError('private diagnostic')):
            self.run_tick(1001)
        self.assertEqual(self.snapshot()['error'], {'code': 'INTEGRITY_MONITOR_ENQUEUE_FAILED'})

    def test_native_response_counter_repeat_and_context_checkpoint(self):
        sid = '12345678-1234-1234-1234-123456789abc'
        self.cfg['codex_home'] = self.temp.name
        self.store.set_meta('native_controller', {'current_session_id': sid,
            'execution': {'profile': 'krill', 'provider': 'krill', 'model': 'gpt-6-astra'},
            'session_history': [{'session_id': sid, 'started_at': '2026-09-26T01:00:00Z'}]})
        directory = Path(self.temp.name) / 'sessions/2026/09/26'; directory.mkdir(parents=True)
        path = directory / ('rollout-' + sid + '.jsonl')
        def event(at, input_tokens, output_tokens):
            return json.dumps({'type': 'event_msg', 'timestamp': at, 'payload': {'type': 'token_count', 'info': {
                'total_token_usage': {'input_tokens': 10, 'output_tokens': 2},
                'last_token_usage': {'input_tokens': input_tokens, 'output_tokens': output_tokens, 'total_tokens': 12}}}})
        first = event('2026-09-26T01:01:00Z', 10, 2)
        path.write_text(first + '\n'); initial = _activity(self.controller, 'krill')[0]
        path.write_text(first + '\n' + event('2026-09-26T01:02:00Z', 10, 2) + '\n' +
                        event('2026-09-26T01:03:00Z', 0, 0) + '\n')
        self.assertEqual(initial, _activity(self.controller, 'krill')[0])
        self.assertEqual(_activity(self.controller, 'other'), ({}, None))


if __name__ == '__main__':unittest.main()
