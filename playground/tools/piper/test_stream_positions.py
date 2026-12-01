"""Offline stream tests using two independent synthetic CAN receive queues."""
import json
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import test_move_pair
from test_move_pair import driver


class StreamTests(unittest.TestCase):
    setUp = test_move_pair.PairTests.setUp

    def stream(self, *, dead_motor=False, failed_send=False, cancel=False, late=False):
        initial = [[0]*6, [0]*6]
        self.owners = [set(), set()]
        for index, arm in enumerate(self.arms.values()):
            ids = sorted(driver.REQUIRED - ({0x261} if dead_motor else set()))
            frames = [SimpleNamespace(is_rx=True, is_extended_id=False, is_error_frame=False,
                      is_remote_frame=False, dlc=8, arbitration_id=i) for i in ids]
            def recv(timeout, frames=frames, queue=None, owners=self.owners[index]):
                owners.add(threading.current_thread())
                if timeout:
                    until = time.monotonic() + .001
                    while time.monotonic() < until:
                        driver.os.sched_yield()
                    pending = list(frames)
                    threading.current_thread().pending = pending
                pending = getattr(threading.current_thread(), 'pending', [])
                return pending.pop() if pending else None
            arm.GetCanBus().recv_bus.recv = recv
            arm.ParseCANFrame = lambda frame: None
            original = arm.JointCtrl.side_effect
            def send(*joints, arm=arm, original=original):
                if cancel:
                    raise KeyboardInterrupt('cancel')
                if failed_send:
                    arm.GetCanBus().SendCanMessage(0x156, b'12345678')
                if late:
                    time.sleep(.012)
                original(*joints)
            arm.JointCtrl.side_effect = send
        steps = [[[.02*j,0,0,0,0,0]] * 2 for j in range(1,6)]
        with tempfile.TemporaryDirectory() as tmp, patch.object(driver, 'snapshot', new=lambda arm:self.states[arm].copy()):
            path = Path(tmp)/'plan.json'; log = Path(tmp)/'log.jsonl'
            path.write_text(json.dumps(dict(samplePeriodSec=.01, speed=5, start=initial, steps=steps)))
            result = driver.move_pair_trajectory('mock', ('A','B'), path, log)
            samples = [json.loads(line) for line in log.read_text().splitlines()]
        for owners in self.owners:
            self.assertEqual(len(owners), 1)
            self.assertFalse(next(iter(owners)).is_alive())
        return result, samples

    def test_timing_and_final_measured_log(self):
        result, samples = self.stream()
        self.assertNotIn('error', result)
        self.assertEqual(result['completed'], 5)
        timing = result['dispatchTiming']
        self.assertEqual(timing['intervals'], 4)
        self.assertGreaterEqual(timing['minMs'], 9)
        self.assertEqual(samples[-1][0][0], .1)

    def test_missing_motor_feedback_rejects_before_send(self):
        result, _ = self.stream(dead_motor=True)
        self.assertFalse(result['commandSent'])
        self.assertIn('did not acquire',result['error'])

    def test_partial_send_failure_stops_after_readers_exit(self):
        result, _ = self.stream(failed_send=True)
        self.assertIn('CAN transmit failed',result['error'])
        self.assertEqual(result['dispatchTiming']['pairedSends'],0)
        self.assertEqual(result['stopAcknowledged'], [True,True])

    def test_cancel_and_hold_failure_do_not_resume_stream(self):
        result, _ = self.stream(cancel=True)
        self.assertEqual(result['error'],'cancel')
        self.assertEqual(result['stopAcknowledged'],[True,True])

    def test_transient_delay_rephases_without_back_to_back_sends(self):
        yield_cpu = driver.os.sched_yield
        injected = False
        def stall_once():
            nonlocal injected
            if not injected and threading.current_thread() is threading.main_thread():
                injected = True
                until = time.monotonic() + .016
                while time.monotonic() < until:
                    yield_cpu()
            else:
                yield_cpu()
        with patch.object(driver.os, 'sched_yield', stall_once):
            result, _ = self.stream()
        self.assertNotIn('error', result)
        self.assertGreaterEqual(result['dispatchTiming']['rephases'], 1)
        self.assertGreaterEqual(result['dispatchTiming']['minMs'], 9)

    def test_stale_core_and_motor_samples_are_independent(self):
        reader = driver.StreamFeedback(self.arms['A'], threading.Event())
        now = time.monotonic()
        for core, motor in [(now-.11, now-.11), (now, now-1.1)]:
            reader.sample = (core, motor, self.states[self.arms['A']])
            with self.assertRaisesRegex(TimeoutError, 'stale'):
                reader.latest()

    def test_late_send_aborts_before_next_tick(self):
        result, _ = self.stream(late=True)
        self.assertIn('tick deadline',result['error'])
        self.assertEqual(result['completed'],0)
