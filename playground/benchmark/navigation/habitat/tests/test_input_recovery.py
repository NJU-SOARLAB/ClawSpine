"""Input validity and failure provenance, with no simulator, GPU or model calls."""
import asyncio
from concurrent.futures import CancelledError
from pathlib import Path
from types import SimpleNamespace
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import BridgeError, EpisodeBridge
from input_recovery import acquire_current
from startup_guard import check_first_observation


def contract():
    return dict(suite='r2r_ce', unit_id='fixture', episode_id='episode', scene_id='scene',
                protocol_sha256='fixture', actions=['TURN_LEFT', 'STOP'], max_steps=10,
                wall_seconds=600, observation_keys=['rgb', 'depth'],
                input_acquisition='same-state-renderer-recovery-v2',
                depth={'normalized': True, 'min_m': 0., 'max_m': 10.},
                intrinsics=[[8, 0, 8], [0, 8, 8], [0, 0, 1]],
                depth_intrinsics=[[8, 0, 8], [0, 8, 8], [0, 0, 1]])


def frame():
    return {'rgb': np.zeros((32, 32, 3), np.uint8), 'depth': np.full((32, 32), .25)}


class Env:
    current_episode = SimpleNamespace(episode_id='episode', scene_id='scene')
    episode_over = False

    def __init__(self, observation=None):
        self.observation = frame() if observation is None else observation
        self.reads = 0; self.rebuilds = 0; self.actions = []; self.closed = False
        self.read_error = None; self.rebuild_error = None
        self.readback_diagnostics = {'context': {'egl_context_present': True, 'pre_error': 0, 'post_error': 0}}

    def reset(self):
        return self.observation

    def read_current(self):
        self.reads += 1
        if self.read_error is not None:
            raise self.read_error
        return self.observation

    def rebuild_renderer_same_state(self):
        self.rebuilds += 1
        if self.rebuild_error is not None:
            raise self.rebuild_error
        return {'same_agent_and_sensor_state': True, 'rebuild_number': self.rebuilds}

    def step(self, action):
        self.actions.append(action)
        return self.observation

    def get_metrics(self):
        return {'success': False}

    def close(self):
        self.closed = True


class InputRecoveryTests(unittest.TestCase):
    def test_sparse_dark_and_uniform_input_remain_usable_without_rebuild_or_motion(self):
        for content in ('dark', 'sparse', 'uniform-poison-color'):
            with self.subTest(content=content):
                observation = frame()
                if content == 'sparse':observation['rgb'][0, 0] = 255
                if content == 'uniform-poison-color':observation['rgb'][:] = 239
                env = Env(observation);events = []
                # Real previously accepted readback shape: pre_error is cleared
                # before the draw; post_error is this acquisition's GL result.
                env.readback_diagnostics = {'context': {'egl_context_present': True,
                    'renderer': 'NVIDIA GeForce RTX 4090/PCIe/SSE2', 'pre_error': 1281,
                    'pre_read_finish': True, 'post_error': 0}, 'buffers': {
                    'rgb': {'shape': [32, 32, 4], 'dtype': 'uint8', 'poisoned': True,
                            'sentinel_values_after': int((observation['rgb'] == 239).sum())},
                    'depth': {'shape': [32, 32], 'dtype': 'float32', 'poisoned': True,
                              'sentinel_values_after': 0}}, 'gpu_transaction_serialized': True}
                result = acquire_current(env, observation, contract(), events.append, 0, 'STARTUP')
                np.testing.assert_array_equal(result['rgb'], observation['rgb'])
                self.assertEqual((env.reads, env.rebuilds, env.actions), (1, 0, []))
                self.assertEqual(events[-1]['status'], 'USABLE')
                self.assertEqual(events[-1]['content_quality'], 'UNKNOWN')
                self.assertFalse(events[-1]['content_quality_is_admission'])
                self.assertFalse(events[-1]['recovered'])
                self.assertEqual(events[-1]['attempts'][-1]['readback']['context']['pre_error'], 1281)
                with tempfile.TemporaryDirectory() as directory:
                    receipt = check_first_observation(observation, contract(), Path(directory) / 'first')
                    self.assertEqual(receipt['status'], 'UNKNOWN')
                    self.assertFalse(receipt['content_quality_is_admission'])

    def test_structural_nonfinite_calibration_and_reported_readback_faults_still_fail(self):
        for fault in ('rgb-shape', 'depth-nonfinite', 'depth-type', 'missing', 'calibration', 'egl', 'post-gl', 'api'):
            with self.subTest(fault=fault):
                observation = frame();cfg = contract();env = Env(observation);events = []
                if fault == 'rgb-shape':observation['rgb'] = np.zeros((32, 32), np.uint8)
                if fault == 'depth-nonfinite':observation['depth'][0, 0] = np.nan
                if fault == 'depth-type':observation['depth'] = np.full((32, 32), 'bad')
                if fault == 'missing':del observation['depth']
                if fault == 'calibration':cfg['intrinsics'] = None
                if fault == 'egl':env.readback_diagnostics['context']['egl_context_present'] = False
                if fault == 'post-gl':env.readback_diagnostics['context']['post_error'] = 1282
                if fault == 'api':env.readback_diagnostics['context']['error_type'] = 'OSError'
                with self.assertRaises((RuntimeError, KeyError)):
                    acquire_current(env, observation, cfg, events.append, 1, 'TURN_LEFT')
                self.assertEqual(env.actions, [])
                self.assertEqual(events[-1]['event'], 'input_acquisition_exception')
                self.assertTrue(events[-1]['message'])
                self.assertFalse(events[-1]['cancelled'])
        # Successful fresh acquisition must never substitute the invalid initial
        # frame just because its image content happens to look more structured.
        initial = frame();initial['depth'][0, 0] = np.nan
        env = Env();events = []
        result = acquire_current(env, initial, contract(), events.append, 1, 'TURN_LEFT')
        self.assertTrue(np.isfinite(result['depth']).all())
        self.assertTrue(events[-1]['recovered'])
        self.assertEqual((env.reads, env.rebuilds, env.actions), (1, 0, []))

    def test_first_api_or_rebuild_exception_keeps_exact_stage_type_and_message(self):
        for stage in ('sensor_readback', 'renderer_rebuild'):
            with self.subTest(stage=stage):
                env = Env();events = [];error = OSError('fixture first acquisition failure')
                if stage == 'sensor_readback':env.read_error = error
                else:
                    env.observation['depth'][0, 0] = np.nan;env.rebuild_error = error
                with self.assertRaises(OSError) as caught:
                    acquire_current(env, env.observation, contract(), events.append, 4, 'TURN_LEFT')
                self.assertIs(caught.exception, error)
                self.assertEqual(events[-1]['stage'], stage)
                self.assertEqual(events[-1]['error_type'], 'OSError')
                self.assertEqual(events[-1]['message'], str(error))
                self.assertEqual(env.actions, [])

    def test_body_saves_first_acquisition_cause_before_release_and_never_replays_motion(self):
        env = Env();events = []
        bridge = EpisodeBridge(env, contract(), lambda key, value: {'sensor': key}, events.append)
        bridge.admit();env.read_error = RuntimeError('fixture renderer draw failed')
        with self.assertRaisesRegex(BridgeError, 'BACKEND_ACTION_FAILED'):
            bridge.request('act', {'action': 'TURN_LEFT', 'repeat': 3, 'invocation_id': 'once'})
        self.assertEqual(env.actions, ['TURN_LEFT'])
        self.assertEqual(bridge.steps, 1)
        self.assertTrue(env.closed)
        self.assertEqual(bridge.receipt['status'], 'input_acquisition_unrecoverable')
        self.assertEqual(bridge.receipt['input_acquisition_failure']['message'], 'fixture renderer draw failed')
        self.assertEqual(bridge.receipt['input_acquisition_failure']['stage'], 'sensor_readback')
        self.assertLess(next(i for i,e in enumerate(events) if e['event']=='input_acquisition_exception'),
                        next(i for i,e in enumerate(events) if e['event']=='final'))
        with self.assertRaisesRegex(BridgeError, 'RELEASED'):
            bridge.request('act', {'action': 'TURN_LEFT', 'repeat': 3, 'invocation_id': 'once'})
        self.assertEqual(env.actions, ['TURN_LEFT'])

    def test_explicit_cancellation_preserves_exception_and_cancelled_release(self):
        for kind in (asyncio.CancelledError, CancelledError):
            with self.subTest(kind=kind.__module__):
                env = Env();events = []
                bridge = EpisodeBridge(env, contract(), lambda key, value: {}, events.append)
                bridge.admit();error = kind('fixture caller cancelled');env.read_error = error
                with self.assertRaises(kind) as caught:
                    bridge.request('act', {'action': 'TURN_LEFT', 'invocation_id': 'cancel'})
                self.assertIs(caught.exception, error)
                self.assertEqual(bridge.receipt['status'], 'cancelled')
                self.assertTrue(bridge.receipt['input_acquisition_failure']['cancelled'])
                self.assertTrue(env.closed)
                self.assertEqual(env.actions, ['TURN_LEFT'])
        env = Env();bridge = EpisodeBridge(env, contract(), lambda key, value: {}, lambda event: None)
        bridge.admit();error = CancelledError('fixture cancellation survives failed release');env.read_error = error
        def failed_close():raise OSError('fixture release failure')
        env.close = failed_close
        with self.assertRaises(CancelledError) as caught:
            bridge.request('act', {'action': 'TURN_LEFT', 'invocation_id': 'cancel-release'})
        self.assertIs(caught.exception, error)
        self.assertIsInstance(caught.exception.__cause__, OSError)
        self.assertFalse(bridge.receipt['released'])

    def test_binding_and_successful_action_counts_are_unchanged(self):
        env = Env();events = []
        cfg = contract();cfg['scene_id'] = 'wrong'
        with self.assertRaisesRegex(BridgeError, 'ENV_EPISODE_IDENTITY_MISMATCH'):
            EpisodeBridge(env, cfg, lambda key, value: {}, events.append)
        self.assertTrue(env.closed);self.assertEqual(env.actions, [])
        env = Env();bridge = EpisodeBridge(env, contract(), lambda key, value: {}, events.append)
        bridge.admit();args = {'action': 'TURN_LEFT', 'repeat': 3, 'invocation_id': 'turn'}
        result = bridge.request('act', args)
        self.assertEqual(result['executed_primitives'], 3);self.assertEqual(env.actions, ['TURN_LEFT'] * 3)
        self.assertEqual(bridge.request('act', args), result)
        self.assertEqual(env.reads, 4);self.assertEqual(env.rebuilds, 0)


if __name__ == '__main__':unittest.main()
