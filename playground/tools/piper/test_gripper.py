import unittest
from contextlib import nullcontext
from unittest.mock import Mock, patch

import can
import driver


STATE = dict(armStatus=0, fault=0, atTarget=True, controlMode=1, enabled=[True]*6, jointsDeg=[0]*6)


def feedback(width=29.6, enabled=True, effort=0, fault=0):
    return dict(widthMm=width, effortNm=effort, enabled=enabled, homed=False, faultBits=fault)


class GripperTests(unittest.TestCase):
    def setUp(self):
        self.arm = Mock(spec=['GetCanBus', 'GetSDKGripperRangeParam', 'GripperCtrl'])
        self.arm.GetSDKGripperRangeParam.return_value = (0, .07)
        self.addCleanup(patch.stopall)
        patch.object(driver, 'checked_can_transmit', return_value=nullcontext()).start()
        patch.object(driver, 'pair_observe', return_value=STATE).start()

    def readings(self, *values):
        return patch.object(driver, 'fresh_gripper', side_effect=values).start()

    def commands(self):
        return [c.args for c in self.arm.GripperCtrl.call_args_list]

    def test_observation_decodes_only_post_drain_standard_data(self):
        data = bytes.fromhex('000073a0ff9cc000')
        frame = can.Message(arbitration_id=0x2A8, is_extended_id=False, data=data)
        extended = can.Message(arbitration_id=0x2A8, is_extended_id=True, data=data)
        self.arm.GetCanBus().recv_bus.recv.side_effect = [frame, None, extended, frame]
        g = driver.fresh_gripper(self.arm)
        self.assertEqual((g['widthMm'], g['effortNm'], g['enabled'], g['homed']), (29.6, -.1, True, True))
        self.arm.GetCanBus().recv_bus.recv.side_effect = [frame, None, None]
        self.assertIsNone(driver.fresh_gripper(self.arm))

    def test_empty_space_restores_disabled_start_after_measured_return(self):
        g, off, opened = feedback(), feedback(enabled=False), feedback(31.6)
        self.readings(off, g, g, opened, opened, g, g, off)
        r = driver.gripper_test(self.arm, STATE)
        self.assertTrue(r['resourceReleased'])
        self.assertAlmostEqual(r['measuredChangeMm'], 2)
        self.assertEqual(self.commands(), [(29600,100,1,0),(31600,100,1,0),(29600,100,1,0),(29600,0,0,0)])

    def test_no_feedback_fault_or_no_headroom_refuses_test(self):
        self.readings(None, feedback(fault=16), feedback(69), feedback())
        for state in (STATE, STATE, STATE, dict(STATE, atTarget=False)):
            with self.assertRaises(driver.AdmissionError):
                driver.gripper_test(self.arm, state)
        self.assertEqual(self.commands(), [])

    def test_empty_cancel_disables_only_gripper(self):
        g = feedback()
        self.readings(g, g, g, KeyboardInterrupt(), feedback(enabled=False))
        r = driver.gripper_test(self.arm, STATE)
        self.assertIn('error', r)
        self.assertTrue(r['resourceReleased'])
        self.assertEqual(self.commands()[-1], (29600,0,0,0))

    def test_enable_coordinate_shift_refuses_open(self):
        self.readings(feedback(enabled=False), feedback(30.1), feedback(enabled=False))
        r = driver.gripper_test(self.arm, STATE)
        self.assertTrue(r['resourceReleased'])
        self.assertIn('error', r)
        self.assertEqual(len(self.commands()), 2)

    def test_aperture_success_and_cancel_hold(self):
        g = feedback()
        self.readings(g,g,g,feedback(25),feedback(25),g,g,g,KeyboardInterrupt(),feedback(28),feedback(28),feedback(28))
        r = driver.gripper_move(self.arm, STATE, 25, .15)
        self.assertFalse(r['contactIndicated'])
        self.assertAlmostEqual(r['measuredChangeMm'], -4.6)
        r = driver.gripper_move(self.arm, STATE, 25, .15)
        self.assertIn('error',r)
        self.assertTrue(r['resourceReleased'])
        self.assertEqual(self.commands()[-1], (28000,150,1,0))

    def test_grasp_cancel_missing_hold_is_unconfirmed(self):
        self.readings(feedback(), KeyboardInterrupt(), None)
        r = driver.gripper_move(self.arm, STATE, 27, .1)
        self.assertFalse(r['resourceReleased'])
        self.assertIn('releaseError', r)
        self.assertTrue(all(c[2] == 1 for c in self.commands()))

    def test_contact_requires_sustained_effort_and_stall(self):
        from itertools import count
        g = feedback()
        self.readings(g,g,g,*([feedback(28, effort=.14)]*12))
        with patch.object(driver.time, 'monotonic', side_effect=count(0,.03).__next__):
            r = driver.gripper_move(self.arm, STATE, 25, .15)
        self.assertTrue(r['contactIndicated'])
        self.assertEqual(r['finalGripper']['widthMm'], 28)

    def test_move_invalid_bounds_before_enable(self):
        self.readings(*(feedback() for _ in range(5)))
        for target, effort in [(-1,.1),(75,.1),(30,1.5),(float('nan'),.1),(30,None)]:
            with self.assertRaises(driver.AdmissionError):
                driver.gripper_move(self.arm, STATE,target,effort)
        self.assertFalse(self.commands())
