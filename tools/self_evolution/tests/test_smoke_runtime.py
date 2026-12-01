"""Native receipt admission regressions; local fixtures, no models or simulator."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest

from tools.self_evolution.habitat_adapter import collect_native
from tools.self_evolution.native_adapter import NativeAdapter
from tools.self_evolution.smoke import (
    RUNTIME_CONTRACT, RUNTIME_INSTRUCTION, SmokeExecution, ensure_task, passed, runtime_identity,
)


class Immediate:
    identity = {}
    def __init__(self, result):self.result = result
    def start(self):return self
    def poll(self):return self.result
    def cancel(self, _reason):return self.result


class RuntimeSmokeTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory();self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.spec = {'kind': 'mdak', 'batch': {'config': {}}, 'scope': 'room/tested-model',
            'model': 'tested-model', 'units': [{'episode_id': 'public-one', 'instruction': RUNTIME_INSTRUCTION}],
            'smoke_candidate_id': 'B0', 'smoke_review_contract': RUNTIME_CONTRACT,
            'algorithm_binding': {'artifact_sha256': 'artifact-hash'},
            'smoke_body_seconds': 30, 'smoke_review_seconds': 0,
            'integration_smoke': {'enabled': True, 'max_actions': 2, 'max_model_calls': 8, 'require_memory': False}}
        live = self.root / 'live';live.mkdir()
        receipt = {'candidate_id': 'B0', 'model': 'tested-model', 'session_id': 'native-session',
            'status': 'model_incomplete', 'admitted': True, 'released': True,
            'inputs_unchanged': True, 'model_binding_verified': True, 'prompt_wire_verified': True,
            'candidate_manifest': {'sha256': 'artifact-hash', 'files': {'plugin.mjs': 'plugin-hash'},
                'plugins': [{'id': 'candidate-plugin', 'entry': 'plugin.mjs'}]},
            'module_loads': [{'id': 'candidate-plugin', 'sha256': 'plugin-hash', 'event': 'loaded'}],
            'wire': [{'http_status': 200, 'requested_model': 'tested-model', 'response_model': 'tested-model',
                      'candidate_instructions_present': True}]}
        (live / 'receipt.private.json').write_text(json.dumps(receipt))
        binding = {'candidate_id': 'B0', 'model': 'tested-model', 'split': 'smoke',
                   'episode_id': 'public-one', 'artifact': str(self.root / 'candidate')}
        episode = self.root / 'episode'
        native = collect_native({'unit_id': 'public-one', 'model': 'tested-model', 'binding': binding}, live, episode)
        measured = {'outcome': 'completed', 'integration_evidence': {'evaluation': {
            **{key: binding[key] for key in ('episode_id', 'model', 'split')},
            'status': 'measured', 'receipt_id': str(episode / 'native-evidence/receipt.private.json'),
            'valid': True, 'success': False}}}
        self.body = NativeAdapter._with_smoke_evidence(SimpleNamespace(smoke_limits=self.spec['integration_smoke']),
            {'outcome': 'completed', 'usage': [{'id': 'native:0', 'input_tokens': 4}],
             'release': {'scheduler_released': True, 'child': {'adapter_closed': True, 'native_processes_released': True}}},
            binding, episode, native, measured)

    def run_smoke(self, name, body):
        calls = []
        def body_factory(*_):calls.append('body');return Immediate(body)
        def no_reviewer(*_):self.fail('Deterministic admission must never call a paid semantic reviewer')
        execution = SmokeExecution(self.spec, self.root / name, body_factory=body_factory, reviewer_factory=no_reviewer)
        execution.start();result = execution.poll()
        self.assertIsNotNone(result)
        self.assertEqual(calls, ['body'])
        self.assertEqual(result['evaluations'], [])
        self.assertNotIn('reviewer', result['smoke_review'])
        self.assertFalse((self.root / name / 'codex-check').exists())
        return result

    def test_algorithm_failures_are_diagnostic_and_resume_does_not_rerun(self):
        for name in ('no_tools_no_motion_no_memory_no_stop', 'wrong_memory_and_tool_arguments', 'early_stop', 'task_limit'):
            with self.subTest(case=name):
                body = deepcopy(self.body);evidence = body['smoke_evidence']
                body.update(outcome='task_failure', failure={'code': 'ACTOR_ENDED_WITHOUT_STOP', 'message': 'Normal turn ended'})
                if name == 'wrong_memory_and_tool_arguments':
                    evidence['memory'].update(status='image_roundtrip', stored_observation_ids=['public-one:0', 'public-one:1'],
                                              retrieved_observation_ids=['public-one:1'])
                    evidence['model']['description'] = 'Incorrect description of the initial view.'
                    evidence['tools']['calls'] = [{'name': 'navigation_act', 'status': 'error', 'result_text': 'Invalid arguments'}]
                elif name == 'early_stop':
                    evidence['runtime'].update(status='completed', actor_stop_calls=1)
                elif name == 'task_limit':
                    evidence['runtime']['status'] = 'timeout'
                result = self.run_smoke(name, body)
                self.assertTrue(passed(result), result)
                self.assertEqual(result['smoke_review']['diagnostics']['body_failure'], body['failure'])
                self.assertEqual(result['usage'], body['usage'])
                self.assertEqual(json.loads((self.root / name / 'body-result.json').read_text()), body)
                resumed = SmokeExecution(self.spec, self.root / name,
                    body_factory=lambda *_: self.fail('Saved execution must not rerun body'),
                    reviewer_factory=lambda *_: self.fail('No reviewer on restart')).start().poll()
                self.assertEqual(resumed, result)

    def test_transport_loading_binding_evaluator_and_release_failures_block(self):
        for name in ('binding', 'plugin_not_loaded', 'model_not_reached', 'invalid_evaluator', 'unreleased', 'infra_failure', 'external_blocked', 'missing_receipt', 'missing_evaluator_receipt'):
            with self.subTest(case=name):
                body = deepcopy(self.body);evidence = body['smoke_evidence']
                if name == 'binding':evidence['runtime']['model'] = 'different-model'
                elif name == 'plugin_not_loaded':evidence['runtime']['module_loads'] = []
                elif name == 'model_not_reached':evidence['runtime']['model_response_count'] = 0
                elif name == 'invalid_evaluator':evidence['evaluation']['valid'] = False
                elif name == 'unreleased':body['release']['child']['native_processes_released'] = False
                elif name == 'missing_receipt':evidence['runtime']['receipt_id'] = str(self.root / 'missing')
                elif name == 'missing_evaluator_receipt':evidence['evaluation']['receipt_id'] = str(self.root / 'missing-evaluator')
                elif name == 'external_blocked':
                    body.update(outcome='external_blocked', failure={'code': 'PROVIDER_BLOCKED', 'message': 'Terminal provider fault after an earlier successful response'})
                    body['first_error'] = body['failure']
                else:
                    body.update(outcome='infra_error', failure={'code': 'NATIVE_STARTUP_ERROR', 'message': 'Actual launch fault'})
                    body['first_error'] = body['failure']
                result = self.run_smoke(name, body)
                self.assertFalse(passed(result))
                self.assertEqual(result['outcome'], 'external_blocked' if name == 'external_blocked' else 'infra_error')
                if name in {'infra_failure', 'external_blocked'}:
                    self.assertEqual(result['smoke_review']['checks']['native_execution'], 'fail')
                    self.assertEqual(result['first_error'], body['first_error'])
                    self.assertEqual(result['failure'], body['failure'])

    def test_new_contract_is_opt_in_versioned_small_and_memory_optional(self):
        captured = []
        store = SimpleNamespace(enqueue=lambda kind, spec, **_: captured.append(spec) or 'smoke-task')
        settings = {'episodes': [{'episode_id': 'public-one'}], 'smoke': {'contract': RUNTIME_CONTRACT, 'require_memory': True}}
        ensure_task(store, 'room/tested-model', 'B0', {'model': 'tested-model'}, settings)
        spec = captured[-1]
        self.assertEqual(spec['units'][0]['instruction'], RUNTIME_INSTRUCTION)
        self.assertEqual(spec['smoke_review_seconds'], 0)
        self.assertEqual(spec['integration_smoke']['max_model_calls'], 8)
        self.assertFalse(spec['integration_smoke']['require_memory'])
        legacy = {**spec, 'smoke_review_contract': 'actor-task-v2'}
        self.assertNotEqual(runtime_identity('room/tested-model', spec), runtime_identity('room/tested-model', legacy))
        legacy_result = {'outcome': 'completed', 'smoke_review': {'contract': 'actor-task-v2', 'verdict': 'pass',
            'checker': 'native_receipts', 'checks': {}}}
        self.assertFalse(passed(legacy_result))

    def test_explicit_cancellation_never_admits_or_starts_a_reviewer(self):
        execution = SmokeExecution(self.spec, self.root / 'cancel', body_factory=lambda *_: Immediate(self.body),
            reviewer_factory=lambda *_: self.fail('Cancellation cannot launch a reviewer'))
        execution.start();result = execution.cancel('User stopped the campaign')
        self.assertEqual(result['outcome'], 'cancelled')
        self.assertFalse(passed(result))
        self.assertEqual(result['failure']['code'], 'SMOKE_CANCELLED')
        self.assertTrue(result['release']['scheduler_released'])


if __name__ == '__main__':unittest.main()
