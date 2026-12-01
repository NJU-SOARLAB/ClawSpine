import json
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

from tools.self_evolution.controller import Controller, initialize, watchdog
from tools.self_evolution.project import publish
from tools.self_evolution.store import Store, utc


def config():
    return {'id': 'local-fixture', 'deadline': utc(time.time() + 60),
            'limits': {'max_workers': 2, 'max_gpus': 2, 'max_gpu_hours': 1}, 'search': {'enabled': False}}


class ControllerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / 'run';self.cfg = config();initialize(self.root, self.cfg)
        self.artifact = Path(self.temp.name) / 'seed';self.artifact.mkdir();(self.artifact / 'prompt.md').write_text('seed')
        self.controller = Controller(self.root);self.addCleanup(self.controller.close)
        self.store = self.controller.store
        self.store.add_candidate('seed', self.artifact, scope='room/qwen/condition-1')

    def spec(self, **kw):
        return {'argv': [sys.executable, '-c', 'pass'], 'timeout_seconds': 2, **kw}

    def evaluate(self, **kw):
        return self.spec(model='qwen', split='dev', units=[{'episode_id': 'one'}], **kw)

    def claim(self):
        return self.store.claim(self.controller.owner, self.cfg['limits'], time.time() + 50)

    def test_independent_work_bypasses_waiting_dependency(self):
        first = self.store.enqueue('smoke', self.spec())
        self.store.enqueue('evaluate', self.evaluate(), candidate_id='seed', scope='room/qwen/condition-1', dependencies=[first], priority=10)
        independent = self.store.enqueue('smoke', self.spec(), priority=1)
        self.assertEqual(self.claim()['id'], independent)
        task = self.claim();self.assertEqual(task['id'], first)
        self.store.finish(first, task['attempt_id'], {'outcome': 'external_blocked', 'failure': {'code': 'NAS', 'message': 'mount down'}})
        self.assertIsNone(self.claim())
        self.assertEqual(self.store.task(first)['state'], 'waiting_external')

    def test_idempotent_completion_and_measured_zero(self):
        tid = self.store.enqueue('evaluate', self.evaluate(), candidate_id='seed', scope='room/qwen/condition-1', dedupe_key='episode')
        self.assertEqual(self.store.enqueue('evaluate', self.evaluate(), dedupe_key='episode'), tid)
        task = self.claim();result = {'outcome': 'completed', 'evaluations': [{'episode_id': 'one', 'model': 'qwen', 'split': 'dev', 'valid': True, 'success': False}],
                                    'usage': [{'provider': 'bailian', 'model': 'qwen', 'input_tokens': 10, 'output_tokens': 2, 'cached_input_tokens': 5}]}
        self.store.finish(tid, task['attempt_id'], result);self.store.finish(tid, task['attempt_id'], result)
        data = publish(self.store, self.cfg)
        self.assertEqual(data['results'][0]['sr'], 0)
        self.assertEqual(data['usage'][0]['input_tokens'], 10)
        self.assertEqual(self.store.task(tid)['state'], 'done')

    def test_invalid_result_is_repairable_not_scored_failure(self):
        tid = self.store.enqueue('evaluate', self.evaluate(), candidate_id='seed', scope='room/qwen/condition-1')
        task = self.claim()
        self.store.finish(tid, task['attempt_id'], {'outcome': 'completed', 'evaluations': [{'episode_id': 'one', 'model': 'qwen', 'split': 'dev', 'valid': False, 'success': None}]})
        self.assertEqual(self.store.task(tid)['state'], 'ready')
        self.assertIsNone(publish(self.store, self.cfg)['results'][0]['sr'])

    def test_usage_preserves_selected_key_id_once_without_expanding_metadata(self):
        tid=self.store.enqueue('analysis',self.spec());task=self.claim()
        result={'outcome':'completed','usage':[{'provider':'bailian-token-plan','model':'qwen3.8-max',
            'input_tokens':10,'output_tokens':2,'credential_key_id':'key-2','session_id':'fixture-session',
            'source':'codex_json_turn','unrecognized_field':'not usage metadata'}]}
        self.store.finish(tid,task['attempt_id'],result);self.store.finish(tid,task['attempt_id'],result)
        rows=list(self.store.db.execute('SELECT body FROM usage_metadata'))
        self.assertEqual(len(rows),1)
        self.assertEqual(json.loads(rows[0]['body']),{'credential_key_id':'key-2','session_id':'fixture-session','source':'codex_json_turn'})
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0],1)

    def test_retry_budget_is_finite_and_unavailable_dependency_propagates(self):
        tid = self.store.enqueue('smoke', self.spec(), max_attempts=1)
        dependent = self.store.enqueue('smoke', self.spec(), dependencies=[tid])
        task = self.claim();self.store.finish(tid, task['attempt_id'], {'outcome': 'infra_error', 'failure': {'code': 'RENDER', 'message': 'bad frame', 'retryable': True}})
        self.assertIsNone(self.claim())
        self.assertEqual(self.store.task(tid)['state'], 'unavailable')
        self.assertEqual(self.store.task(dependent)['state'], 'unavailable')

    def test_idle_ticks_do_not_spawn_or_rewrite_projection(self):
        self.controller.tick();file = self.root / 'reports/evolution.json';before = file.stat().st_mtime_ns
        n = self.store.db.execute('SELECT COUNT(*) FROM events').fetchone()[0]
        for _ in range(5):self.controller.tick()
        self.assertEqual(file.stat().st_mtime_ns, before)
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM events').fetchone()[0], n)

    def test_gpu_budget_and_resource_lease(self):
        self.store.enqueue('smoke', self.spec(gpus=1, resource_key='gpu0'))
        self.store.enqueue('smoke', self.spec(gpus=1, resource_key='gpu0'))
        self.assertIsNotNone(self.claim());self.assertIsNone(self.claim())
        self.store.enqueue('smoke', self.spec(gpus=1, resource_key='gpu1'))
        self.assertIsNotNone(self.claim())


    def test_timeout_default_is_persisted_and_matches_execution(self):
        tid = self.store.enqueue('smoke', {'argv': ['true']})
        self.assertEqual(self.store.task(tid)['spec']['timeout_seconds'], 600)

    def test_fixed_denominator_is_not_partial_dispatch(self):
        self.cfg['search']['scopes'] = {'room/qwen/condition-1': {'model': 'qwen', 'episodes': [{'episode_id': str(i)} for i in range(8)]}}
        data = publish(self.store, self.cfg)
        self.assertEqual(data['results'][0]['planned'], 8)
        self.assertEqual(data['results'][0]['unrun'], 8)
        self.assertFalse(data['results'][0]['complete'])

    def test_empty_candidate_artifact_cannot_become_working_directory(self):
        tid = self.store.enqueue('proposal', self.spec(), candidate_id='seed', scope='room/qwen/condition-1')
        task = self.claim();self.store.finish(tid, task['attempt_id'], {'outcome': 'completed', 'candidate': {}})
        self.assertEqual(len(self.store.candidates()), 1)
        self.assertEqual(self.store.task(tid)['state'], 'unavailable')

    def test_real_worker_roundtrip_and_stop(self):
        code = 'import json,os;open(os.environ["SELF_EVOLUTION_RESULT_FILE"],"w").write(json.dumps({"outcome":"completed"}))'
        tid = self.store.enqueue('smoke', self.spec(argv=[sys.executable, '-c', code]))
        self.controller.run(until_idle=True)
        self.assertEqual(self.store.task(tid)['state'], 'done')
        slow = self.store.enqueue('smoke', self.spec(argv=[sys.executable, '-c', 'import time;time.sleep(20)'], timeout_seconds=30))
        self.controller.tick();self.store.stop('external cli')
        self.controller.tick()
        self.assertEqual(self.store.task(slow)['state'], 'cancelled')
        count = self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='run_stopped'").fetchone()[0]
        self.controller.stop();self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='run_stopped'").fetchone()[0], count)

    def test_startup_error_does_not_crash_other_tasks(self):
        tid = self.store.enqueue('smoke', self.spec(argv=['/missing/command']), max_attempts=1)
        other = self.store.enqueue('smoke', self.spec(argv=[sys.executable, '-c', 'import json,os;json.dump({"outcome":"completed"},open(os.environ["SELF_EVOLUTION_RESULT_FILE"],"w"))']))
        self.controller.run(until_idle=True)
        self.assertEqual(self.store.task(tid)['state'], 'unavailable')
        self.assertEqual(self.store.task(other)['state'], 'done')

    def test_recovery_collects_worker_durable_result_once(self):
        tid = self.store.enqueue('smoke', self.spec())
        t = self.store.claim('old-owner', self.cfg['limits'], time.time() + 50)
        p = self.root / 'attempts' / t['attempt_id'];p.mkdir(parents=True);(p / 'execution.json').write_text('{"outcome":"completed"}')
        self.controller.recover();self.controller.recover()
        self.assertEqual(self.store.task(tid)['state'], 'done')
        self.assertEqual(self.store.task(tid)['attempts'], 1)


    def test_reload_changes_future_executor_without_mutating_existing_specs(self):
        scope = 'room/qwen/condition-1'
        old = {'enabled': False, 'scopes': {scope: {'model': 'qwen',
            'episodes': [{'episode_id': 'one'}], 'executor': self.spec(argv=['old'])}}}
        self.controller.config['search'] = old
        tid = self.store.enqueue('evaluate', self.evaluate(argv=['old']), candidate_id='seed', scope=scope)
        active = self.claim()
        updated = json.loads(json.dumps(self.controller.config))
        updated['search']['enabled'] = True
        updated['search']['scopes'][scope]['executor']['argv'] = ['new']
        (self.root / 'evolution.json').write_text(json.dumps(updated))
        self.controller.reload_config()
        self.assertEqual(active['spec']['argv'], ['old'])
        self.assertEqual(self.store.task(tid)['spec']['argv'], ['old'])
        self.store.add_candidate('fresh', self.artifact, scope=scope)
        self.assertEqual(self.controller.plan(), 1)
        self.assertEqual(self.store.tasks()[-1]['spec']['argv'], ['new'])

    def test_reload_rejects_deadline_and_budget_extension_atomically(self):
        original = json.loads(json.dumps(self.controller.config))
        for change in ('deadline', 'budget'):
            updated = json.loads(json.dumps(original))
            if change == 'deadline': updated['deadline'] = utc(time.time() + 3600)
            else: updated['limits']['max_gpu_hours'] += 1
            (self.root / 'evolution.json').write_text(json.dumps(updated))
            with self.assertRaises(ValueError): self.controller.reload_config()
            self.assertEqual(self.controller.config, original)

    def test_explicit_extension_snapshots_authorization_and_preserves_old_tasks(self):
        old_epoch = self.controller.deadline
        self.controller.config['search'] = {'enabled': True, 'scopes': {'room/qwen/condition-1': {
            'model': 'qwen', 'episodes': [], 'executor': {'batch': {'config': {'deadline_epoch': old_epoch}}}}}}
        tid = self.store.enqueue('smoke', self.spec())
        self.store.stop('deadline', final='finished')
        previous = json.loads(json.dumps(self.controller.config))
        before = self.store.task(tid)
        result = self.controller.extend(utc(time.time() + 3600), reason='User authorized another hour',
            max_gpu_hours=6, max_tokens=5000000, max_workers=3, disable_search=True)
        self.assertEqual(self.store.task(tid), before)
        self.assertEqual(self.store.meta('status'), 'ready')
        snapshot = json.loads(Path(result['snapshot']).read_text())
        self.assertEqual(snapshot['previous_config'], previous)
        config = json.loads((self.root / 'evolution.json').read_text())
        self.assertEqual(config['limits']['max_gpus'], 2)
        self.assertEqual(config['limits']['max_gpu_hours'], 6)
        self.assertFalse(config['search']['enabled'])
        self.assertEqual(config['search']['scopes']['room/qwen/condition-1']['executor']['batch']['config']['deadline_epoch'], self.controller.deadline)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='run_extended'").fetchone()[0], 1)

    def test_extension_rejects_active_run_and_unreconciled_attempt(self):
        deadline = utc(time.time() + 3600)
        with self.assertRaisesRegex(ValueError, 'Stop the run'):
            self.controller.extend(deadline, reason='authorization')
        self.store.enqueue('smoke', self.spec())
        self.claim()
        self.store.stop('operator')
        with self.assertRaisesRegex(ValueError, 'Reconcile running'):
            self.controller.extend(deadline, reason='authorization')
        self.assertFalse((self.root / 'authorizations').exists())

    def test_reload_request_does_no_io_and_rejection_does_not_stop_tick(self):
        (self.root / 'evolution.json').write_text('{invalid')
        self.controller.request_reload()
        self.assertTrue(self.controller.reload_requested)
        self.controller.tick()
        self.assertFalse(self.controller.reload_requested)
        self.assertEqual(self.store.db.execute("SELECT COUNT(*) FROM events WHERE type='config_reload_rejected'").fetchone()[0], 1)


if __name__ == '__main__':unittest.main()
