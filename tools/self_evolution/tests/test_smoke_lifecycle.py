"""Smoke phase cancellation/recovery tests; all remote/model actors are local fakes."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

from tools.self_evolution.controller import initialize, watchdog
from tools.self_evolution.smoke import CHECKS, SmokeExecution
from tools.self_evolution.store import Store, utc


class DeferredBody:
    identity = {'kind': 'mdak', 'job_id': 123}

    def __init__(self, result):
        self.result = result
        self.cancelled = None
        self.ready = False

    def start(self):
        return self

    def poll(self):
        return self.result if self.ready else None

    def cancel(self, reason):
        self.cancelled = reason
        return None


class Immediate:
    identity = {}

    def __init__(self, result):
        self.result = result

    def start(self):
        return self

    def poll(self):
        return self.result


class SmokeLifecycleTests(unittest.TestCase):
    def test_scheduler_queue_wait_is_not_clipped_by_smoke_body_deadline(self):
        seen=[];body=DeferredBody({})
        spec={**self.spec,'queue_timeout_seconds':1800}
        start=time.time()
        def factory(s,d,deadline):seen.append((s,deadline));return body
        SmokeExecution(spec,self.root/'queued',start+3600,body_factory=factory,reviewer_factory=self.no_review).start()
        self.assertGreaterEqual(seen[0][1]-start,1805)
        self.assertEqual(seen[0][0]['timeout_seconds'],5)
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.spec = {'kind': 'mdak', 'model': 'qwen', 'gpus': 1, 'job': {'num_gpus': 1},
                     'timeout_seconds': 10, 'smoke_body_seconds': 5, 'smoke_review_seconds': 5,
                     'smoke_review_token_budget': 8000, 'integration_smoke': {
                         'enabled': True, 'max_actions': 2, 'max_model_calls': 4, 'require_memory': True}}

    def no_review(self, *_):
        self.fail('No paid observer should run for a cancelled/externally blocked body')

    def test_async_cancel_finishes_body_without_starting_observer(self):
        body = DeferredBody({'outcome': 'infra_error', 'failure': {
            'code': 'REMOTE_CANCELLED', 'message': 'operator'}, 'release': {'scheduler_released': True}})
        execution = SmokeExecution(self.spec, self.root / 'attempt', time.time() + 30,
            body_factory=lambda *_: body, reviewer_factory=self.no_review).start()
        self.assertIsNone(execution.cancel('operator'))
        self.assertEqual(body.cancelled, 'operator')
        self.assertIsNone(execution.poll())
        body.ready = True
        result = execution.poll()
        self.assertNotEqual(result['outcome'], 'completed')
        self.assertTrue(result['release']['scheduler_released'])
        self.assertFalse((self.root / 'attempt/codex-check').exists())

    def test_external_block_remains_external_without_paid_review(self):
        body = {'outcome': 'external_blocked', 'failure': {
            'code': 'REMOTE_RELEASE_UNCONFIRMED', 'message': 'Need scheduler reconciliation'},
            'release': {'scheduler_released': False}, 'usage': [{'provider': 'test', 'model': 'qwen', 'input_tokens': 3}]}
        execution = SmokeExecution(self.spec, self.root / 'attempt', time.time() + 30,
            body_factory=lambda *_: Immediate(body), reviewer_factory=self.no_review).start()
        result = execution.poll()
        self.assertEqual(result['outcome'], 'external_blocked')
        self.assertEqual(result['failure'], body['failure'])
        self.assertEqual(result['usage'][0]['input_tokens'], body['usage'][0]['input_tokens'])
        self.assertFalse(result['release']['scheduler_released'])

    def test_cancel_only_controller_ticks_finish_existing_cancellation(self):
        body = DeferredBody({'outcome': 'infra_error', 'failure': {
            'code': 'REMOTE_CANCELLED', 'message': 'operator'}, 'release': {'scheduler_released': True}})
        execution = SmokeExecution(self.spec, self.root / 'cancel-only', time.time() + 30,
            body_factory=lambda *_: body, reviewer_factory=self.no_review).start()
        self.assertIsNone(execution.cancel('operator'))
        self.assertIsNone(execution.cancel('operator'))
        body.ready = True
        result = execution.cancel('operator')
        self.assertEqual(result['failure']['code'], 'REMOTE_CANCELLED')
        self.assertTrue(result['release']['scheduler_released'])
        self.assertFalse((self.root / 'cancel-only/codex-check').exists())

    def test_malformed_smoke_and_observer_lists_cannot_crash_or_pass(self):
        before, after = self.root / 'before.png', self.root / 'after.png'
        before.write_bytes(b'local-image-fixture');after.write_bytes(b'local-image-fixture')
        evidence = [{'observation': {when: {'id': when, 'path': str(path), 'available': True}
                     for when, path in [('before', before), ('after', after)]}}]
        review = {'outcome': 'completed', 'session_id': 'fake-observed-session', 'smoke_review': {
            'verdict': 'pass', 'checks': {name: 'pass' for name in CHECKS},
            'observation_ids': ['before', 'after']}}
        cases = [([None], review), ({'observation': []}, review),
                 (evidence, {**review, 'smoke_review': []}),
                 (evidence, {**review, 'smoke_review': {**review['smoke_review'], 'checks': []}}),
                 (evidence, {**review, 'smoke_review': {**review['smoke_review'], 'observation_ids': [{}]}}),
                 (evidence, {**review, 'smoke_review': {**review['smoke_review'], 'verdict': []}})]
        for index, (raw, observer) in enumerate(cases):
            with self.subTest(case=index):
                execution = SmokeExecution(self.spec, self.root / str(index), time.time() + 30,
                    body_factory=lambda *_, raw=raw: Immediate({'outcome': 'completed', 'smoke_evidence': raw}),
                    reviewer_factory=lambda *_, observer=observer: Immediate(deepcopy(observer))).start()
                first = execution.poll()
                result = first if first is not None else execution.poll()
                self.assertEqual(result['outcome'], 'infra_error')
                self.assertNotEqual(result['smoke_review']['verdict'], 'pass')

    def test_watchdog_attaches_smoke_body_journal_and_stops_observer(self):
        run = self.root / 'run'
        config = {'id': 'lifecycle-fixture', 'deadline': utc(time.time() + 90),
                  'limits': {'max_workers': 1, 'max_gpus': 1, 'max_gpu_hours': 1},
                  'search': {'enabled': False}}
        initialize(run, config)
        store = Store(run)
        task_id = store.enqueue('smoke', self.spec)
        task = store.claim('old-owner', config['limits'], time.time() + 60)
        directory = run / 'attempts' / task['attempt_id']
        (directory / 'body').mkdir(parents=True)
        (directory / 'job.json').write_text(json.dumps(self.spec))
        (directory / 'body/scheduler.json').write_text(json.dumps({'job_id': 123, 'state': 'RUNNING'}))
        observer_identity = {'pid': 234, 'smoke_phase': 'codex_check'}
        store.heartbeat(task_id, 'old-owner', observer_identity)
        store.close()
        config['deadline'] = utc(time.time() - 1)
        (run / 'evolution.json').write_text(json.dumps(config))
        attached, cancelled = [], []

        class AttachedRemote:
            def __init__(self, spec, workdir, deadline):
                attached.append((spec, Path(workdir), deadline))
                self.identity = {'kind': 'mdak', 'job_id': 123}

            def start(self):
                return self

            def cancel(self, reason):
                cancelled.append(reason)

            def poll(self):
                return {'outcome': 'infra_error', 'failure': {
                    'code': 'REMOTE_CANCELLED', 'message': 'deadline'},
                    'release': {'scheduler_released': True},
                    'scheduler': {'job_id': 123, 'state': 'STOPPED'}}

        with patch('tools.self_evolution.scheduler.MdAkExecution', AttachedRemote), \
                patch('tools.self_evolution.controller.terminate_owned', return_value=True) as terminate, \
                patch('tools.self_evolution.smoke.SmokeExecution.start', side_effect=AssertionError('No observer from watchdog')):
            self.assertTrue(watchdog(run))
        self.assertEqual(len(attached), 1)
        self.assertEqual(attached[0][1], directory / 'body')
        self.assertEqual(attached[0][0]['timeout_seconds'], 5)
        self.assertEqual(cancelled, ['deadline'])
        terminate.assert_called_once_with(observer_identity)
        final = Store(run)
        self.addCleanup(final.close)
        self.assertTrue(final.task(task_id)['result']['release']['scheduler_released'])
        self.assertNotEqual(final.task(task_id)['state'], 'done')


if __name__ == '__main__':
    unittest.main()
