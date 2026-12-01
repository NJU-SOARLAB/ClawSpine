"""Phase projection follows persisted state and Codex smoke verdicts, not clocks."""
from pathlib import Path
import json
import tempfile
import unittest

from tools.self_evolution.controller import initialize
from tools.self_evolution.project import publish
from tools.self_evolution.smoke import CHECKS
from tools.self_evolution.store import Store


class PhaseProjectionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'run'
        self.config = {'id': 'phase-fixture', 'limits': {'max_workers': 1, 'max_gpus': 0},
                       'experiment_phase': {'id': 'burn_in', 'state': 'running',
                                            'scheduled_end': '2000-01-01T00:00:00Z',
                                            'role': 'rehearsal_excluded_from_clean',
                                            'integrity_reference': {'root': '/previous', 'run_id': 'previous'}},
                       'search': {'enabled': False, 'scopes': {'room/qwen': {'model': 'qwen', 'episodes': []}}}}
        initialize(self.root, self.config)
        self.store = Store(self.root);self.addCleanup(self.store.close)

    def smoke(self, verdict=None, model='qwen'):
        task_id = self.store.enqueue('smoke', {'argv': ['fixture-no-execution'], 'model': model,
                                               'timeout_seconds': 1, 'integration_smoke': {'enabled': True}},
                                     scope='room/qwen', max_attempts=1)
        task = self.store.claim('fixture-owner', self.config['limits'], None)
        result = {'outcome': 'completed', 'success': True}
        if verdict is not None:
            result['smoke_review'] = {'verdict': verdict, 'summary': 'Synthetic recorded verdict only',
                                      'checks': {key: 'pass' for key in CHECKS},
                                      'reviewer': {'provider': 'krill', 'session_id': 'fixture-review'}}
        self.store.finish(task_id, task['attempt_id'], result)
        return task_id

    def test_actual_state_overrides_config_and_elapsed_window_does_not_approve(self):
        data = publish(self.store, self.config)
        self.assertEqual(data['experiment_phase']['state'], 'ready')
        self.assertEqual(data['phase_readiness']['state'], 'pending')
        self.assertFalse(data['phase_readiness']['clock_implies_approval'])
        self.store.stop('deadline', final='finished')
        closed = publish(self.store, self.config)
        self.assertEqual(closed['experiment_phase']['state'], 'finished')
        self.assertEqual(closed['phase_readiness']['state'], 'pending')
        self.assertEqual(self.config['experiment_phase']['state'], 'running')
        self.assertEqual(closed['experiment_phase']['integrity_reference']['run_id'], 'previous')
        self.assertNotEqual(data['snapshot_id'], closed['snapshot_id'])

    def test_only_latest_exact_scope_model_codex_pass_establishes_readiness(self):
        self.smoke()
        self.assertEqual(publish(self.store, self.config)['phase_readiness']['state'], 'blocked')
        passed = self.smoke('pass')
        ready = publish(self.store, self.config)['phase_readiness']
        self.assertEqual(ready['state'], 'ready')
        self.assertEqual(ready['checks'][0]['task_id'], passed)
        failed = self.smoke('fail')
        self.smoke('pass', model='different-model')
        blocked = publish(self.store, self.config)['phase_readiness']
        self.assertEqual(blocked['state'], 'blocked')
        self.assertEqual(blocked['checks'][0]['task_id'], failed)
        self.assertEqual(blocked['checks'][0]['verdict'], 'fail')
        self.assertFalse(blocked['controls_phase_transition'])
        self.assertEqual(self.store.evaluations(), [])

    def test_running_retry_does_not_display_previous_failure_as_current_blocker(self):
        tid = self.store.enqueue('smoke', {'argv': ['fixture'], 'model': 'qwen', 'timeout_seconds': 1,
                                          'integration_smoke': {'enabled': True}}, scope='room/qwen', max_attempts=1)
        first = self.store.claim('fixture', self.config['limits'], None)
        failure = {'code': 'PUBLISH_FAILED', 'message': 'old transport failure'}
        self.store.finish(tid, first['attempt_id'], {'outcome': 'infra_error', 'failure': failure,
                                                   'first_error': failure,
                                                   'smoke_review': {'verdict': 'uncertain', 'summary': 'old failed review'}})
        self.store.resume(tid)
        ready = publish(self.store, self.config)
        task = next(t for t in ready['tasks'] if t['id'] == tid)
        self.assertIsNone(task['failure'])
        self.assertIsNone(task['blocked_reason'])
        self.assertEqual(task['previous_failure'], failure)
        second = self.store.claim('fixture', self.config['limits'], None)
        running = publish(self.store, self.config)
        self.assertEqual(running['experiment_phase']['state'], 'running')
        self.assertEqual(running['experiment_phase']['controller_status'], 'ready')
        task = next(t for t in running['tasks'] if t['id'] == tid)
        self.assertIsNone(task['failure'])
        self.assertIsNone(task['blocked_reason'])
        check = next(c for c in running['smoke_checks'] if c['task_id'] == tid)
        self.assertEqual(check['state'], 'running')
        self.assertIsNone(check['verdict'])
        self.assertIsNone(check['summary'])
        historical = json.loads(self.store.db.execute('SELECT result FROM attempts WHERE id=?', (first['attempt_id'],)).fetchone()[0])
        self.assertEqual(historical['first_error'], failure)
        self.assertTrue(any(e['detail'].get('failure') == failure for e in running['events']))
        self.assertEqual(self.store.task(tid)['failure'], failure)

    def test_resumed_dependency_wait_shows_current_dependency_not_old_error(self):
        dep = self.store.enqueue('analysis', {'argv': ['fixture'], 'timeout_seconds': 1})
        tid = self.store.enqueue('analysis', {'argv': ['fixture'], 'timeout_seconds': 1}, dependencies=[dep])
        task = self.store.claim('fixture', self.config['limits'], None)
        self.store.finish(dep, task['attempt_id'], {'outcome': 'infra_error', 'failure': {'code': 'FAILED', 'message': 'old'}})
        self.store.claim('fixture', self.config['limits'], None)
        self.store.resume(dep)
        self.store.resume(tid)
        data = publish(self.store, self.config)
        waiting = next(t for t in data['tasks'] if t['id'] == tid)
        self.assertEqual(waiting['blocked_reason'], 'Waiting for ' + dep)
        self.assertIsNone(waiting['failure'])
        self.assertEqual(waiting['previous_failure']['code'], 'DEPENDENCY_UNAVAILABLE')

    def test_conversation_does_not_make_an_unstarted_phase_running(self):
        self.store.enqueue('conversation', {'kind': 'codex', 'message_id': 'chat', 'message_text': 'question'})
        self.store.claim('fixture', self.config['limits'], None)
        data = publish(self.store, self.config)
        self.assertEqual(data['experiment_phase']['state'], 'ready')

    def test_finished_with_unknown_release_remains_visibly_handoff_blocked(self):
        self.smoke('pass')
        self.store.stop('deadline', final='finished')
        with self.store.transaction():
            self.store.set_meta('phase_handoff', {'state': 'blocked', 'release_pending': ['task-remote'], 'reason': 'release_unknown'})
        data = publish(self.store, self.config)
        self.assertEqual(data['experiment_phase']['state'], 'finished')
        self.assertEqual(data['phase_readiness']['state'], 'blocked')
        self.assertEqual(data['phase_handoff']['release_pending'], ['task-remote'])
        self.assertIn('阶段交接受阻', data['phase_readiness']['summary'])
        self.assertTrue(any(row['code'] == 'PHASE_HANDOFF_BLOCKED' for row in data['warnings']))
