import base64
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import time
import unittest

from tools.self_evolution.__main__ import main
from tools.self_evolution.controller import Controller, initialize
from tools.self_evolution.project import publish
from tools.self_evolution.smoke import CHECKS, INSTRUCTION, REVIEW_CONTRACT, SmokeExecution, passed
from tools.self_evolution.store import utc

PNG = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==')


class Immediate:
    def __init__(self, result, spec=None):self.result = result;self.identity = {};self.spec = spec
    def start(self):return self
    def poll(self):return self.result
    def cancel(self, reason):return self.result


def body_result(directory):
    directory.mkdir(parents=True, exist_ok=True)
    for when in ['before', 'after']:(directory / (when + '.png')).write_bytes(PNG)
    return {'outcome': 'completed', 'smoke_evidence': [{
        'observation': {when: {'id': when, 'path': str(directory / (when + '.png')), 'available': True} for when in ['before', 'after']},
        'model': {'id': 'qwen', 'description': 'synthetic fixture only'},
        'action': {'count': 1, 'status': 'executed'}, 'stop': {'status': 'stopped'}}],
        'usage': [{'provider': 'synthetic-actor', 'model': 'qwen', 'input_tokens': 3, 'output_tokens': 2}],
        'release': {'body_released': True}, 'evaluations': []}


def review_result(verdict='pass'):
    return {'outcome': 'completed', 'session_id': 'synthetic-codex-session',
            'smoke_review': {'verdict': verdict, 'summary': 'CPU fixture; no real model inspection',
                             'checks': {k: 'pass' for k in CHECKS}, 'observation_ids': ['before', 'after']},
            'usage': [{'provider': 'synthetic-codex', 'model': 'fixture', 'input_tokens': 5, 'output_tokens': 1}]}


class SmokeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory();self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'run'
        self.cfg = {'id': 'smoke-fixture', 'deadline': utc(time.time() + 300),
            'limits': {'max_workers': 2, 'max_gpus': 0, 'max_gpu_hours': 0},
            'search': {'enabled': True, 'scopes': {'room/qwen': {'model': 'qwen', 'benchmark': 'Room',
                'episodes': [{'episode_id': 'dev-one', 'instruction': 'Go to table'}],
                'executor': {'argv': ['synthetic'], 'timeout_seconds': 10, 'gpus': 0},
                'max_expansions': 0, 'smoke': {'timeout_seconds': 5, 'review_seconds': 5},
                'selection': {'baseline_id': 'seed', 'episodes': [{'episode_id': 'selection'}]}}}}}
        initialize(self.root, self.cfg)
        self.c = Controller(self.root);self.addCleanup(self.c.close)
        src = Path(self.tmp.name) / 'src';src.mkdir();(src / 'prompt.md').write_text('fixture')
        self.c.store.add_candidate('seed', src, scope='room/qwen')

    def evalspec(self, episode='one', split='dev'):
        return {'argv': ['synthetic'], 'timeout_seconds': 10, 'gpus': 0, 'model': 'qwen', 'split': split, 'units': [{'episode_id': episode}]}

    def claim(self):return self.c.store.claim(self.c.owner, self.cfg['limits'], time.time() + 100)

    def composite(self, spec, directory, verdict='pass', body=None):
        calls = []
        def reviewer(s, p, d):
            calls.append(s)
            result = review_result(verdict)
            if spec.get('smoke_review_contract') == REVIEW_CONTRACT:
                result['smoke_review']['checks']['actor_task'] = 'pass'
                result['smoke_review']['actor_task_evidence'] = 'Synthetic fixture only; not a real actor compliance measurement.'
            return Immediate(result, s)
        obj = SmokeExecution(spec, directory, time.time() + 60,
            body_factory=lambda s, p, d: Immediate(body if body is not None else body_result(p)), reviewer_factory=reviewer)
        return obj, calls

    def test_actor_task_contract_blocks_incomplete_actor(self):
        self.c.selection();task = self.claim()
        self.assertEqual(task['spec']['smoke_review_contract'], REVIEW_CONTRACT)
        for case, actor_check, detail, expected in [
            ('missing_check', None, None, 'uncertain'),
            ('explicit_omission', 'fail', 'Actor said only Turn completed; no requested visible change.', 'fail'),
            ('missing_evidence', 'pass', None, 'uncertain'),
            ('documented_compliance', 'pass', 'CPU fixture: actor described a feature shifting right in model.description.', 'pass'),
        ]:
            with self.subTest(case=case):
                spec = deepcopy(task['spec'])
                response = review_result()
                if actor_check:response['smoke_review']['checks']['actor_task'] = actor_check
                if detail:response['smoke_review']['actor_task_evidence'] = detail
                seen = []
                def reviewer(s, p, d):
                    seen.append(s);return Immediate(response)
                obj = SmokeExecution(spec, self.root / case, time.time() + 60,
                    body_factory=lambda s, p, d: Immediate(body_result(p)), reviewer_factory=reviewer)
                obj.start();obj.poll();result = obj.poll()
                self.assertEqual(result['smoke_review']['verdict'], expected)
                self.assertEqual(bool(passed(result)), expected == 'pass')
                self.assertEqual(result['smoke_review']['contract'], REVIEW_CONTRACT)
                self.assertIn('所有scope使用同一口径', seen[0]['prompt'])
                self.assertIn('"actor_task":"pass|fail|uncertain"', seen[0]['prompt'])
                if actor_check == 'fail':
                    self.assertEqual(result['failure']['failure_domain'], 'actor_completeness')

    def test_manual_and_automatic_evaluations_share_smoke_dependency(self):
        first = self.c.store.enqueue('evaluate', self.evalspec(), scope='room/qwen', candidate_id='seed')
        second = self.c.store.enqueue('evaluate', self.evalspec('selection', 'selection'), scope='room/qwen', candidate_id='seed')
        smoke = [t for t in self.c.store.tasks() if t['kind'] == 'smoke']
        self.assertEqual(len(smoke), 1)
        self.assertEqual(self.c.store.task(first)['dependencies'], [smoke[0]['id']])
        self.assertEqual(self.c.store.task(second)['dependencies'], [smoke[0]['id']])
        claimed = self.claim();self.assertEqual(claimed['kind'], 'smoke')
        self.assertIsNone(self.claim())
        obj, calls = self.composite(claimed['spec'], self.root / 'attempts' / claimed['attempt_id'])
        obj.start();self.assertIsNone(obj.poll())
        self.assertEqual(obj.identity['smoke_phase'], 'codex_check')
        self.assertEqual(calls[0]['sandbox'], 'read-only');self.assertEqual(len(calls[0]['image_paths']), 2)
        self.c.store.finish(claimed['id'], claimed['attempt_id'], obj.poll())
        self.assertEqual(self.claim()['kind'], 'evaluate')
        self.assertFalse(self.c.store.evaluations())

    def test_explicit_smoke_key_and_auto_dependency_share_same_check(self):
        spec = self.evalspec()
        spec.update(units=[{'episode_id': 'dev-one', 'instruction': INSTRUCTION}], split='smoke',
            scope='room/qwen', benchmark='Room', integration_smoke={
                'enabled': True, 'max_actions': 2, 'max_model_calls': 4, 'require_memory': True},
            timeout_seconds=10, smoke_body_seconds=5, smoke_review_seconds=5,
            smoke_review_contract=REVIEW_CONTRACT)
        manual = self.c.store.enqueue('smoke', spec, scope='room/qwen', candidate_id='seed',
                                      dedupe_key='operator-chosen-smoke-key')
        evaluation = self.c.store.enqueue('evaluate', self.evalspec(), scope='room/qwen', candidate_id='seed',
                                          dependencies=[manual])
        self.assertEqual(self.c.store.task(evaluation)['dependencies'], [manual])
        self.assertEqual(len([t for t in self.c.store.tasks() if t['kind'] == 'smoke']), 1)
        delayed = {**spec, 'timeout_seconds': 30, 'smoke_body_seconds': 20}
        self.assertEqual(self.c.store.enqueue('smoke', delayed, scope='room/qwen', candidate_id='seed',
                                             dedupe_key='second-request'), manual)
        legacy = {k: v for k, v in spec.items() if k != 'smoke_review_contract'}
        self.assertNotEqual(self.c.store.enqueue('smoke', legacy, scope='room/qwen', candidate_id='seed'), manual)

    def test_provider_review_failure_keeps_body_and_never_retries_composite(self):
        self.c.selection();task = self.claim()
        issue = {'code': 'CODEX_POLICY_BLOCK', 'message': 'Provider refused request',
                 'provider_code': 'cyber_policy', 'retryable': False, 'requires_external_resolution': True}
        observer = {'outcome': 'external_blocked', 'failure': issue, 'terminal_error': issue,
                    'first_error': {'code': 'STDERR_ERROR', 'message': 'catalog warning'}, 'session_id': 'blocked-review'}
        directory = self.root / 'attempts' / task['attempt_id']
        counts = {'body': 0, 'review': 0}
        def body(s, p, d):
            counts['body'] += 1;return Immediate(body_result(p))
        def reviewer(*_):
            counts['review'] += 1;return Immediate(observer)
        execution = SmokeExecution(task['spec'], directory, time.time()+60,
                                   body_factory=body, reviewer_factory=reviewer).start()
        execution.poll();result = execution.poll()
        self.assertEqual(result['outcome'], 'external_blocked')
        self.assertEqual(result['failure']['code'], 'CODEX_POLICY_BLOCK')
        self.assertEqual(result['failure']['failure_domain'], 'provider_policy')
        self.assertFalse(result['failure']['retryable'])
        self.assertEqual(result['terminal_error'], issue)
        self.assertTrue(result['release']['body_released'])
        self.assertEqual(result['first_error']['code'], 'STDERR_ERROR')
        self.c.store.finish(task['id'], task['attempt_id'], result)
        self.assertEqual(self.c.store.task(task['id'])['state'], 'waiting_external')
        self.assertIsNone(self.claim())
        recovered = SmokeExecution(task['spec'], directory, time.time()+60,
                                    body_factory=body, reviewer_factory=reviewer).start()
        self.assertEqual(recovered.poll(), result)
        self.assertEqual(counts, {'body': 1, 'review': 1})

    def test_retryable_reviewer_transport_failure_does_not_repeat_gpu_body(self):
        self.c.selection();task = self.claim()
        issue = {'code': 'CODEX_ERROR', 'message': 'stream disconnected', 'retryable': True}
        execution = SmokeExecution(task['spec'], self.root / 'review-transport', time.time()+60,
            body_factory=lambda s,p,d: Immediate(body_result(p)),
            reviewer_factory=lambda *_: Immediate({'outcome': 'infra_error', 'failure': issue})).start()
        execution.poll();result = execution.poll()
        self.assertEqual(result['failure']['code'], 'CODEX_ERROR')
        self.assertFalse(result['failure']['retryable'])
        self.assertTrue(result['observer_failure']['retryable'])
        self.assertEqual(result['review_retry']['scope'], 'review_only')

    def test_actor_or_benchmark_pass_does_not_open_baseline(self):
        self.c.selection();task = self.claim()
        self.c.store.finish(task['id'], task['attempt_id'], {'outcome': 'completed', 'success': True})
        self.assertEqual(self.c.store.task(task['id'])['state'], 'unavailable')
        self.assertIsNone(self.claim())

    def test_failed_codex_check_blocks_only_its_scope(self):
        self.c.selection();task = self.claim()
        obj, _ = self.composite(task['spec'], self.root / 'attempts' / task['attempt_id'], 'fail')
        obj.start();obj.poll();result = obj.poll();self.c.store.finish(task['id'], task['attempt_id'], result)
        other = self.c.store.enqueue('smoke', {'argv': ['synthetic'], 'timeout_seconds': 5}, scope='another-room')
        self.assertEqual(self.claim()['id'], other)
        data = publish(self.c.store, self.cfg)
        self.assertEqual(data['smoke_checks'][0]['state'], 'failed')
        self.assertTrue(data['smoke_checks'][0]['blocks_baseline'])
        self.assertFalse(self.c.store.evaluations())
        self.assertEqual(sum(x['input_tokens'] for x in data['usage']), 8)

    def test_missing_images_cannot_turn_codex_prose_into_pass(self):
        self.c.selection();task = self.claim()
        obj, _ = self.composite(task['spec'], self.root / 'attempts' / task['attempt_id'], body={'outcome': 'completed'})
        obj.start();obj.poll();result = obj.poll()
        self.assertEqual(result['smoke_review']['verdict'], 'uncertain')
        self.assertEqual(result['outcome'], 'infra_error')

    def test_repaired_candidate_gets_fresh_smoke(self):
        self.c.selection();first = next(t for t in self.c.store.tasks() if t['kind'] == 'smoke')
        self.c.store.add_candidate('repaired', self.c.store.candidates()[0]['artifact'], scope='room/qwen', parent_id='seed')
        second = self.c.store.enqueue('evaluate', self.evalspec(), scope='room/qwen', candidate_id='repaired')
        self.assertNotEqual(self.c.store.task(second)['dependencies'], [first['id']])

    def test_prompt_only_child_reuses_pass_but_new_runtime_does_not(self):
        self.cfg['search']['scopes']['room/qwen']['smoke']['reuse_for_prompt_only'] = True
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        self.c.selection(); task = self.claim()
        obj, _ = self.composite(task['spec'], self.root / 'attempts' / task['attempt_id'])
        obj.start(); obj.poll(); self.c.store.finish(task['id'], task['attempt_id'], obj.poll())
        self.c.store.add_candidate('child', self.c.store.candidates()[0]['artifact'], scope='room/qwen', parent_id='seed')
        follow = self.c.store.enqueue('evaluate', self.evalspec('child-dev'), scope='room/qwen', candidate_id='child')
        self.assertEqual(self.c.store.task(follow)['dependencies'], [task['id']])
        changed = self.evalspec('changed-runtime'); changed['argv'] = ['different-runtime']
        other = self.c.store.enqueue('evaluate', changed, scope='room/qwen', candidate_id='child')
        self.assertNotEqual(self.c.store.task(other)['dependencies'], [task['id']])

    def test_dashboard_pending_and_codex_check_phase(self):
        data = publish(self.c.store, self.cfg);self.assertEqual(data['smoke_checks'][0]['state'], 'pending')
        self.c.selection();task = self.claim()
        self.c.store.heartbeat(task['id'], self.c.owner, {'smoke_phase': 'codex_check'})
        data = publish(self.c.store, self.cfg)
        self.assertEqual(data['stage']['id'], 'smoke')
        self.assertEqual(data['smoke_checks'][0]['state'], 'codex_check')

    def test_authorized_deadline_extension_reuses_smoke_but_actor_change_does_not(self):
        self.cfg['search']['scopes']['room/qwen']['smoke']['reuse_for_prompt_only'] = True
        (self.root / 'evolution.json').write_text(json.dumps(self.cfg))
        spec = self.evalspec()
        spec['batch'] = {'config': {'deadline_epoch': 100, 'wall_seconds': 90}}
        self.c.store.enqueue('evaluate', spec, scope='room/qwen', candidate_id='seed')
        task = self.claim()
        obj, _ = self.composite(task['spec'], self.root / 'attempts' / task['attempt_id'])
        obj.start();obj.poll();self.c.store.finish(task['id'], task['attempt_id'], obj.poll())
        spec['batch']['config']['deadline_epoch'] = 200
        follow = self.c.store.enqueue('evaluate', spec, scope='room/qwen', candidate_id='seed')
        self.assertEqual(self.c.store.task(follow)['dependencies'], [task['id']])
        spec['batch']['config']['wall_seconds'] = 180
        changed = self.c.store.enqueue('evaluate', spec, scope='room/qwen', candidate_id='seed')
        self.assertNotEqual(self.c.store.task(changed)['dependencies'], [task['id']])

    def test_completed_review_is_recovered_without_second_model_call(self):
        self.c.selection();task = self.claim();directory = self.root / 'attempts' / task['attempt_id']
        obj, calls = self.composite(task['spec'], directory);obj.start();obj.poll();result = obj.poll()
        recovered = SmokeExecution(task['spec'], directory, time.time() + 60,
            reviewer_factory=lambda *_: self.fail('Must not call model twice')).start()
        self.assertEqual(recovered.poll(), result)

    def test_interrupted_codex_check_is_uncertain_not_blind_retry(self):
        self.c.selection();task = self.claim();directory = self.root / 'attempts' / task['attempt_id'];directory.mkdir(parents=True)
        (directory / 'body-result.json').write_text(json.dumps(body_result(directory / 'body')))
        (directory / 'codex-check').mkdir()
        recovered = SmokeExecution(task['spec'], directory, time.time() + 60,
            reviewer_factory=lambda *_: self.fail('Must not silently rerun')).start()
        result = recovered.poll()
        self.assertEqual(result['smoke_review']['verdict'], 'uncertain')
        self.assertEqual(result['failure']['code'], 'SMOKE_CHECK_INTERRUPTED')
        self.assertFalse(result['failure']['retryable'])
        self.assertEqual(result['review_retry']['scope'], 'review_only')
        self.c.store.finish(task['id'], task['attempt_id'], result)
        self.assertEqual(self.c.store.task(task['id'])['state'], 'unavailable')
        self.assertIsNone(self.claim())

    def test_cli_enqueue_cannot_bypass_smoke(self):
        spec = self.root / 'spec.json';spec.write_text(json.dumps(self.evalspec()))
        main(['--root', str(self.root), 'enqueue', '--kind', 'evaluate', '--spec', str(spec), '--scope', 'room/qwen', '--candidate', 'seed'])
        self.assertEqual(self.claim()['kind'], 'smoke')


if __name__ == '__main__':unittest.main()
