import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution.observer import observe
from tools.self_evolution.store import Store, utc


class ObserverTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.now = 1800000000
        self.config = {'id': 'fixture', 'deadline': utc(self.now + 10000), 'search': {'enabled': False}}
        self.write('evolution.json', self.config)
        self.write('observer.json', {'run_id': 'fixture', 'engineering_cwd': str(self.root), 'enqueue_recovery': True})
        self.write('controller-service.json', {'active': True, 'heartbeat_at': utc(self.now)})
        self.store = Store(self.root)
        self.addCleanup(self.store.close)
        self.store.set_meta('status', 'running')

    def write(self, name, value):
        (self.root / name).write_text(json.dumps(value))

    def broken_plugin(self):
        artifact = self.root / 'artifact';artifact.mkdir();(artifact / 'prompt.md').write_text('fixture')
        self.store.add_candidate('broken', artifact, scope='navigation')
        task = self.store.enqueue('smoke', {'kind': 'command'}, scope='navigation', candidate_id='broken')
        self.store.db.execute("UPDATE tasks SET state='unavailable',attempts=1 WHERE id=?", (task,))
        log = self.root / 'attempts' / (task + '-1') / 'body/native-evidence/process-2.private.log'
        log.parent.mkdir(parents=True);log.write_text('JsonSchemaError: unsupported JSON schema: type arrays unsupported')
        return task

    def test_healthy_polling_is_free_and_adaptive(self):
        self.assertEqual(observe(self.root, now=self.now)['incidents'], 0)
        self.assertEqual(self.store.tasks(), [])
        self.assertEqual(observe(self.root, now=self.now + 300)['status'], 'not_due')
        self.assertEqual(self.store.db.execute('SELECT count(*) FROM events').fetchone()[0], 0)

    def test_same_failure_queues_once_then_warns_if_recovery_did_not_fix_it(self):
        self.broken_plugin()
        observe(self.root, now=self.now)
        recovery = [t for t in self.store.tasks() if t['kind'] == 'development'][0]
        observe(self.root, now=self.now + 10, force=True)
        self.assertEqual(len([t for t in self.store.tasks() if t['kind'] == 'development']), 1)
        self.store.db.execute("UPDATE tasks SET state='done',updated_at=? WHERE id=?", (self.now, recovery['id']))
        self.write('controller-service.json', {'active': True, 'heartbeat_at': utc(self.now + 700)})
        observe(self.root, now=self.now + 700, force=True)
        report = json.loads((self.root / 'reports/observer-status.json').read_text())
        self.assertEqual(report['incidents'][0]['status'], 'NEEDS_EXTERNAL')
        self.assertEqual(len([t for t in self.store.tasks() if t['kind'] == 'development']), 1)

    def test_existing_engineering_is_reused_and_verified_removal_closes_alert(self):
        self.broken_plugin()
        recovery = self.store.enqueue('development', {'kind': 'codex'})
        observe(self.root, now=self.now)
        self.assertEqual(len([t for t in self.store.tasks() if t['kind'] == 'development']), 1)
        report = json.loads((self.root / 'reports/observer-status.json').read_text())
        self.assertEqual(report['incidents'][0]['attempt'], recovery)
        self.store.db.execute("UPDATE candidates SET status='retired' WHERE id='broken'")
        observe(self.root, now=self.now + 1, force=True)
        report = json.loads((self.root / 'reports/observer-status.json').read_text())
        self.assertEqual(report['incidents'], [])
        self.assertEqual(report['history'][0]['status'], 'CLOSED')

    def test_ended_run_never_queues_or_claims_failure_fixed(self):
        self.broken_plugin();observe(self.root, now=self.now)
        before = len(self.store.tasks())
        self.store.set_meta('status', 'finished')
        self.assertEqual(observe(self.root, now=self.now + 1, force=True)['status'], 'finished')
        self.assertEqual(len(self.store.tasks()), before)
        report = json.loads((self.root / 'reports/observer-status.json').read_text())
        self.assertFalse(report['observer']['enabled'])
        self.assertTrue(report['incidents'][0]['active'])

    def test_stale_controller_warns_without_queuing_unexecutable_work(self):
        observe(self.root, now=self.now + 180)
        self.assertEqual(self.store.tasks(), [])
        report = json.loads((self.root / 'reports/observer-status.json').read_text())
        self.assertEqual(report['incidents'][0]['status'], 'NEEDS_EXTERNAL')

    def test_local_handoff_is_not_remote_release_or_recursive_paid_repair(self):
        task = self.store.enqueue('development', {'kind': 'codex', 'gpus': 0})
        self.store.db.execute("UPDATE tasks SET state='waiting_external',updated_at=? WHERE id=?", (self.now - 700, task))
        observe(self.root, now=self.now)
        report = json.loads((self.root / 'reports/observer-status.json').read_text())
        self.assertTrue(report['incidents'][0]['cause_id'].startswith('ENGINEERING_HANDOFF_PENDING:'))
        self.assertEqual(report['incidents'][0]['status'], 'NEEDS_EXTERNAL')
        self.assertEqual(len(self.store.tasks()), 1)
        self.store.set_meta('observer_resolved:' + task, {'receipt': 'adopted artifact'})
        observe(self.root, now=self.now + 1, force=True)
        self.assertEqual(json.loads((self.root / 'reports/observer-status.json').read_text())['incidents'], [])

    def test_native_contract_is_owned_by_controller_not_generic_monitor(self):
        self.broken_plugin()
        self.write('observer.json', {'run_id': 'fixture', 'engineering_cwd': str(self.root),
                   'enqueue_recovery': True, 'native_contract_controller_routing': True})
        observe(self.root, now=self.now)
        self.assertEqual(len(self.store.tasks()), 1)


if __name__ == '__main__':
    unittest.main()
