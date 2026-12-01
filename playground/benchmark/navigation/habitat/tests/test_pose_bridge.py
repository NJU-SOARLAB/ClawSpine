"""Bridge integration fixtures, without importing or starting a simulator."""
from pathlib import Path
from types import SimpleNamespace
import json
import sys
import unittest
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from backend import EpisodeBridge, BridgeError


class PoseBridgeTests(unittest.TestCase):
    def setUp(self):
        self.clock = 20.
        outer = self
        class Env:
            current_episode = SimpleNamespace(episode_id='1', scene_id='fixture')
            episode_over = False
            def reset(self):
                return {'rgb': np.zeros((24, 32, 4), np.uint8), 'depth': np.full((12, 16, 1), .25),
                        'gps': [999, 999, 999], 'oracle': 'PRIVATE_ORACLE', 'semantic': 'PRIVATE_SEMANTICS'}
            def step(self, action):
                outer.clock += .5
                return self.reset()
            def get_agent_state(self): raise AssertionError('true pose must never be read')
            def get_metrics(self): return {'success': False}
            def close(self): pass
        self.env = Env()
        self.calls = []
        class Estimator:
            def update(self, *args, **kwargs):
                outer.calls.append((args, kwargs))
                return {'source': 'estimated_rgbd_orb_pnp_v1', 'camera_to_world': np.eye(4).tolist(),
                        'camera_convention': 'optical', 'tracking_status': 'tracked', 'quality': {}}
        self.estimator = Estimator()
        self.contract = dict(suite='r2r_ce', unit_id='u', episode_id='1', scene_id='fixture', protocol_sha256='fixture',
                             actions=['STOP', 'TURN_LEFT'], max_steps=8, wall_seconds=600, observation_keys=['rgb', 'depth'],
                             intrinsics=[[16, 0, 16], [0, 16, 12], [0, 0, 1]],
                             depth_intrinsics=[[8, 0, 8], [0, 8, 6], [0, 0, 1]], rgb_depth_registered=True,
                             depth={'normalized': True, 'min_m': .5, 'max_m': 10.5})

    def bridge(self):
        return EpisodeBridge(self.env, self.contract, lambda sensor, value: {'sensor': sensor}, lambda _: None,
                             lambda: self.clock, pose_estimator=self.estimator)

    def test_estimator_gets_only_pixels_calibration_and_capture_identity(self):
        bridge = self.bridge()
        args, kwargs = self.calls[0]
        self.assertEqual(len(args), 3)
        self.assertEqual(args[0].shape, (24, 32, 3))
        self.assertEqual(args[1].shape, (12, 16))
        np.testing.assert_allclose(args[1], 3.)
        self.assertEqual(set(kwargs), {'depth_intrinsics', 'observation_id', 'timestamp_seconds'})
        bridge.admit()
        observation = bridge.request('observe', {})
        self.assertNotIn('PRIVATE', json.dumps(observation)); self.assertNotIn('gps', observation)
        self.assertEqual(observation['pose']['source'], 'estimated_rgbd_orb_pnp_v1')
        self.assertEqual(observation['timestamp_seconds'], 20.)

    def test_every_primitive_updates_estimator_but_observe_and_retries_do_not(self):
        bridge = self.bridge(); bridge.admit()
        bridge.request('observe', {}); bridge.request('observe', {})
        self.assertEqual(len(self.calls), 1)
        action = {'action': 'TURN_LEFT', 'repeat': 3, 'invocation_id': 'turn'}
        first = bridge.request('act', action)
        self.assertEqual(len(self.calls), 4)
        self.assertEqual([call[1]['observation_id'] for call in self.calls], ['0', '1', '2', '3'])
        self.assertEqual([call[1]['timestamp_seconds'] for call in self.calls], [20., 20.5, 21., 21.5])
        self.assertEqual(bridge.request('act', action), first)
        self.assertEqual(len(self.calls), 4)

    def test_unregistered_or_missing_calibration_rejected_before_reset(self):
        for field in ['intrinsics', 'depth_intrinsics', 'rgb_depth_registered']:
            original = self.contract.pop(field)
            with self.assertRaisesRegex(BridgeError, 'CALIBRATION_REQUIRED'):
                self.bridge()
            self.contract[field] = original

    def test_tracking_loss_remains_explicit_without_true_pose_fallback(self):
        def lost(*args, **kwargs):
            return {'source': 'estimated_rgbd_orb_pnp_v1', 'camera_to_world': None,
                    'camera_convention': 'optical', 'tracking_status': 'lost'}
        self.estimator.update = lost
        bridge = self.bridge(); bridge.admit()
        observation = bridge.request('observe', {})
        self.assertIsNone(observation['pose']['camera_to_world'])
        self.assertEqual(observation['pose']['tracking_status'], 'lost')


if __name__ == '__main__': unittest.main()
