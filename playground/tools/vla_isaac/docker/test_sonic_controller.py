"""CPU wire/ordering tests. Real release inference is opt-in, never physics proof."""
from pathlib import Path
import os
import sys
import tempfile
import unittest

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.sonic_controller import (ACTION_SCALE, BODY_FROM_ISAAC, BODY_NAMES, DEFAULT_BODY,
    ISAAC_FROM_BODY, MODEL_FILES, SonicController, encoder_observation, rotation, sample_motion)
from vla_isaac.whole_body import describe_whole_body

FINGERS = [f"{side}_hand_{joint}_joint" for side in ("left", "right")
    for joint in ("index_0", "index_1", "middle_0", "middle_1", "thumb_0", "thumb_1", "thumb_2")]
# Deliberately not the policy or URDF order: mappings must come from joint names.
NAMES = list(reversed(list(BODY_NAMES) + FINGERS))


def measured_state():
    q = np.zeros(43)
    q[[NAMES.index(name) for name in BODY_NAMES]] = DEFAULT_BODY
    return q


class FakeModel:
    def __init__(self, name):
        self.name, self.inputs = name, []

    def run(self, names, values):
        self.inputs.append(values)
        if self.name == "planner":
            motion = np.tile(np.r_[0, 0, .75, 1, 0, 0, 0, DEFAULT_BODY], (1, 64, 1)).astype(np.float32)
            return [motion, np.array([64], np.int32)]
        if self.name == "encoder":
            return [np.zeros((1, 64), np.float32)]
        return [np.arange(29, dtype=np.float32)[None]/100]


class SonicControllerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.models = {}
        for name, relative in MODEL_FILES.items():
            path = Path(self.temp.name, relative)
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(name.encode())
            self.models[path] = FakeModel(name)
        self.controller = SonicController(self.temp.name, NAMES, session_factory=lambda path: self.models[path])

    def tearDown(self):
        self.temp.cleanup()

    def test_exact_named_body_mapping_and_fingers_keep_physical_targets(self):
        q = measured_state()
        action = np.r_[q, .1, -.1, .2, .75, 0, 0, 0]
        action[NAMES.index(FINGERS[0])] = .3
        targets = self.controller.step(q, np.zeros(43), [1, 0, 0, 0], [0, 0, 0], action)
        np.testing.assert_allclose(targets[self.controller.body_indices],
            DEFAULT_BODY + np.arange(29)[BODY_FROM_ISAAC]/100*ACTION_SCALE, atol=1e-8)
        self.assertEqual(targets[NAMES.index(FINGERS[0])], .3)
        self.assertEqual(len(self.controller.upper_names), 31)
        self.assertEqual(self.controller.inference_counts, {"planner": 1, "encoder": 1, "decoder": 1})

    def test_g1_encoder_modes_history_and_body_frame_measurements(self):
        q = measured_state()
        action = np.r_[q, 0, 0, 0, .75, 0, 0, 0]
        action[NAMES.index("left_elbow_joint")] = .9
        self.controller.step(q, np.ones(43)*.2, [1, 0, 0, 0], [1, 2, 3], action)
        encoded = self.controller.models["encoder"].inputs[-1]["obs_dict"]
        elbow_index = list(ISAAC_FROM_BODY).index(list(BODY_NAMES).index("left_elbow_joint"))
        self.assertAlmostEqual(encoded[0, 4+elbow_index], .9, places=6)
        self.assertFalse(encoded[0, :4].any())
        self.assertFalse(encoded[0, 584:601].any())
        self.assertFalse(encoded[0, 661:].any())
        decoded = self.controller.models["decoder"].inputs[-1]["obs_dict"]
        self.assertEqual(decoded.shape, (1, 994))
        np.testing.assert_allclose(decoded[0, 64:94], [1, 2, 3]*10)
        np.testing.assert_allclose(decoded[0, 94:384], 0)
        np.testing.assert_allclose(decoded[0, -30:], [0, 0, -1]*10)

    def test_cancel_zero_velocity_is_seen_on_next_control_tick(self):
        q = measured_state()
        action = np.r_[q, .2, 0, 0, .75, 0, 0, 0]
        self.controller.step(q, np.zeros(43), [1, 0, 0, 0], [0, 0, 0], action)
        action[43:46] = 0
        self.controller.step(q, np.zeros(43), [1, 0, 0, 0], [0, 0, 0], action)
        planner_input = self.controller.models["planner"].inputs[-1]
        self.assertEqual(planner_input["mode"].item(), 0)
        self.assertEqual(planner_input["target_vel"].item(), 0)
        self.assertEqual(self.controller.inference_counts["planner"], 2)
        self.controller.reset()
        self.assertIsNone(self.controller.motion)
        self.assertFalse(self.controller.history[0])

    def test_invalid_embodiment_and_state_rejected(self):
        with self.assertRaisesRegex(ValueError, "43-joint"):
            SonicController(self.temp.name, list(BODY_NAMES))
        q = measured_state()
        with self.assertRaisesRegex(ValueError, "nonfinite"):
            self.controller.step(q, np.zeros(43), [1, 0, 0, 0], [0, float("nan"), 0], np.zeros(50))

    def test_pose_interpolation_does_not_cross_antipodal_quaternion_zero(self):
        qpos = np.tile(np.r_[0, 0, .75, 1, 0, 0, 0, DEFAULT_BODY], (2, 1))
        qpos[1, 3] = -1
        actual = sample_motion(qpos, [.5])
        np.testing.assert_allclose(rotation(actual[0, 3:7]), np.eye(3))

    def test_descriptor_reports_actual_controller_without_claiming_physics(self):
        described = describe_whole_body(NAMES, [[-3., 3.]]*43, self.controller.upper_names, controller="sonic")
        self.assertEqual(described["bodyPosture"]["controller"], "sonic")
        self.assertFalse(described["bodyPosture"]["physicalTaskSuccessVerified"])
        self.assertIn("SONIC", described["balance"])

    @unittest.skipUnless(os.environ.get("SONIC_MODEL_DIR"), "set SONIC_MODEL_DIR to test actual released ONNX files")
    def test_actual_release_encoder_decoder_and_planner_cpu_inference(self):
        controller = SonicController(os.environ["SONIC_MODEL_DIR"], NAMES)
        q = measured_state()
        action = np.r_[q, 0, 0, 0, .75, 0, 0, 0]
        for tick in range(3):
            action[43] = .15 if tick == 2 else 0
            result = controller.step(q, np.zeros(43), [1, 0, 0, 0], [0, 0, 0], action)
            self.assertTrue(np.isfinite(result).all())
            self.assertEqual(result.shape, (43,))
        self.assertEqual(controller.inference_counts, {"planner": 2, "encoder": 3, "decoder": 3})
        print("SONIC actual CPU model inference:", controller.inference_counts, controller.provenance["checkpoints"])


if __name__ == "__main__":
    unittest.main()
