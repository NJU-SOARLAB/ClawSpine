"""Real Store integration, local receipts only; no scheduler or model calls."""
import json
from pathlib import Path
import tempfile
import unittest

from tools.self_evolution import infra_state
from tools.self_evolution.project import snapshot
from tools.self_evolution.store import Store


class InfraStateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config = {'schema': 'self-evolution.v2', 'id': 'infra-fixture',
                       'limits': {'max_gpus': 2, 'max_workers': 4, 'resource_classes': {'gpu': 4}},
                       'search': {'enabled': False}, 'tree_search': {'enabled': True}}
        (self.root / 'evolution.json').write_text(json.dumps(self.config))
        self.store = Store(self.root)
        self.addCleanup(self.store.close)
        artifact = self.root / 'seed'
        artifact.mkdir()
        (artifact / 'prompt.md').write_text('fixture')
        self.store.add_candidate('B0', artifact, scope='navigation')
        self.spec = {'kind': 'mdak', 'gpus': 1, 'timeout_seconds': 60,
                     'model': 'deepseek-flash', 'split': 'dev',
                     'units': [{'episode_id': 'e1'}, {'episode_id': 'e2'}],
                     'job': {'num_gpus': 1, 'cluster': 'fixture'}}
        self.identifier = self.store.enqueue('evaluate', self.spec, scope='navigation', candidate_id='B0')
        self.task = self.store.claim('fixture', self.config['limits'])
        self.directory = self.root / 'attempts' / self.task['attempt_id']
        self.directory.mkdir(parents=True)
        self.journal = {'job_id': 123, 'cluster': 'fixture', 'state': 'RUNNING'}
        self.row1 = {'episode_id': 'e1', 'model': 'deepseek-flash', 'split': 'dev',
                     'valid': True, 'success': False, 'metrics': {'spl': 0, 'distance': 4}}
        self.row2 = {**self.row1, 'episode_id': 'e2', 'success': True, 'metrics': {'spl': .7}}
        self.usage = {'id': 'e1:request1', 'provider': 'deepseek-direct', 'model': 'deepseek-flash',
                      'input_tokens': 10, 'output_tokens': 3, 'cached_input_tokens': 0}

    def observe(self, rows, *, infra=None, result=None, usage=None):
        (self.directory / 'scheduler.json').write_text(json.dumps(self.journal))
        payload = {'evaluations': rows, 'usage': [self.usage] if usage is None else usage,
                   'episodes': [{'task_id': row['episode_id']} for row in rows],
                   'infra': infra or {'active_episodes': 2, 'queued': 0,
                       'max_active_episodes': 2, 'providers': {'navigation': {'active': 1, 'limit': 8}},
                       'allocated_devices': [{'uuid': 'GPU-fixture'}]}}
        (self.directory / 'partial-result.json').write_text(json.dumps(payload))
        return infra_state.observe(self.store, self.task, None, result=result)

    def test_incremental_results_survive_replay_and_final_collection_without_duplication(self):
        self.assertTrue(self.observe([self.row1]))
        self.assertFalse(self.observe([self.row1]))
        self.assertEqual(self.store.task(self.identifier)['state'], 'running')
        self.assertEqual(len(self.store.evaluations()), 1)
        first_time = self.store.evaluations()[0]['created_at']
        self.assertTrue(self.observe([self.row1, self.row2]))
        final = {'outcome': 'completed', 'evaluations': [self.row1, self.row2],
                 'usage': [self.usage], 'release': {'scheduler_released': True}}
        finished = self.store.finish(self.identifier, self.task['attempt_id'], final)
        self.assertEqual(finished['state'], 'done')
        self.store.finish(self.identifier, self.task['attempt_id'], final)
        self.assertEqual(len(self.store.evaluations()), 2)
        self.assertEqual(self.store.evaluations()[0]['created_at'], first_time)
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM usage').fetchone()[0], 1)
        self.assertEqual(self.store.db.execute('SELECT COUNT(*) FROM attempts').fetchone()[0], 1)

    def test_conflicting_incremental_receipt_rolls_back_every_new_row(self):
        self.observe([self.row1])
        changed = {**self.row1, 'success': True}
        with self.assertRaisesRegex(ValueError, 'conflicts'):
            self.observe([self.row2, changed])
        rows = self.store.evaluations()
        self.assertEqual(len(rows), 1)
        self.assertFalse(rows[0]['success'])
        self.assertEqual(self.store.task(self.identifier)['state'], 'running')

    def test_conflicting_final_receipt_does_not_finish_or_rewrite_the_attempt(self):
        self.observe([self.row1])
        with self.assertRaisesRegex(ValueError, 'conflicts'):
            self.store.finish(self.identifier, self.task['attempt_id'],
                {'outcome': 'completed', 'evaluations': [{**self.row1, 'success': True}, self.row2],
                 'release': {'scheduler_released': True}})
        self.assertEqual(self.store.task(self.identifier)['state'], 'running')
        self.assertIsNone(self.store.db.execute('SELECT ended_at FROM attempts').fetchone()[0])
        self.assertFalse(self.store.evaluations()[0]['success'])

    def test_invalid_membership_is_not_partially_imported(self):
        for bad in [{**self.row1, 'episode_id': 'unassigned'}, {**self.row1, 'model': 'other'},
                    {**self.row1, 'valid': False, 'success': True}]:
            with self.assertRaises(ValueError):
                self.observe([self.row2, bad])
            self.assertEqual(self.store.evaluations(), [])

    def test_partial_completion_does_not_release_allocation(self):
        self.observe([self.row1, self.row2])
        value = infra_state.projection(self.store, self.config)
        self.assertEqual(value['reserved_gpus'], 1)
        self.assertEqual(value['allocated_gpus'], 1)
        self.assertEqual(value['episode_results'], 2)
        self.observe([self.row1, self.row2], result={'release': {'scheduler_released': True}})
        self.assertEqual(infra_state.projection(self.store, self.config)['reserved_gpus'], 0)

    def test_flat_bridge_capacity_reaches_projection_without_becoming_gpu_allocation(self):
        self.observe([self.row1], infra={'active_episodes': 64, 'queued': 12,
            'max_active_episodes': 64, 'providers': {'navigation': {'active': 7, 'limit': 8}},
            'resources': {}, 'allocated_devices': [{'uuid': 'GPU-fixture'}]})
        result = snapshot(self.store, self.config)
        self.assertEqual(result['infra']['reserved_gpus'], 1)
        self.assertEqual(result['infra']['allocated_gpus'], 1)
        self.assertEqual(result['infra']['active_episodes'], 64)
        self.assertEqual(result['infra']['providers']['navigation']['active'], 7)

    def test_capacity_without_device_receipt_keeps_allocation_unknown(self):
        self.observe([], infra={'active_episodes': 128, 'queued': 0, 'providers': {}})
        value = infra_state.projection(self.store, self.config)
        self.assertIsNone(value['allocated_gpus'])
        self.assertEqual(value['reserved_gpus'], 1)

    def test_pre_submission_failure_releases_admission_capacity(self):
        self.store.finish(self.identifier, self.task['attempt_id'],
            {'outcome': 'infra_error', 'failure': {'code': 'PREPARE_FAILED', 'retryable': False},
             'release': {'execution_not_started': True}})
        second = self.store.enqueue('evaluate', self.spec, scope='navigation', candidate_id='B0')
        limits = {**self.config['limits'], 'max_gpus': 1}
        claimed = self.store.claim('fixture', limits)
        self.assertIsNotNone(claimed)
        self.assertEqual(claimed['id'], second)


if __name__ == '__main__':
    unittest.main()
