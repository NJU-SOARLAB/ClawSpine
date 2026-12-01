"""Fault-injection and Body Protocol tests for kinematics.py and daemon.py."""
import json
from pathlib import Path
import socket
import sys
import tempfile
import threading
import time
import unittest

HERE = str(Path(__file__).resolve().parent)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import daemon as dmod
from kinematics import PiperKinematics, SafetyEnvelope


class PiperDaemonTests(unittest.TestCase):
    def make_daemon(self, q1=None, q2=None):
        kin = PiperKinematics(arm_ids=('arm1', 'arm2'), spacing_m=0.63)
        env = SafetyEnvelope(kin, max_joint_deg_per_sec=180.0, min_arm_clearance_m=0.05, table_z_min_m=0.015)
        a1 = dmod.MockArmBackend('arm1', q1 or [0.0, 25.0, -35.0, 0.0, 20.0, 0.0])
        a2 = dmod.MockArmBackend('arm2', q2 or [0.0, 25.0, -35.0, 0.0, 20.0, 0.0])
        dm = dmod.PiperBodyDaemon('piper-test', {'arm1': a1, 'arm2': a2}, kin, env, tick_hz=100.0)
        dm.start()
        self.addCleanup(dm.close)
        return dm, a1, a2, kin

    def test_ik_and_check_plan_valid_cartesian_move(self):
        dm, a1, _, kin = self.make_daemon()
        ee0, _, _ = kin.forward('arm1', a1.joints)
        target = [float(ee0[0]) + 0.04, float(ee0[1]), float(ee0[2]) + 0.04]
        checked = dm.check({'skill': 'move_to', 'params': {'arm': 'arm1', 'xyz': target}})
        self.assertTrue(checked['reachable'], checked)
        self.assertGreater(checked['minClearanceM'], 0.05)

        goal = dm.start_goal('move_to', {'arm': 'arm1', 'xyz': target, 'speed': 30})
        res = dm.await_goal(goal['id'], 4000)
        self.assertEqual(res['goal']['status'], 'succeeded', res)
        ee1, _, _ = kin.forward('arm1', a1.joints)
        err = sum((ee1[i] - target[i]) ** 2 for i in range(3)) ** 0.5
        self.assertLess(err, 0.015)

    def test_l1_envelope_blocks_dual_arm_collision_without_hardware_estop(self):
        # Start safely separated (> 0.25 m clearance) then command arms to collide across centerline.
        dm, a1, a2, kin = self.make_daemon(
            q1=[-20.0, 50.0, -50.0, 0.0, 10.0, 0.0],
            q2=[20.0, 50.0, -50.0, 0.0, 10.0, 0.0],
        )
        self.assertGreater(kin.dual_arm_clearance({'arm1': a1.joints, 'arm2': a2.joints}), 0.20)
        collide_steps = [[[-88.0, 85.0, -20.0, 0.0, 0.0, 0.0], [88.0, 85.0, -20.0, 0.0, 0.0, 0.0]]]
        check = dm.check({'skill': 'bimanual_trajectory', 'params': {'steps': collide_steps}})
        self.assertFalse(check['reachable'])
        self.assertTrue(any('clearance' in v for v in check['violations']), check)

        goal = dm.start_goal('bimanual_trajectory', {'steps': collide_steps, 'speed': 40})
        res = dm.await_goal(goal['id'], 3000)
        # L1 envelope intercepts collision -> soft HOLD (never hardware E-stop!).
        self.assertEqual(res['goal']['status'], 'held', res)
        self.assertEqual(res['state']['mode'], 'HOLD')
        self.assertEqual(a1.estop_calls, 0)
        self.assertEqual(a2.estop_calls, 0)
        # Verify final capsule clearance stayed safely above threshold (or never decreased past limit).
        self.assertGreater(kin.dual_arm_clearance({'arm1': a1.joints, 'arm2': a2.joints}), 0.04)

    def test_adversarial_extreme_angles_are_clamped_by_l1_envelope(self):
        dm, a1, _, _ = self.make_daemon()
        goal = dm.start_goal('move_joints', {'arm': 'arm1', 'positions': [999.0, 999.0, -999.0, 999.0, 999.0, 999.0], 'speed': 50})
        time.sleep(0.08)
        dm.cancel_goal(goal['id'])
        for val, (lo, hi) in zip(a1.joints, dmod.LIMITS_DEG):
            self.assertGreaterEqual(val, lo)
            self.assertLessEqual(val, hi)

    def test_concurrent_independent_arm_and_gripper_goals_and_grasp_contact(self):
        dm, a1, a2, _ = self.make_daemon()
        a2.gripper_width_mm = 65.0
        a2.simulated_contact_width_mm = 56.0  # simulated soda can diameter!

        g_arm = dm.start_goal('move_joints', {'arm': 'arm1', 'positions': [15.0, 35.0, -45.0, 0.0, 20.0, 0.0], 'speed': 40})
        g_grip = dm.start_goal('grasp', {'arm': 'arm2', 'targetWidthMm': 10.0, 'effortNm': 0.4})
        r_arm = dm.await_goal(g_arm['id'], 3000)
        r_grip = dm.await_goal(g_grip['id'], 3000)

        self.assertEqual(r_arm['goal']['status'], 'succeeded', r_arm)
        self.assertEqual(r_grip['goal']['status'], 'succeeded', r_grip)
        self.assertTrue(r_grip['goal']['result']['contactIndicated'])
        self.assertAlmostEqual(r_grip['goal']['result']['widthMm'], 56.0, delta=0.5)

    def test_watch_local_reflex_holds_and_emits_interrupt_event(self):
        dm, a1, a2, _ = self.make_daemon()
        events = []
        dm.subscribe(events.append)
        dm.add_watch({'id': 'drop_watch', 'when': 'arm2.gripper.effortNm < 0.05', 'forMs': 30, 'once': True, 'do': 'hold'})
        a2.gripper_effort_nm = 0.01  # object slipped!
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline and not any(e['type'] == 'watch.triggered' for e in events):
            time.sleep(0.02)
        trig = [e for e in events if e['type'] == 'watch.triggered']
        self.assertEqual(len(trig), 1)
        self.assertEqual(trig[0]['level'], 'interrupt')
        self.assertEqual(trig[0]['supersededBy'], 'never')
        self.assertEqual(trig[0]['facts']['reflexApplied'], 'hold')
        self.assertEqual(dm.get_state()['mode'], 'HOLD')

    def test_four_mode_recovery_and_safe_rest_predicate(self):
        dm, a1, a2, _ = self.make_daemon(
            q1=[0.0, 55.0, -60.0, 0.0, 10.0, 0.0],
            q2=[0.0, 55.0, -60.0, 0.0, 10.0, 0.0],
        )
        # 1. HOLD auto-clears on next motion without human authorization.
        dm.stop(reason='soft test', hard=False, source='agent')
        self.assertEqual(dm.get_state()['mode'], 'HOLD')
        g = dm.start_goal('move_joints', {'arm': 'arm1', 'positions': [5.0, 55.0, -60.0, 0.0, 10.0, 0.0], 'speed': 30})
        self.assertEqual(dm.await_goal(g['id'], 2000)['goal']['status'], 'succeeded')

        # 2. PAUSED blocks agent resume, clears with human authorization.
        dm.stop(reason='human pause', hard=True, source='human')
        self.assertEqual(dm.get_state()['mode'], 'PAUSED')
        with self.assertRaises(PermissionError):
            dm.resume(authorized_by_human=False)
        dm.resume(authorized_by_human=True)
        self.assertEqual(dm.get_state()['mode'], 'READY')

        # 3. CLEARABLE_FAULT (armStatus=1) denied while high in air (J2=55 deg), allowed when at low rest (J2=2 deg).
        a1.arm_status = 1
        time.sleep(0.05)
        self.assertEqual(dm.get_state()['mode'], 'FAULT')
        with self.assertRaises(RuntimeError):
            dm.resume(authorized_by_human=True)  # J2=55 > 10 deg -> predicate denies!
        a1.joints[1] = 2.0
        a2.joints[1] = 2.0
        dm.resume(authorized_by_human=True)
        self.assertEqual(dm.get_state()['mode'], 'READY')
        self.assertEqual(a1.arm_status, 0)

        # 4. HARD_FAULT (fault != 0) can NEVER be cleared by software resume().
        a2.fault = 42
        time.sleep(0.05)
        self.assertEqual(dm.get_state()['mode'], 'FAULT')
        with self.assertRaises(RuntimeError):
            dm.resume(authorized_by_human=True)

    def test_offline_boot_and_hotplug_reconnect(self):
        kin = PiperKinematics(arm_ids=('arm1', 'arm2'), spacing_m=0.63)
        env = SafetyEnvelope(kin, max_joint_deg_per_sec=180.0, min_arm_clearance_m=0.05, table_z_min_m=0.015)
        a1 = dmod.MockArmBackend('arm1', [0.0, 25.0, -35.0, 0.0, 20.0, 0.0])
        a2 = dmod.MockArmBackend('arm2', [0.0, 25.0, -35.0, 0.0, 20.0, 0.0])
        a1.connected = False
        a1.connect_error = 'USB-CAN unplugged'
        a2.connected = False
        a2.connect_error = 'USB-CAN unplugged'

        dm = dmod.PiperBodyDaemon('piper-offline-test', {'arm1': a1, 'arm2': a2}, kin, env, tick_hz=100.0)
        events = []
        dm.subscribe(events.append)
        dm.start()
        self.addCleanup(dm.close)

        st0 = dm.get_state()
        self.assertEqual(st0['mode'], 'FAULT')
        self.assertTrue(st0['fault'].get('offline'))
        self.assertFalse(st0['fault'].get('clearable'))
        self.assertFalse(st0['digest']['arms']['arm1']['connected'])
        self.assertTrue(any(e['type'] == 'hardware.offline' and e['level'] == 'interrupt' for e in events))

        # Cannot move while offline.
        with self.assertRaises(RuntimeError):
            dm.start_goal('move_joints', {'arm': 'arm1', 'positions': [5.0, 25.0, -35.0, 0.0, 20.0, 0.0]})

        # Simulate hot-plug reconnect with live joints.
        a1.joints = [3.0, 22.0, -30.0, 0.0, 15.0, 0.0]
        a2.joints = [-3.0, 22.0, -30.0, 0.0, 15.0, 0.0]
        a1.connected = True
        a1.connect_error = None
        a2.connected = True
        a2.connect_error = None

        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline and not any(e['type'] == 'hardware.connected' for e in events):
            time.sleep(0.02)
        conn_ev = [e for e in events if e['type'] == 'hardware.connected']
        self.assertEqual(len(conn_ev), 1)
        self.assertEqual(conn_ev[0]['level'], 'wake')
        st1 = dm.get_state()
        self.assertEqual(st1['mode'], 'READY')
        self.assertTrue(st1['digest']['arms']['arm1']['connected'])

        # Motion now works immediately after reconnect.
        g = dm.start_goal('move_joints', {'arm': 'arm1', 'positions': [8.0, 22.0, -30.0, 0.0, 15.0, 0.0], 'speed': 30})
        res = dm.await_goal(g['id'], 2000)
        self.assertEqual(res['goal']['status'], 'succeeded', res)

    def test_uds_server_roundtrip(self):
        dm, _, _, _ = self.make_daemon()
        with tempfile.TemporaryDirectory() as tmp:
            sock_path = str(Path(tmp) / 'piper.sock')
            srv = dmod.UdsBodyServer(dm, sock_path)
            t = threading.Thread(target=srv.serve_forever, daemon=True)
            t.start()
            self.addCleanup(srv.close)
            time.sleep(0.1)
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as cli:
                cli.connect(sock_path)
                cli.sendall((json.dumps({'id': 1, 'method': 'manifest', 'params': {}}) + '\n').encode())
                line = cli.makefile('r').readline()
                reply = json.loads(line)
                self.assertTrue(reply['ok'])
                self.assertEqual(reply['result']['robotId'], 'piper-test')
                skill_names = [s['name'] for s in reply['result']['skills']]
                self.assertIn('move_to', skill_names)
                self.assertIn('bimanual_trajectory', skill_names)


if __name__ == '__main__':
    unittest.main()
