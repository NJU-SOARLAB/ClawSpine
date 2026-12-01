import json
import os
import subprocess
from pathlib import Path
import sys
from types import SimpleNamespace

import unittest
import tempfile
from unittest.mock import patch

from tools.self_evolution.habitat_adapter import HabitatAdapter, binding, collect_native, evaluate, verify_trial, renderer_failure
from tools.self_evolution.native_adapter import NativeAdapter

HABITAT = Path(__file__).resolve().parents[3] / 'playground/benchmark/navigation/habitat'
sys.path.insert(0, str(HABITAT))
from backend import EpisodeBridge, BridgeError


def fixture_config(tmp_path, split='dev'):
    candidate = tmp_path / 'candidate'; candidate.mkdir()
    (candidate / 'prompt.md').write_text('Observe, navigate and stop.')
    prepared = tmp_path / 'unit.json'; prepared.write_text(json.dumps({'suite': 'r2r_ce', 'episode': {'episode_id': '1'}}))
    protocol = tmp_path / 'protocol.json'; protocol.write_text(json.dumps({'max_primitive_steps': 500}))
    env = tmp_path / 'env.json'; env.write_text(json.dumps({'unit_path': str(prepared), 'unit_sha256': binding(prepared)['sha256'],
             'protocol_path': str(protocol), 'protocol_file_sha256': binding(protocol)['sha256']}))
    index = tmp_path / 'index.json'; index.write_text(json.dumps({'units': {'unit1': {'env_factory': 'sim_env:make_env', 'env_config': binding(env)}}}))
    return {'workdir': str(tmp_path / 'batch'), 'artifact': str(candidate), 'candidate_id': 'fresh', 'model': 'qwen3.8-flash',
            'split': split, 'runtime_index': str(index), 'integration_smoke': {'enabled': True}}


class HabitatAdapterTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.tmp_path = Path(directory.name)

    def test_direct_script_preserves_startup_failure_receipt(self):
        adapter = HabitatAdapter(fixture_config(self.tmp_path))
        episode = self.tmp_path / 'episode'
        trial = adapter.freeze({'episode_id': 'unit1', 'instruction': 'Observe.'}, episode)
        public = self.tmp_path / 'public.json'
        public.write_text(json.dumps({**trial['binding'], 'instruction': trial['public_instruction']}))
        # Stand in for the bridge process; no simulator or model is started.
        bridge = self.tmp_path / 'fake-node'
        bridge.write_text(f'#!{sys.executable}\n' + '''import json, pathlib, sys
live = pathlib.Path(sys.argv[3])
live.mkdir(parents=True)
(live / 'process-0.private.log').write_text('RuntimeError: synthetic startup failure\\n')
(live / 'receipt.private.json').write_text(json.dumps({
    'status': 'infra_failure', 'error': 'PRIVATE_SERVICE_START_FAILED', 'wire': []}))
''')
        bridge.chmod(0o700)
        result_path = self.tmp_path / 'result.json'
        env = {**os.environ, 'PUBLIC_NODE': str(bridge), 'SELF_EVOLUTION_RESULT_FILE': str(result_path)}
        env.pop('PYTHONPATH', None)
        script = Path(__file__).resolve().parents[1] / 'habitat_adapter.py'
        process = subprocess.run([sys.executable, str(script), 'run', str(public),
                                  str(episode / 'trial.private.json'), str(episode)],
                                 cwd=self.tmp_path, env=env, capture_output=True, text=True, timeout=20)
        self.assertEqual(process.returncode, 1, process.stderr)
        self.assertTrue(result_path.is_file(), process.stderr)
        result = json.loads(result_path.read_text())
        self.assertEqual(result['failure']['code'], 'NATIVE_STARTUP_ERROR')
        self.assertEqual(result['first_error']['message'], 'RuntimeError: synthetic startup failure')
        self.assertEqual(result['evaluations'], [])
        self.assertEqual(result['usage'], [])
        self.assertNotIn('Traceback', process.stderr)
        self.assertFalse(Path(json.loads((episode / 'live-location.json').read_text())['path']).exists())

    def test_renderer_failure_preserves_measured_gpu_without_claiming_defect(self):
        self.assertIsNone(renderer_failure(self.tmp_path))

        path = self.tmp_path / 'input-recovery.private.json'
        path.write_text(json.dumps({'status': 'UNRECOVERABLE', 'observation_sequence': 0,
            'attempts': [{'triage': {'status': 'UNKNOWN'},
                          'readback': {'gpu_identity': ['GPU-example, NVIDIA L20Z, 580'],
                                       'context': {'renderer': 'NVIDIA'}}}]}))
        result = renderer_failure(self.tmp_path)
        self.assertEqual(result['code'], 'SENSOR_REVIEW_REQUIRED')
        self.assertEqual(result['gpu_identity'][0].split(',')[0], 'GPU-example')
        self.assertFalse(result['hardware_defect_proven'])
        path.write_text(json.dumps({'status': 'recovered'}))
        self.assertIsNone(renderer_failure(self.tmp_path))

    def test_native_collection_keeps_unknown_sensor_review_with_controller(self):
        live = self.tmp_path / 'live'
        body = live / 'instance/body-private'
        body.mkdir(parents=True)
        (body / 'input-recovery.private.json').write_text(json.dumps({
            'status': 'UNRECOVERABLE', 'attempts': [{'triage': {'status': 'UNKNOWN'},
                'readback': {'gpu_identity': ['GPU-failed'], 'context': {'post_error': 0}}}]}))
        (live / 'receipt.private.json').write_text(json.dumps({
            'error': 'PRIVATE_SERVICE_START_FAILED', 'status': 'infra_failure', 'wire': []}))
        result = collect_native({'unit_id': 'u', 'model': 'qwen3.8-flash', 'binding': {}},
                                live, self.tmp_path / 'out')
        self.assertEqual(result['outcome'], 'infra_error')
        self.assertEqual(result['failure']['code'], 'SENSOR_REVIEW_REQUIRED')
        self.assertFalse(result['failure']['waiting_external'])
        self.assertTrue(result['failure']['action'])
        self.assertEqual(result['usage'], [])

    def test_terminal_error_survives_collection_and_local_limit_is_not_outage(self):
        live = self.tmp_path / 'live'; live.mkdir()
        for status, code, domain in [('infra_failure', 'RATE_LIMIT', 'provider_or_runtime'),
                                     ('model_incomplete', 'MODEL_CALL_LIMIT', 'task_limit')]:
            with self.subTest(code=code):
                (live / 'receipt.private.json').write_text(json.dumps({
                    'admitted': True, 'released': True, 'inputs_unchanged': True,
                    'model_binding_verified': True, 'prompt_wire_verified': True,
                    'status': status, 'wire': [], 'terminal_evidence': {
                        'status': status, 'code': code, 'domain': domain, 'message': '429 ' + code}}))
                result = collect_native({'unit_id': 'u', 'model': 'qwen3.8-flash', 'binding': {}},
                                        live, self.tmp_path / code)
                if status == 'infra_failure':
                    self.assertEqual(result['outcome'], 'infra_error')
                    self.assertEqual(result['failure']['code'], code)
                    self.assertEqual(result['first_error']['message'], '429 ' + code)
                    self.assertEqual(result['failure']['domain'], domain)
                else:
                    self.assertEqual(result['outcome'], 'completed')
                    self.assertIsNone(result['failure'])
                    # Completion of transport is not proof of actor STOP.
                    self.assertEqual(result['artifacts']['behavior_metrics']['stop_calls'], 0)
                self.assertEqual(result['evaluations'], [])
                self.assertTrue(result['release']['body_released'])

    def test_first_acquisition_exception_survives_socket_eof_and_cancellation(self):
        live = self.tmp_path / 'live';(live / 'instance').mkdir(parents=True)
        first = {'event':'input_acquisition_exception','stage':'sensor_readback','error_type':'RuntimeError',
                 'message':'readback unavailable','cancelled':False,'observation_sequence':164,'action':'TURN_RIGHT','acquisition':1}
        later = {**first,'stage':'recovery_sample','message':'secondary failure','observation_sequence':165}
        (live / 'instance/body-trace.private.jsonl').write_text('\n'.join(json.dumps(x) for x in [first,later])+'\n')
        receipt = {'status':'infra_failure','error':'HABITAT_INCOMPLETE_RESPONSE','wire':[],
                   'body_receipt':{'status':'input_acquisition_unrecoverable','input_acquisition_failure':first}}
        (live / 'receipt.private.json').write_text(json.dumps(receipt))
        trial = {'unit_id':'u','model':'qwen3.8-flash','binding':{}}
        result = collect_native(trial,live,self.tmp_path/'noncancel')
        self.assertEqual(result['failure']['code'],'INPUT_ACQUISITION_EXCEPTION')
        self.assertEqual(result['first_error']['message'],'RuntimeError: readback unavailable')
        self.assertEqual(result['failure']['observation_sequence'],164)
        self.assertEqual(result['failure']['stage'],'sensor_readback')
        self.assertFalse(result['failure']['hardware_defect_proven'])
        self.assertEqual(result['evaluations'],[])
        # With no trace, use the exact first exception carried by the body.
        (live / 'instance/body-trace.private.jsonl').unlink()
        cancelled = {**first,'error_type':'CancelledError','message':'','cancelled':True}
        receipt.update(status='cancelled',error='OUTER_STOP',body_receipt={
            'status':'cancelled','input_acquisition_failure':cancelled})
        (live / 'receipt.private.json').write_text(json.dumps(receipt))
        result = collect_native(trial,live,self.tmp_path/'cancelled')
        self.assertEqual(result['outcome'],'cancelled')
        self.assertEqual(result['failure']['domain'],'cancellation')
        self.assertEqual(result['failure']['code'],'INPUT_ACQUISITION_CANCELLED')

    def test_body_poll_timeout_keeps_disconnect_log_without_admitting_cleanup_metrics(self):
        live = self.tmp_path / 'live';live.mkdir()
        (live / 'process-0.private.log').write_text('BrokenPipeError: [Errno 32] Broken pipe\n')
        (live / 'receipt.private.json').write_text(json.dumps({
            'status':'infra_failure','admitted':True,'released':True,
            'inputs_unchanged':True,'model_binding_verified':True,'prompt_wire_verified':True,
            'wire':[],'failure_phase':'body_status_poll',
            'error':'HABITAT_RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED',
            'body_receipt':{'status':'native_trial_end','released':True,'metrics':{'success':0}}}))
        result=collect_native({'unit_id':'u','model':'deepseek-flash','binding':{}},live,self.tmp_path/'poll')
        self.assertEqual(result['outcome'],'infra_error')
        self.assertEqual(result['failure']['code'],'HABITAT_RPC_TIMEOUT_ACTION_MAY_HAVE_EXECUTED')
        self.assertEqual(result['failure']['stage'],'body_status_poll')
        self.assertEqual(result['native_log_failure']['code'],'NATIVE_STARTUP_ERROR')
        self.assertIn('BrokenPipeError',result['native_log_failure']['message'])
        self.assertEqual(result['evaluations'],[])

    def test_later_acquisition_cleanup_error_does_not_hide_prior_provider_error(self):
        live = self.tmp_path / 'live';live.mkdir()
        (live / 'receipt.private.json').write_text(json.dumps({'status':'infra_failure','wire':[],
            'terminal_evidence':{'code':'RATE_LIMIT','domain':'provider_or_runtime','message':'original provider error'},
            'body_receipt':{'input_acquisition_failure':{'stage':'sensor_readback','error_type':'RuntimeError',
                'message':'later cleanup error','cancelled':False,'observation_sequence':2}}}))
        result=collect_native({'unit_id':'u','model':'qwen3.8-flash','binding':{}},live,self.tmp_path/'prior')
        self.assertEqual(result['failure']['code'],'RATE_LIMIT')
        self.assertEqual(result['first_error']['message'],'original provider error')
        self.assertEqual(result['input_acquisition_failure']['message'],'later cleanup error')

    def test_freeze_rejects_changed_inputs_and_only_forwards_public_goal(self):
        tmp_path = self.tmp_path
        adapter = HabitatAdapter(fixture_config(tmp_path, 'smoke'))
        task = {'episode_id': 'unit1', 'instruction': 'Observe and turn once.', 'private_solution': 'SECRET'}
        episode = tmp_path / 'episode'
        trial = adapter.freeze(task, episode)
        assert trial['public_instruction'] == task['instruction']
        assert 'SECRET' not in json.dumps(trial)
        assert trial['integration_smoke']['max_actions'] == 2
        assert verify_trial(episode / 'trial.private.json')[0] == trial
        adapter.prompt.write_text('changed mid-trial')
        with self.assertRaisesRegex(ValueError, 'FROZEN_FILE_CHANGED'):
            verify_trial(episode / 'trial.private.json')

    def test_parallel_actor_and_deepseek_route_stay_in_frozen_trial(self):
        config = fixture_config(self.tmp_path)
        route = {'provider': 'deepseek-direct', 'baseURL': 'https://api.deepseek.com/v1',
                 'apiKeyEnv': 'DEEPSEEK_API_KEY'}
        config.update(model='deepseek-flash', actor_uid=61007, model_route=route)
        adapter = HabitatAdapter(config)
        episode = self.tmp_path / 'episode'
        trial = adapter.freeze({'episode_id': 'unit1'}, episode)
        self.assertEqual(trial['actor_uid'], 61007)
        self.assertEqual(trial['model_route'], route)
        self.assertEqual(verify_trial(episode / 'trial.private.json')[0], trial)

    def test_public_evidence_restore_keeps_deepseek_provider_and_cache_tokens(self):
        live = self.tmp_path / 'live'
        live.mkdir()
        (live / 'receipt.private.json').write_text(json.dumps({
            'model': 'deepseek-flash', 'provider': 'deepseek-direct', 'status': 'completed',
            'admitted': True, 'released': True, 'inputs_unchanged': True,
            'model_binding_verified': True, 'prompt_wire_verified': True,
            'wire': [{'usage': {'prompt_tokens': 100, 'completion_tokens': 8,
                                'prompt_cache_hit_tokens': 70}}]}))
        result = collect_native({'unit_id': 'u', 'model': 'deepseek-flash', 'binding': {}},
                                live, self.tmp_path / 'out')
        self.assertEqual(result['usage'][0]['provider'], 'deepseek-direct')
        self.assertEqual(result['usage'][0]['cached_input_tokens'], 70)


    def test_independent_metrics_and_smoke_exclusion(self):
        tmp_path = self.tmp_path
        adapter = HabitatAdapter(fixture_config(tmp_path))
        episode = tmp_path / 'episode'
        adapter.freeze({'episode_id': 'unit1', 'instruction': 'Find door.'}, episode)
        evidence = episode / 'native-evidence'; evidence.mkdir()
        path = evidence / 'receipt.private.json'
        path.write_text(json.dumps({'body_receipt': {'admitted': True, 'released': True, 'status': 'stopped',
                              'metrics': {'success': 0, 'spl': 0, 'distance_to_goal': 3, 'ndtw': .4, 'path_length': 1}}}))
        result = evaluate(episode / 'trial.private.json', episode)
        assert result['evaluations'][0]['success'] is False
        assert result['evaluations'][0]['valid'] is True
        # Missing measurements cannot become a synthetic zero.
        path.write_text(json.dumps({'body_receipt': {'admitted': True, 'released': True}}))
        with self.assertRaisesRegex(ValueError, 'METRICS_REQUIRED'):
            evaluate(episode / 'trial.private.json', episode)


    def test_motion_cap_preserves_stop_and_idempotency(self):
        class Env:
            current_episode = SimpleNamespace(episode_id='1', scene_id='scene')
            episode_over = False
            def reset(self):return {'rgb': 'frame', 'depth': 'depth'}
            def step(self, action):return self.reset()
            def close(self):pass
            def get_metrics(self):return {}
        contract = {'suite': 'r2r_ce', 'unit_id': 'u', 'episode_id': '1', 'scene_id': 'scene', 'protocol_sha256': 'sha',
                    'actions': ['STOP', 'TURN_LEFT'], 'max_steps': 500, 'wall_seconds': 120,
                    'observation_keys': ['rgb', 'depth'], 'max_motion_actions': 1}
        bridge = EpisodeBridge(Env(), contract, lambda k, v: v, lambda e: None)
        bridge.admit()
        action = {'invocation_id': 'first', 'action': 'TURN_LEFT'}
        first = bridge.request('act', action)
        assert bridge.request('act', action) == first
        with self.assertRaisesRegex(BridgeError, 'MOTION_BUDGET_EXHAUSTED'):
            bridge.request('act', {**action, 'invocation_id': 'second'})
        assert bridge.request('act', {'invocation_id': 'stop', 'action': 'STOP'})['terminal'] == 'stopped'


    def test_evidence_is_real_files_and_unknown_usage_stays_unknown(self):
        tmp_path = self.tmp_path
        live = tmp_path / 'live'; live.mkdir()
        incoming = live / 'instance/memory-private/incoming'; incoming.mkdir(parents=True)
        png = b'\x89PNG\r\n\x1a\nreal-test-fixture'
        for name in ['0-rgb.png', '1-rgb.png']:(incoming / name).write_bytes(png)
        sha = binding(incoming / '0-rgb.png')['sha256']
        (live / 'receipt.private.json').write_text(json.dumps({'model': 'qwen3.8-flash', 'session_id': 's', 'status': 'completed',
            'admitted': True, 'released': True, 'inputs_unchanged': True, 'model_binding_verified': True, 'prompt_wire_verified': True,
            'wire': [{'image_sha256s': [sha], 'usage': None}], 'body_receipt': {'status': 'stopped'}}))
        (live / 'instance/memory-private/gateway-queries.jsonl').write_text(json.dumps({'tool': 'search_views', 'image_sha256s': [sha]})+'\n')
        episode = tmp_path / 'episode'
        result = collect_native({'unit_id': 'u', 'model': 'qwen3.8-flash', 'binding': {}}, live, episode)
        assert result['usage'][0]['input_tokens'] is None
        assert result['integration_evidence']['memory']['status'] == 'image_roundtrip'
        assert Path(result['integration_evidence']['observation']['before']['path']).read_bytes() == png
        assert result['integration_evidence']['model']['observed_image_ids'] == ['u:0', 'u:1']


    def test_current_frame_recovery_runs_before_admission_and_after_motion(self):
        import types
        recovered = []
        module = types.ModuleType('input_recovery')
        def acquire(env, frame, contract, record, sequence, action):
            recovered.append((sequence, action));return frame
        module.acquire_current = acquire
        patched = patch.dict(sys.modules, {'input_recovery': module}); patched.start(); self.addCleanup(patched.stop)
        class Env:
            current_episode = SimpleNamespace(episode_id='1', scene_id='scene')
            episode_over = False
            def reset(self):return {'rgb': 'frame', 'depth': 'depth'}
            def step(self, action):return None if action == 'STOP' else self.reset()
            def close(self):pass
            def get_metrics(self):return {}
        contract = {'suite': 'r2r_ce', 'unit_id': 'u', 'episode_id': '1', 'scene_id': 'scene', 'protocol_sha256': 'sha',
                    'actions': ['STOP', 'TURN_LEFT'], 'max_steps': 500, 'wall_seconds': 120,
                    'observation_keys': ['rgb', 'depth'], 'input_acquisition': 'same-state-renderer-recovery-v2'}
        bridge = EpisodeBridge(Env(), contract, lambda k, v: v, lambda e: None)
        assert recovered == [(0, 'STARTUP')]
        bridge.admit()
        bridge.request('act', {'invocation_id': 'turn', 'action': 'TURN_LEFT'})
        stopped = bridge.request('act', {'invocation_id': 'stop', 'action': 'STOP'})
        assert recovered == [(0, 'STARTUP'), (1, 'TURN_LEFT')]
        assert stopped['terminal'] == 'stopped'
        assert stopped['observation_reacquired'] is False
        assert 'frames' not in stopped


    def test_memory_jpeg_provenance_maps_timestamp_without_hash_equivalence(self):
        tmp_path = self.tmp_path
        live = tmp_path / 'live'; memory = live / 'instance/memory-private'; memory.mkdir(parents=True)
        (memory / 'observations.jsonl').write_text(json.dumps({'observation_id': 'u:7', 'time_seconds': 2.5})+'\n')
        (memory / 'gateway-queries.jsonl').write_text(json.dumps({'tool': 'search_views', 'image_sha256s': ['jpeg-hash']})+'\n')
        result = {'packet': {'results': [{'frame_id': 'f0', 'time_seconds': 2.5, 'image_path': 'evidence/frames/f0.jpg'}]},
                  'snapshot_version': 1, 'image_delivery': [{'relative_path': 'evidence/frames/f0.jpg', 'scale': 1}]}
        events = [{'type': 'tool/call', 'seq': 3, 'data': {'name': 'search_views', 'callId': 'c', 'arguments': json.dumps({'query': 'Wooden stairs with pictures'})}},
                  {'type': 'tool/result', 'seq': 4, 'data': {'message': {'content': [{'type': 'tool-result', 'toolCallId': 'c', 'isError': False,
                      'content': [{'type': 'text', 'text': json.dumps(result)}]}]}}}]
        (live / 'native-follow.private.json').write_text(json.dumps({'records': [{'event': e} for e in events]}))
        (live / 'receipt.private.json').write_text(json.dumps({'wire': [{'image_sha256s': ['jpeg-hash']}]}))
        evidence = collect_native({'unit_id': 'u', 'model': 'qwen3.8-flash', 'binding': {}}, live, tmp_path / 'out')['integration_evidence']
        assert evidence['memory']['retrieved_observation_ids'] == ['u:7']
        assert 'Wooden stairs with pictures' in evidence['model']['description']
        assert 'not a final description' in evidence['model']['description']
        assert json.loads(evidence['memory']['description'])['source_png_hash_equivalence_claimed'] is False


    def test_object_crop_and_scene_context_provenance(self):
        live = self.tmp_path / 'live'; memory = live / 'instance/memory-private'; memory.mkdir(parents=True)
        (memory / 'observations.jsonl').write_text(json.dumps({'observation_id': 'u:9', 'time_seconds': 1.0000000001})+'\n')
        (memory / 'gateway-queries.jsonl').write_text(json.dumps({'tool': 'search_objects', 'image_sha256s': ['crop']})+'\n')
        packet = {'snapshot_version': 1, 'packet': {
            'results': [{'entity_id': 'o8', 'image_frame_id': 'f1', 'image_path': 'evidence/crops/o8.jpg'}],
            'scene_context': [{'frame_id': 'f1', 'time_seconds': 1.0}]}}
        events = [{'type': 'tool/call', 'data': {'name': 'search_objects', 'callId': 'c', 'arguments': json.dumps({'query': 'white island and flowers'})}},
                  {'type': 'tool/result', 'data': {'message': {'content': [{'type': 'tool-result', 'toolCallId': 'c', 'isError': False,
                     'content': [{'type': 'text', 'text': json.dumps(packet)}]}]}}}]
        (live / 'native-follow.private.json').write_text(json.dumps({'records': [{'event': e} for e in events]}))
        (live / 'receipt.private.json').write_text(json.dumps({'wire': [{'image_sha256s': ['crop']}]}))
        evidence = collect_native({'unit_id': 'u', 'model': 'qwen3.8-flash', 'binding': {}}, live, self.tmp_path / 'out')['integration_evidence']
        self.assertEqual(evidence['memory']['retrieved_observation_ids'], ['u:9'])
        self.assertIn('Actual model search_objects query', evidence['model']['description'])
        self.assertIn('image_frame_id', json.dumps(evidence['memory']['provenance']['calls'][0]['frame_records']))

    def test_configurable_startup_cleanup_budget(self):
        tmp_path = self.tmp_path
        config = fixture_config(tmp_path)
        config.update(startup_seconds=60, cleanup_seconds=15, wall_seconds=90)
        adapter = HabitatAdapter(config)
        assert adapter.config['timeout_seconds'] == 180
        trial = adapter.freeze({'episode_id': 'unit1', 'instruction': 'Navigate'}, tmp_path / 'episode')
        assert trial['startup_seconds'] == 60 and trial['cleanup_seconds'] == 15

    def test_note_write_and_readback_survive_smoke_evidence_transport(self):
        # The model may describe visible changes in a tool argument without a
        # final assistant text. Export that evidence without judging its truth.
        live = self.tmp_path / 'live'; live.mkdir()
        note = 'After TURN_LEFT the bed shifts toward image center.'
        events = []
        for seq, operation in [(1, 'record'), (3, 'read')]:
            arguments = {'operation': operation}
            if operation == 'record':arguments['text'] = note
            events.extend([
                {'type': 'tool/call', 'seq': seq, 'data': {'name': 'route_notes',
                 'callId': str(seq), 'arguments': json.dumps(arguments)}},
                {'type': 'tool/result', 'seq': seq + 1, 'data': {'message': {'content': [
                    {'type': 'tool-result', 'toolCallId': str(seq), 'isError': False,
                     'content': [{'type': 'text', 'text': json.dumps({'notes': [note]})},
                                 {'type': 'image', 'data': 'image-bytes-must-not-be-exported'}]}]}}}])
        for case in ['returned', 'error', 'missing_result', 'truncated']:
            with self.subTest(case=case):
                current = json.loads(json.dumps(events))
                if case == 'error':current[-1]['data']['message']['content'][0]['isError'] = True
                if case == 'missing_result':current[-1]['data']['message']['content'][0]['toolCallId'] = 'unrelated'
                if case == 'truncated':
                    current[0]['data']['arguments'] = 'x' * 2100
                    current[-1]['data']['message']['content'][0]['content'][0]['text'] = 'y' * 2100
                snapshot = live / 'native-follow.private.json'
                snapshot.write_text(json.dumps({'records': [{'event': e} for e in current]}))
                episode = self.tmp_path / case
                native = collect_native({'unit_id': 'u', 'model': 'qwen3.8-flash', 'binding': {}}, live, episode)
                bundle = NativeAdapter._with_smoke_evidence(SimpleNamespace(smoke_limits={}),
                    {}, {}, episode, native, {})['smoke_evidence']
                write, read = bundle['tools']['calls']
                self.assertEqual(read['status'], 'returned' if case == 'truncated' else case)
                self.assertEqual(bundle['model']['description'], '')  # Never invent final prose.
                self.assertEqual(bundle['evaluation'], {})
                self.assertNotIn('image-bytes', json.dumps(bundle))
                if case == 'truncated':
                    self.assertEqual(len(write['arguments']), 2000)
                    self.assertEqual(len(read['result_text']), 2000)
                    self.assertTrue(write['arguments_truncated'])
                    self.assertTrue(read['result_text_truncated'])
                else:
                    self.assertEqual(json.loads(write['arguments'])['text'], note)
                    self.assertEqual(json.loads(read['arguments']), {'operation': 'read'})
                    self.assertFalse(write['arguments_truncated'])
                    if case == 'missing_result':
                        self.assertNotIn('result_text', read)
                        self.assertNotIn('result_receipt_id', read)
                    else:
                        self.assertEqual(json.loads(read['result_text']), {'notes': [note]})
                        self.assertFalse(read['result_text_truncated'])
                        self.assertTrue(read['result_receipt_id'].endswith('native-follow.private.json:4'))

if __name__ == '__main__':
    unittest.main()
