"""Offline tests. Replace both the SDK and CAN module before loading the driver."""
import importlib.util
import json
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import MagicMock, patch

spec = importlib.util.spec_from_file_location('paired_driver', Path(__file__).with_name('driver.py'))
driver = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, can=MagicMock(), piper_sdk=MagicMock()):
    spec.loader.exec_module(driver)


class PairTests(unittest.TestCase):
    def setUp(self):
        self.events = []
        self.arms = {k: MagicMock(name=k) for k in 'AB'}
        self.states = {}
        for name, arm in self.arms.items():
            state = dict(jointsDeg=[0]*6, enabled=[True]*6, controlMode=1,
                         atTarget=True, fault=0, armStatus=0)
            self.states[arm] = state
            def send(*angles, name=name, state=state):
                self.events.append(('send', name)); state['jointsDeg'] = [v/1000 for v in angles]
            def stop(*args, name=name, state=state):
                self.events.append(('stop', name)); state['armStatus'] = 1
            arm.JointCtrl.side_effect = send
            arm.MotionCtrl_1.side_effect = stop
        @contextmanager
        def connect(interface, channel):
            self.events.append(('open',channel))
            try:
                yield self.arms[channel]
            finally:
                self.events.append(('close',channel))
        self.enterContext(patch.object(driver, 'connected', connect))
        self.enterContext(patch.object(driver, 'pair_observe', side_effect=lambda a, *_, **__: self.states[a].copy()))

    def run_pair(self, expected=None):
        return driver.move_pair('mock', ('B','A'), ([2]*2+[-2]*4, [3]*2+[-3]*4), 5,
                                expected or ([0]*6,[0]*6))

    def test_arrival(self):
        result = self.run_pair()
        self.assertTrue(result['resourceReleased']); self.assertNotIn('error',result)
        self.assertEqual([s['jointsDeg'][0] for s in result['final']], [2,3])
        self.assertEqual(self.events,[('open','A'),('open','B'),('send','B'),('send','A'),('close','B'),('close','A')])

    def test_peer_expected_rejection(self):
        result = self.run_pair(([0]*6,[2]*6))
        self.assertFalse(result['commandSent']); self.assertTrue(result['resourceReleased'])
        for arm in self.arms.values():
            arm.MotionCtrl_2.assert_not_called(); arm.JointCtrl.assert_not_called(); arm.MotionCtrl_1.assert_not_called()

    def test_peer_fault_rejection(self):
        self.states[self.arms['A']]['fault'] = 1
        result = self.run_pair(); self.assertFalse(result['commandSent'])
        for arm in self.arms.values(): arm.MotionCtrl_2.assert_not_called()

    def test_partial_issue_cancellation(self):
        self.arms['A'].JointCtrl.side_effect = InterruptedError('cancelled')
        result = self.run_pair()
        self.assertEqual(result['error'],'cancelled'); self.assertTrue(result['emergencyStopped'])
        self.assertEqual(result['stopAcknowledged'], [True,True]); self.assertTrue(result['resourceReleased'])

    def test_unconfirmed_stop(self):
        self.arms['A'].JointCtrl.side_effect = RuntimeError('write failed')
        self.arms['A'].MotionCtrl_1.side_effect = OSError('offline')
        with patch.object(driver.time,'monotonic',side_effect=iter(range(30))):
            result = self.run_pair()
        self.assertFalse(result['resourceReleased']); self.assertEqual(result['stopAcknowledged'],[True,False])

    def test_timeout_soft_holds_without_hardware_estop(self):
        # Arm A never reaches target -> TimeoutError should soft-hold, not call MotionCtrl_1.
        self.arms['A'].JointCtrl.side_effect = lambda *angles: self.events.append(('send', 'A'))
        with patch.object(driver.time, 'monotonic', side_effect=[0, 1, 20, 21, 22, 23, 24, 25]):
            result = self.run_pair()
        self.assertIn('error', result)
        self.assertFalse(result['emergencyStopped'])
        self.assertTrue(result['resourceReleased'])
        for arm in self.arms.values():
            arm.MotionCtrl_1.assert_not_called()

    def test_trajectory_reuses_single_can_session(self):
        plan = {
            'speed': 5,
            'start': [[0]*6, [0]*6],
            'steps': [
                [[2, 2, -2, -2, -2, -2], [3, 3, -3, -3, -3, -3]],
                [[4, 4, -4, -4, -4, -4], [6, 6, -6, -6, -6, -6]],
                [[6, 6, -6, -6, -6, -6], [9, 9, -9, -9, -9, -9]],
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            traj = Path(tmp) / 'traj.json'
            log = Path(tmp) / 'measured.jsonl'
            traj.write_text(json.dumps(plan), encoding='utf-8')
            result = driver.move_pair_trajectory('mock', ('B', 'A'), str(traj), str(log))
            self.assertNotIn('error', result)
            self.assertEqual(result['completed'], 3)
            self.assertEqual(result['total'], 3)
            self.assertTrue(result['resourceReleased'])
            # Opened once and closed once across all 3 waypoints.
            self.assertEqual(self.events.count(('open', 'A')), 1)
            self.assertEqual(self.events.count(('open', 'B')), 1)
            self.assertEqual(self.events.count(('close', 'A')), 1)
            self.assertEqual(self.events.count(('close', 'B')), 1)
            logged = [json.loads(line) for line in log.read_text(encoding='utf-8').splitlines()]
            self.assertEqual(len(logged), 3)
            self.assertEqual(logged[-1][0][0], 6)
            self.assertEqual(logged[-1][1][0], 9)

    def test_observe_motion_poll_ignores_missing_low_rate_motor_ids(self):
        # Only CORE_REQUIRED (0x2A1, 0x2A5, 0x2A6, 0x2A7) arrive; 0x261-0x266 absent.
        frames = []
        for arb_id in sorted(driver.CORE_REQUIRED):
            msg = MagicMock(is_rx=True, is_extended_id=False, is_error_frame=False,
                            is_remote_frame=False, dlc=8, arbitration_id=arb_id)
            frames.append(msg)
        arm = MagicMock()
        arm.GetCanBus().recv_bus.recv.side_effect = frames
        js = MagicMock(joint_1=1000, joint_2=2000, joint_3=-3000, joint_4=0, joint_5=5000, joint_6=0)
        arm.GetArmJointMsgs().joint_state = js
        arm.GetArmStatus().arm_status = MagicMock(
            ctrl_mode=MagicMock(value=1), motion_status=MagicMock(value=0),
            err_code=0, arm_status=MagicMock(value=0))
        arm.GetArmEnableStatus.return_value = [True] * 6
        state = driver.observe(arm, require_all=False)
        self.assertEqual(state['jointsDeg'], [1.0, 2.0, -3.0, 0.0, 5.0, 0.0])
        self.assertEqual(state['enabled'], [True] * 6)


if __name__ == '__main__':
    unittest.main()
