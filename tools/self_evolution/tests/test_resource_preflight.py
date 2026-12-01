"""CPU contracts: command preflight -> outer smoke -> scored evaluation."""
from copy import deepcopy
import json
import sys
import time
import unittest

from tools.self_evolution.tests import test_smoke_controller as fixture
from tools.self_evolution.project import publish
from tools.self_evolution.worker import Execution


class PreflightTests(unittest.TestCase):
    setUp = fixture.SmokeTests.setUp
    claim = fixture.SmokeTests.claim
    evalspec = fixture.SmokeTests.evalspec
    composite = fixture.SmokeTests.composite

    def configure(self):
        self.settings = self.cfg['search']['scopes']['room/qwen']
        self.settings['preflight'] = {'executor': {'kind': 'command', 'timeout_seconds': 10, 'argv': [sys.executable, '-c', 'pass']}}
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))

    def result(self, status='pass'):
        receipt = self.root / ('receipt-' + status + '.json')
        receipt.write_text(json.dumps({'checks': {'gpu_capacity': {'status': status, 'details': 'Synthetic cluster capacity'},
            'dataset_runtime': {'status': status, 'details': 'Synthetic manifest checks'}}}))
        return {'outcome': 'completed', 'artifacts': {'resource_preflight': str(receipt)}, 'evaluations': []}

    def enqueue(self):
        return self.c.store.enqueue('evaluate', self.evalspec(), scope='room/qwen', candidate_id='seed')

    def test_real_command_result_orders_preflight_smoke_evaluation(self):
        self.configure()
        result = self.result()
        self.settings['preflight']['executor']['argv'] = [sys.executable, '-c',
            'import os,json;open(os.environ["SELF_EVOLUTION_RESULT_FILE"],"w").write(json.dumps(' + repr(result) + '))']
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        self.enqueue()
        task = self.claim();self.assertEqual(task['kind'], 'preflight');self.assertIsNone(self.claim())
        worker = Execution(task['spec'], self.root / 'attempts' / task['attempt_id']).start()
        completed = None
        for _ in range(200):
            completed = worker.poll()
            if completed is not None:break
            time.sleep(.01)
        self.assertEqual(completed['outcome'], 'completed')
        self.c.store.finish(task['id'], task['attempt_id'], completed)
        smoke = self.claim();self.assertEqual(smoke['kind'], 'smoke');self.assertIsNone(self.claim())
        obj, _ = self.composite(smoke['spec'], self.root / 'attempts' / smoke['attempt_id'])
        obj.start();obj.poll();self.c.store.finish(smoke['id'], smoke['attempt_id'], obj.poll())
        self.assertEqual(self.claim()['kind'], 'evaluate')
        self.assertEqual(self.c.store.evaluations(), [])

    def test_reuse_across_candidates_and_fingerprint_invalidation(self):
        self.configure();self.enqueue();first = self.claim()
        self.c.store.finish(first['id'], first['attempt_id'], self.result())
        self.c.store.add_candidate('child', self.c.store.candidates()[0]['artifact'], scope='room/qwen', parent_id='seed')
        child = self.c.store.enqueue('evaluate', self.evalspec(), scope='room/qwen', candidate_id='child')
        smoke = self.c.store.task(self.c.store.task(child)['dependencies'][0])
        self.assertEqual(smoke['dependencies'], [first['id']])
        self.assertEqual(len([t for t in self.c.store.tasks() if t['kind'] == 'preflight']), 1)
        self.settings['preflight']['executor']['argv'] += ['changed-deployment']
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        changed = self.enqueue()
        changed_eval = self.c.store.task(changed)
        preserved_smoke = self.c.store.task(changed_eval['dependencies'][0])
        self.assertEqual(preserved_smoke['dependencies'], [first['id']])
        new_preflight = next(self.c.store.task(tid) for tid in changed_eval['dependencies']
            if self.c.store.task(tid)['kind']=='preflight')
        self.assertNotEqual(new_preflight['id'],first['id'])
        self.assertEqual(len([t for t in self.c.store.tasks() if t['kind'] == 'preflight']), 2)

    def test_failed_scope_preserves_checks_and_does_not_block_other_scope(self):
        self.configure()
        self.cfg['search']['scopes']['other/qwen'] = deepcopy(self.settings)
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        self.c.store.add_candidate('other', self.c.store.candidates()[0]['artifact'], scope='other/qwen')
        failed_eval = self.enqueue();first = self.claim()
        result = self.result('failed');result.update(outcome='infra_error', failure={'code':'NO_GPU','message':'actual synthetic shortage','retryable':False})
        self.c.store.finish(first['id'], first['attempt_id'], result)
        self.c.store.enqueue('evaluate', self.evalspec(), scope='other/qwen', candidate_id='other')
        other = self.claim();self.assertEqual((other['kind'], other['scope']), ('preflight', 'other/qwen'))
        self.c.store.finish(other['id'], other['attempt_id'], self.result())
        smoke = self.claim();self.assertEqual((smoke['kind'], smoke['scope']), ('smoke', 'other/qwen'))
        self.assertIsNone(self.claim())
        self.assertEqual(self.c.store.task(failed_eval)['state'], 'unavailable')
        data = publish(self.c.store, self.cfg)
        failed = next(c for c in data['resource_preflight']['checks'] if c['scope'] == 'room/qwen')
        self.assertEqual(failed['checks']['gpu_capacity']['status'], 'failed')
        self.assertEqual(failed['failure']['code'], 'NO_GPU')
        self.assertEqual(data['stage']['id'], 'resource_preflight')

    def test_missing_receipt_and_failed_checks_cannot_unlock(self):
        for result in [{'outcome':'completed'}, self.result('failed')]:
            with self.subTest(result=result):
                task_id = self.c.store.enqueue('preflight', {'kind':'command','timeout_seconds':10,'argv':['synthetic']}, max_attempts=1)
                task = self.claim();self.assertEqual(task_id, task['id'])
                finished = self.c.store.finish(task_id, task['attempt_id'], result)
                self.assertEqual(finished['state'], 'unavailable')
                self.assertEqual(finished['failure']['code'], 'INVALID_PREFLIGHT_RECEIPT')


    def test_projection_distinguishes_resource_pass_from_smoke_pass(self):
        self.configure()
        pending = publish(self.c.store, self.cfg)
        self.assertEqual(pending['resource_preflight']['checks'][0]['state'], 'pending')
        self.enqueue();task = self.claim();self.c.store.finish(task['id'], task['attempt_id'], self.result())
        data = publish(self.c.store, self.cfg)
        self.assertEqual(data['resource_preflight']['checks'][0]['state'], 'passed')
        self.assertNotEqual(data['smoke_checks'][0]['state'], 'passed')
        self.assertEqual(data['stage']['id'], 'smoke')
