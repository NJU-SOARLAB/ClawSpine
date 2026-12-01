"""CPU/mock wiring tests. These do not constitute a robot grasp pilot."""
from copy import deepcopy
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.reflex_registry import ReflexRegistry, RegisteredReflexSegment, validate_reflex_request
from vla_isaac.unified_transport import UnifiedState
from scene_configuration import load_scene_configuration
from robot_observations import local_box_corners, world_box, observe_robot_kinematics, jacobian_at_link_origin
from test_unified_scene import command


SOURCE = '''def step(observation, elapsed_s, parameters):
    return {"upperJointPositions": {"arm": parameters.get("target", 0.5)},
        "velocity": {"frame": "body", "vx": elapsed_s, "vy": 0., "wz": 0.}}
'''


class ReflexTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "controller.py").write_text(SOURCE)
        self.registry = ReflexRegistry(self.root)
        self.request = {"reflex": {"name": "test", "parameters": {"target": .5}}, "durationMs": 40}
        self.description = {"jointLimits": {"arm": {"lower": -2., "upper": 2.}},
            "experimentLimits": {"maxJointSpeedRadps": .5, "maxDurationMs": 2000,
                "maxTranslationMps": .25, "maxYawRateRadps": .4}}

    def tearDown(self):
        self.temp.cleanup()

    def load(self):
        return self.registry.register({"name": "test", "sourcePath": "controller.py"})

    def test_registered_source_is_sha_versioned(self):
        metadata = self.load()
        self.assertEqual(metadata["version"], metadata["sourceSha256"])
        self.assertEqual(len(metadata["version"]), 64)
        self.assertEqual(self.registry.list()["modules"], [metadata])

    def test_active_version_survives_replace_and_unregister(self):
        original = self.load()
        active = self.registry.resolve({"name": "test"})
        (self.root / "controller.py").write_text(SOURCE.replace("0.5", "0.2"))
        changed = self.load()
        self.assertNotEqual(original["version"], changed["version"])
        self.registry.unregister({"name": "test"})
        self.assertEqual(active["step"]({}, 0, {})["upperJointPositions"]["arm"], .5)
        self.assertEqual(self.registry.list()["modules"], [])

    def test_missing_and_wrong_version_rejected(self):
        self.load()
        for ref in ({"name": "absent"}, {"name": "test", "version": "old"}):
            with self.assertRaises(ValueError):
                self.registry.resolve(ref)

    def test_source_resolves_inside_workspace(self):
        for source in ("../outside.py", "/etc/passwd", "missing.py"):
            with self.assertRaises(ValueError):
                self.registry.register({"name": "test", "sourcePath": source})

    def test_load_error_is_recoverable_and_keeps_previous(self):
        initial = self.load()
        (self.root / "controller.py").write_text("def broken(")
        with self.assertRaisesRegex(ValueError, "load failed: SyntaxError"):
            self.load()
        self.assertEqual(self.registry.list()["modules"][0]["version"], initial["version"])

    def test_real_tick_calls_local_code_and_uses_configured_slew(self):
        self.load()
        segment = RegisteredReflexSegment(self.request, self.registry.resolve({"name": "test"}),
            ["arm", *["joint" + str(i) for i in range(42)]], [0.] * 50, self.description)
        observation = {"joints": {"arm": {"position": 0.}}}
        first, second = segment.next_action(observation), segment.next_action(observation)
        self.assertAlmostEqual(first[0], .01)
        self.assertAlmostEqual(second[0], .02)
        self.assertEqual(first[43], 0.)
        self.assertEqual(second[43], .02)
        self.assertTrue(segment.complete)
        self.assertEqual(observation, {"joints": {"arm": {"position": 0.}}})

    def test_wire_shapes_are_mutually_exclusive(self):
        with self.assertRaises(ValueError):
            validate_reflex_request({**self.request, "velocity": {}})
        with self.assertRaises(ValueError):
            validate_reflex_request({**self.request, "durationMs": 21})

    def test_registered_crouch_output_reaches_native_posture_channels_with_slew(self):
        self.description["experimentLimits"].update(maxPelvisSpeedMps=.2, maxTorsoSpeedRadps=.5)
        module = {"step": lambda o, t, p: {"upperJointPositions": {},
            "velocity": {"frame": "body", "vx": 0, "vy": 0, "wz": 0},
            "bodyPosture": {"pelvisHeightM": .35, "torsoOrientationRpy": {"roll": .1, "pitch": -.2, "yaw": 0}}}}
        initial = [0.] * 43 + [0, 0, 0, .75, 0, 0, 0]
        segment = RegisteredReflexSegment(self.request, module, ["arm", *["joint" + str(i) for i in range(42)]], initial, self.description)
        first = segment.next_action({"joints": {"arm": {"position": 0.}}})
        self.assertAlmostEqual(first[46], .746)
        self.assertAlmostEqual(first[47], .01)
        self.assertAlmostEqual(first[48], -.01)
        self.assertEqual(first[:43], initial[:43])
        module["step"] = lambda o, t, p: {"upperJointPositions": {}, "velocity": {"frame": "body", "vx": .1, "vy": 0, "wz": 0}}
        second = segment.next_action({"joints": {"arm": {"position": 0.}}})
        self.assertEqual(second[46:50], first[46:50])

    def test_controller_error_is_not_synthesized_action(self):
        (self.root / "controller.py").write_text("def step(o,t,p):\n    raise RuntimeError('controller bug')\n")
        self.load()
        segment = RegisteredReflexSegment(self.request, self.registry.resolve({"name": "test"}),
            ["arm", *["joint" + str(i) for i in range(42)]], [0.] * 50, self.description)
        with self.assertRaisesRegex(RuntimeError, "controller bug"):
            segment.next_action({"joints": {"arm": {"position": 0.}}})
        self.assertEqual(segment.completed_steps, 0)

    def test_admission_pins_callable_and_archives_exact_source(self):
        output = self.root / "output"
        state = UnifiedState("g1", "scene", "run", output)
        try:
            state.enable_reflexes(self.root)
            metadata = state.register_reflex({"name": "test", "sourcePath": "controller.py"})
            state.description, state.snapshot = {"skills": ["whole_body"]}, {}
            value = command()
            value.update(skill="whole_body", request=self.request, maxPolicyQueries=0)
            receipt = state.execute(value)
            self.assertEqual(receipt["request"]["reflex"]["version"], metadata["version"])
            self.assertNotIn("_reflexModule", receipt)
            self.assertEqual((output / "low-reflex-sources" / (metadata["version"] + ".py")).read_text(), SOURCE)
            state.unregister_reflex({"name": "test"})
            self.assertTrue(callable(state.execution["_reflexModule"]["step"]))
        finally:
            state.events.close()
            state.audit.close()


class SceneTests(unittest.TestCase):
    def test_shipped_scene_has_only_original_box_and_bin_no_task_program(self):
        path = Path(__file__).resolve().parents[1] / "scenes" / "galileo-single-box.json"
        data, identity = load_scene_configuration(path)
        self.assertEqual(data["background"], {"registryName": "galileo_locomanip"})
        self.assertEqual([o["name"] for o in data["objects"]], ["brown_box", "blue_sorting_bin"])
        self.assertEqual(len(identity["configurationSha256"]), 64)
        self.assertNotIn("task", data)

    def test_duplicate_object_does_not_override_scene_or_robot(self):
        path = Path(__file__).resolve().parents[1] / "scenes" / "galileo-single-box.json"
        data, _ = load_scene_configuration(path)
        data["objects"][0]["name"] = "robot"
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "scene.json"
            file.write_text(json.dumps(data))
            with self.assertRaises(ValueError):
                load_scene_configuration(file)

    def test_observed_box_bounds_follow_physics_pose_not_stale_usd(self):
        bounds = {"min": [-.1, -.2, -.3], "max": [.1, .2, .3]}
        corners = local_box_corners(bounds, [0, 0, 0], [1, 0, 0, 0])
        result = world_box(corners, [1, 2, 3], [1, 0, 0, 0])
        self.assertEqual(result, {"min": [.9, 1.8, 2.7], "max": [1.1, 2.2, 3.3]})

    def test_floating_base_jacobian_uses_actual_upper_columns_and_link_origin_velocities(self):
        try:
            import torch
        except ImportError:
            self.skipTest("CPU Torch unavailable")
        raw = torch.arange(2 * 6 * 8, dtype=torch.float32).reshape((1, 2, 6, 8))
        robot = SimpleNamespace(joint_names=["leg", "arm"], body_names=["pelvis", "left_hand_palm_link"],
            is_fixed_base=False, root_physx_view=SimpleNamespace(get_jacobians=lambda: raw),
            data=SimpleNamespace(body_pos_w=torch.ones((1, 2, 3)), body_quat_w=torch.tensor([[[1., 0, 0, 0]] * 2]),
                body_com_pos_w=torch.ones((1, 2, 3)),
                body_link_lin_vel_w=torch.ones((1, 2, 3)), body_link_ang_vel_w=torch.zeros((1, 2, 3))))
        result = observe_robot_kinematics(robot, ["arm"])
        self.assertEqual(result["jacobians"]["jointNames"], ["arm"])
        self.assertEqual(result["jacobians"]["values"]["left_hand_palm_link"], raw[0, 1, :, 7:8].tolist())
        self.assertEqual(result["links"]["left_hand_palm_link"]["linearVelocity"], [1, 1, 1])

    def test_com_jacobian_translation_for_known_rotating_link(self):
        import torch
        # A Z-rotating link has zero origin velocity and COM velocity +Y*r.
        raw = torch.tensor([[0.], [.06215], [0.], [0.], [0.], [1.]])
        corrected = jacobian_at_link_origin(raw, [.06215, 0., 0.])
        self.assertTrue(torch.allclose(corrected[:3], torch.zeros((3, 1)), atol=1e-8))
        self.assertTrue(torch.equal(corrected[3:], raw[3:]))
        self.assertAlmostEqual(float(raw[1, 0]), .06215, places=7)


if __name__ == "__main__":
    unittest.main()
