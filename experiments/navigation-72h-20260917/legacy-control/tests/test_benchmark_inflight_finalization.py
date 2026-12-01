"""Outer regression: a finalization clock must not discard admitted evaluation."""
import json
from pathlib import Path
import sys
import unittest
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import benchmark_cycle as b
import test_benchmark_cycle as fixtures


class InflightFinalizationTests(unittest.TestCase):
    def fixture(self):
        f = fixtures.BenchmarkTests(methodName='runTest')
        f.setUp()
        self.addCleanup(f.doCleanups)
        frozen = f.freeze()
        cfg = b.config(f.root)
        cfg['stage_checkpoints'].append({'id': 'final-artifact-freeze', 'due_at': b.utc(f.now + 10)})
        b.save(f.root / b.CONFIG, cfg)
        state = b.state_read(f.root)
        state['checkpoints'][0].update(status='running', evaluation_deadline=b.utc(f.now + 1000))
        b.save(f.root / b.STATE, state)
        return f, frozen

    def test_final_clock_keeps_collecting_running_evaluation(self):
        f, frozen = self.fixture()
        f.events(frozen, missing=frozen['rows'][0]['trial_id'])
        b.project(f.root, f.now + 11)
        c = b.state_read(f.root)['checkpoints'][0]
        self.assertEqual(c['status'], 'running')
        self.assertEqual(b.bound(f.root, c['collection'])['terminal'], len(frozen['rows']) - 1)
        self.assertNotIn('stage:final-artifact-freeze', b.state_read(f.root)['consumed_triggers'])

    def test_completed_results_get_decision_before_finalization(self):
        f, frozen = self.fixture()
        f.events(frozen)
        b.project(f.root, f.now + 11)
        b.project(f.root, f.now + 12)
        c = b.state_read(f.root)['checkpoints'][0]
        self.assertEqual(c['status'], 'decision_ready')
        self.assertTrue(b.bound(f.root, c['collection'])['full_comparable'])
        self.assertEqual(b.dispatch(f.root)['phase'], 'decision')


if __name__ == '__main__':
    unittest.main()
