"""Pure actual-sample release-transition fixtures; run inside pinned Docker."""
from dataclasses import replace
import unittest

from vla_isaac.evidence import Sample, Thresholds
from vla_isaac.release_transition import NativeReleaseDwell, NativeReleaseStopReadiness, RELEASE_TRANSITION_VERSION, STAGED_STOP_VERSION


def measured(step, **patch):
    sample = Sample(step * 0.005, (0, 0, 0), (0, 0, 0), 0, 0, 0, 0, 0, 0, 2,
        True, True, True, False, 1)
    return replace(sample, **patch)


class NativeReleaseDwellTests(unittest.TestCase):
    def make(self):
        return NativeReleaseDwell(physics_dt_s=0.005, min_contact_n=Thresholds().min_contact_n)

    def test_one_clear_physics_sample_never_freezes_native_policy(self):
        dwell = self.make()
        dwell.observe(measured(0))
        self.assertFalse(dwell.ready)
        dwell.observe(measured(1, right_grasp_contact_n=0.57))
        for step in range(2, 100):
            dwell.observe(measured(step, right_grasp_contact_n=0.57))
        self.assertFalse(dwell.ready)
        self.assertIsNone(dwell.snapshot()["releaseSinceSimTimeS"])
        self.assertEqual(dwell.snapshot()["dwellResets"], 1)

    def test_continuous_real_quarter_second_release_is_diagnostic_not_transition_authority(self):
        dwell = self.make()
        for step in range(50):
            dwell.observe(measured(step))
            self.assertFalse(dwell.ready)
        dwell.observe(measured(50))
        self.assertTrue(dwell.ready)
        report = dwell.snapshot()
        self.assertEqual(report["continuousReleaseS"], 0.25)
        self.assertEqual(report["actualPhysicsSamplesObserved"], 51)
        self.assertEqual(report["algorithm"], RELEASE_TRANSITION_VERSION)
        self.assertFalse(report["fingerOpenCommandIssued"])
        self.assertFalse(report["finalAcceptanceThresholdsChanged"])
        self.assertFalse(report["authorizesPolicyToHoldTransition"])
        self.assertEqual(Thresholds().release_settle_s, 0.5)

    def test_sub_control_step_recontact_resets_even_when_endpoints_are_clear(self):
        dwell = self.make()
        for step in range(49):
            dwell.observe(measured(step))
        # Control endpoints at samples 48 and 52 are both clear. Sampling only
        # those endpoints would wrongly bridge the real contact at sample 49.
        dwell.observe(measured(49, left_grasp_contact_n=0.1))
        for step in range(50, 100):
            dwell.observe(measured(step))
            self.assertFalse(dwell.ready)
        dwell.observe(measured(100))
        self.assertTrue(dwell.ready)
        self.assertEqual(dwell.snapshot()["releaseSinceSimTimeS"], 0.25)

    def test_recontact_late_in_same_control_step_cancels_ready_flag(self):
        dwell = self.make()
        for step in range(51):
            dwell.observe(measured(step))
        self.assertTrue(dwell.ready)
        dwell.observe(measured(51, right_grasp_contact_n=0.2))
        dwell.observe(measured(52))
        self.assertFalse(dwell.ready)

    def test_missing_physics_interval_does_not_invent_continuous_release(self):
        dwell = self.make()
        for step in range(40):
            dwell.observe(measured(step))
        dwell.observe(measured(42))
        self.assertFalse(dwell.ready)
        self.assertEqual(dwell.snapshot()["releaseSinceSimTimeS"], 0.21)

    def test_containment_or_support_loss_resets_dwell(self):
        for patch in ({"object_contained": False}, {"destination_contact_n": 0},
                      {"left_grasp_contact_n": 0.1}, {"right_grasp_contact_n": 0.1}):
            with self.subTest(patch=patch):
                dwell = self.make()
                for step in range(50):
                    dwell.observe(measured(step))
                dwell.observe(measured(50, **patch))
                self.assertFalse(dwell.ready)
                self.assertIsNone(dwell.snapshot()["releaseSinceSimTimeS"])

    def test_replayed_or_nonmonotonic_sample_is_not_accepted(self):
        dwell = self.make()
        dwell.observe(measured(1))
        with self.assertRaises(ValueError):
            dwell.observe(measured(1))
        with self.assertRaises(ValueError):
            dwell.observe(measured(0))


class NativeReleaseStopReadinessTests(unittest.TestCase):
    def make(self):
        return NativeReleaseStopReadiness(physics_dt_s=0.005, thresholds=Thresholds())

    def test_half_second_released_object_plus_current_body_limits_is_only_stop_readiness(self):
        readiness = self.make()
        for step in range(101):
            readiness.observe(measured(step, upper_body_max_joint_speed_rps=0.841))
            self.assertFalse(readiness.ready)
        readiness.observe(measured(101, upper_body_max_joint_speed_rps=0.19))
        self.assertTrue(readiness.ready)
        report = readiness.snapshot()
        self.assertEqual(report["algorithm"], STAGED_STOP_VERSION)
        self.assertGreaterEqual(report["continuousObjectReleaseS"], 0.5)
        self.assertFalse(report["authorizesSuccessfulReceipt"])
        self.assertFalse(report["finalAcceptanceThresholdsChanged"])
        self.assertFalse(report["fingerOpenCommandIssued"])
        self.assertEqual(report["existingWitnessThresholds"], vars(Thresholds()))

    def test_quarter_second_clear_hands_is_never_enough_even_with_stationary_body(self):
        readiness = self.make()
        for step in range(100):
            readiness.observe(measured(step))
            self.assertFalse(readiness.ready)
        readiness.observe(measured(100))
        self.assertTrue(readiness.ready)

    def test_current_linear_angular_and_upper_joint_motion_each_blocks_request(self):
        for field, velocity in (("robot_linear_speed_mps", 0.10001),
                ("robot_angular_speed_rps", 0.20001), ("upper_body_max_joint_speed_rps", 0.20001)):
            with self.subTest(field=field):
                readiness = self.make()
                for step in range(101):
                    readiness.observe(measured(step, **{field: velocity}))
                self.assertFalse(readiness.ready)
                readiness.observe(measured(101))
                self.assertTrue(readiness.ready)

    def test_every_object_release_component_resets_continuity(self):
        for patch in ({"object_contained": False}, {"destination_contact_n": 0.099},
                {"left_grasp_contact_n": 0.1}, {"right_grasp_contact_n": 0.1},
                {"object_speed_mps": 0.10001}):
            with self.subTest(patch=patch):
                readiness = self.make()
                for step in range(101):
                    readiness.observe(measured(step))
                self.assertTrue(readiness.ready)
                readiness.observe(measured(101, **patch))
                for step in range(102, 202):
                    readiness.observe(measured(step))
                    self.assertFalse(readiness.ready)
                readiness.observe(measured(202))
                self.assertTrue(readiness.ready)

    def test_missing_or_replayed_physics_never_invents_release_dwell(self):
        readiness = self.make()
        for step in range(80):
            readiness.observe(measured(step))
        readiness.observe(measured(81))
        self.assertFalse(readiness.ready)
        self.assertEqual(readiness.snapshot()["objectReleaseSinceSimTimeS"], 0.405)
        with self.assertRaisesRegex(ValueError, "non-monotonic"):
            readiness.observe(measured(81))

    def test_invalid_actual_sample_or_thresholds_rejected(self):
        for patch in ({"upper_body_max_joint_speed_rps": float("nan")},
                {"object_speed_mps": -1}, {"attachment_present": True},
                {"gravity_enabled": False}, {"object_dynamic": False}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                self.make().observe(measured(0, **patch))
        with self.assertRaises(ValueError):
            NativeReleaseStopReadiness(physics_dt_s=0.005, thresholds=replace(Thresholds(), release_settle_s=0))


if __name__ == "__main__":
    unittest.main()
