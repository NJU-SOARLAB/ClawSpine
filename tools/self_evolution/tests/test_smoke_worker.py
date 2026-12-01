"""Local smoke observation/result transport tests; no models or GPUs."""
import base64
import json
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from self_evolution.worker import Execution, run_batch


class SmokeWorkerTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.observations = self.root / 'observations'
        self.observations.mkdir()
        self.image = self.observations / 'rgb.png'
        self.image.write_bytes(base64.b64decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='))

    def tearDown(self):
        self.temporary.cleanup()

    def wait(self, execution):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            result = execution.poll()
            if result is not None:
                return result
            time.sleep(.01)
        execution.cancel('test_deadline')
        self.fail('local worker did not finish')

    def test_read_only_observer_receives_images_and_cli_writes_final_json(self):
        fake = self.root / 'fake-codex'
        schema = self.observations / 'review.schema.json'
        schema.write_text('{"type":"object"}')
        fake.write_text('#!' + sys.executable + '\n' + '''import json,pathlib,sys
args=sys.argv[1:]
assert args[:3]==['exec','-p','krill']
assert args[args.index('-m')+1]=='gpt-6-astra'
assert args[args.index('-s')+1]=='read-only'
assert '--add-dir' not in args
assert args.count('--image')==2
for index,item in enumerate(args):
    if item=='--image':
        assert pathlib.Path(args[index+1]).is_file()
assert pathlib.Path(args[args.index('--output-schema')+1]).is_file()
prompt=sys.stdin.read()
assert 'final response, a JSON object only' in prompt
assert 'do not use tools to write a result file' in prompt
assert 'Write your machine-readable result to' not in prompt
pathlib.Path(args[args.index('--output-last-message')+1]).write_text(json.dumps({
    'outcome':'completed', 'review':{'usable':True}}))
print(json.dumps({'type':'thread.started','thread_id':'observed-review-sid'}))
print(json.dumps({'type':'turn.completed','usage':{
    'input_tokens':70,'output_tokens':12,'cached_input_tokens':10}}))
''')
        fake.chmod(0o700)
        execution = Execution({
            'kind': 'codex', 'codex_binary': str(fake), 'prompt': 'Observe these real image files.',
            'image_paths': ['rgb.png', str(self.image)], 'final_response_file': True,
            'output_schema': 'review.schema.json', 'sandbox': 'read-only',
            'cwd': str(self.observations), 'timeout_seconds': 120, 'token_budget': 8000,
        }, self.root / 'attempt').start()
        result = self.wait(execution)
        self.assertEqual(result['outcome'], 'completed')
        self.assertTrue(result['review']['usable'])
        self.assertEqual(result['execution_model'], {
            'provider': 'krill', 'model': 'gpt-6-astra', 'reasoning_effort': 'high',
            'binding_source': 'launch_configuration', 'session_id': 'observed-review-sid',
            'session_id_source': 'codex_thread_started',
        })
        self.assertEqual(result['usage'][0]['input_tokens'], 70)
        self.assertEqual(result['usage'][0]['output_tokens'], 12)
        self.assertEqual(result['session_id'], 'observed-review-sid')
        self.assertTrue(result['release']['process_group_released'])

    def test_missing_nonlocal_and_excess_images_fail_before_process_start(self):
        cases = [str(self.image), [str(self.image)] * 5, ['https://example.invalid/rgb.png'],
                 ['missing.png'], [str(self.observations)], [None]]
        for number, image_paths in enumerate(cases):
            with self.subTest(image_paths=image_paths):
                execution = Execution({'kind': 'codex', 'prompt': 'Observe only',
                    'image_paths': image_paths, 'cwd': str(self.observations)},
                    self.root / str(number)).start()
                self.assertEqual(execution.poll()['failure']['code'], 'PROCESS_START_FAILED')
                self.assertIsNone(execution.process)

    def test_batch_preserves_each_smoke_evidence_and_usage_in_durable_result(self):
        evidence = {'model': 'tested-model', 'observation': {'image': str(self.image)},
                    'tools': ['observe', 'turn', 'stop']}
        adapter = SimpleNamespace(prepare=lambda: None, close=lambda: {'released': True},
            run=lambda task, directory: {'outcome': 'completed', 'smoke_evidence': evidence,
                                        'usage': [{'model': 'tested-model', 'input_tokens': 3}]})
        with patch('self_evolution.worker.importlib.import_module',
                   return_value=SimpleNamespace(create=lambda _: adapter)):
            result = run_batch({'adapter': 'fake:create', 'tasks': [{'id': 'tiny'}]}, self.root / 'batch')
        self.assertEqual(result['smoke_evidence'], [evidence])
        self.assertEqual(result['usage'][0]['input_tokens'], 3)
        self.assertEqual(result['evaluations'], [])
        self.assertEqual(json.loads((self.root / 'batch/batch-result.json').read_text())['smoke_evidence'], [evidence])

    def test_normal_batch_has_no_smoke_evidence_and_task_failure_stays_failure(self):
        adapter = SimpleNamespace(prepare=lambda: None, close=lambda: {'released': True},
            run=lambda *_: {'outcome': 'task_failure',
                           'failure': {'code': 'NO_ACTION', 'message': 'No motion executed'}})
        with patch('self_evolution.worker.importlib.import_module',
                   return_value=SimpleNamespace(create=lambda _: adapter)):
            result = run_batch({'adapter': 'fake:create', 'tasks': [{'id': 'tiny'}]}, self.root / 'batch')
        self.assertEqual(result['outcome'], 'task_failure')
        self.assertNotIn('smoke_evidence', result)

    def test_deadline_after_task_failure_is_infra_error_and_preserves_first_error(self):
        adapter = SimpleNamespace(prepare=lambda: None, close=lambda: {'released': True},
            run=lambda *_: {'outcome': 'task_failure',
                           'failure': {'code': 'NO_ACTION', 'message': 'Original action failed'}})
        with patch('self_evolution.worker.time.time', side_effect=[100, 200]), \
                patch('self_evolution.worker.importlib.import_module',
                      return_value=SimpleNamespace(create=lambda _: adapter)):
            result = run_batch({'adapter': 'fake:create', 'tasks': [{'id': 'first'}, {'id': 'second'}]},
                               self.root / 'batch', deadline_epoch=150)
        self.assertEqual(result['outcome'], 'infra_error')
        self.assertEqual(result['failure']['code'], 'DEADLINE_EXCEEDED')
        self.assertEqual(result['first_error']['code'], 'NO_ACTION')
        self.assertEqual(len(result['episodes']), 1)


if __name__ == '__main__':
    unittest.main()
