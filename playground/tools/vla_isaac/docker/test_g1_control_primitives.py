"""Extraction equivalence and minimal deployment import tests (no simulator)."""
import ast
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest

from g1_control_primitives import UpperBodyHold, finite_list, hold_action, measured_body_posture


class TensorStub:
    def __init__(self, value):
        self.value = value

    def detach(self):
        return self

    def cpu(self):
        return self

    def tolist(self):
        return self.value


class G1ControlPrimitives(unittest.TestCase):
    def test_function_source_is_exact_unchanged_extraction(self):
        root = Path(__file__).resolve().parent
        sources = [(root / name).read_text() for name in ("probe_arena_scene.py", "g1_control_primitives.py")]
        parsed = [ast.parse(source) for source in sources]
        for name in ("finite_list", "hold_action"):
            functions = [next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == name) for tree in parsed]
            self.assertEqual(ast.dump(functions[0], include_attributes=False), ast.dump(functions[1], include_attributes=False))
            self.assertEqual(ast.get_source_segment(sources[0], functions[0]), ast.get_source_segment(sources[1], functions[1]))

    def test_finite_nested_measurement_preserved(self):
        value = [[1.25, -2, 0], [3.5, 4, 5]]
        self.assertEqual(finite_list(TensorStub(value)), value)

    def test_nonfinite_measurements_rejected(self):
        for value in (float("nan"), float("inf"), float("-inf")):
            with self.assertRaisesRegex(RuntimeError, "Non-finite"):
                finite_list(TensorStub([[0], [value]]))

    def test_hold_rejects_wrong_robot_joint_map(self):
        robot = SimpleNamespace(joint_names=["wrong"])
        term = SimpleNamespace(wbc_g1_joints_order={"wrong": 0}, action_dim=50)
        with self.assertRaisesRegex(RuntimeError, "43-joint"):
            hold_action(robot, term, None)

    def test_hold_rejects_wrong_native_dimension(self):
        names = [f"joint-{i}" for i in range(43)]
        robot = SimpleNamespace(joint_names=names)
        term = SimpleNamespace(wbc_g1_joints_order=dict(zip(names, range(43))), action_dim=49)
        with self.assertRaisesRegex(RuntimeError, "dimensions"):
            hold_action(robot, term, None)

    def test_retained_hold_copies_only_applied_upper_targets_and_cancel_clears_them(self):
        try:
            import torch
        except ImportError:
            self.skipTest("CPU Torch unavailable")
        names = [f"joint-{i}" for i in range(43)]
        robot = SimpleNamespace(joint_names=names, data=SimpleNamespace(joint_pos=torch.full((1, 43), .1)))
        term = SimpleNamespace(wbc_g1_joints_order=dict(zip(names, range(43))), action_dim=50)
        hold = UpperBodyHold(robot, term, torch, names[15:])
        self.assertTrue(torch.equal(hold.action()[:, :43], robot.data.joint_pos))
        applied = torch.full((1, 50), .4)
        hold.applied(applied)
        applied[:] = 1.5  # A later pending command must not mutate retained data.
        action = hold.action()
        self.assertTrue(torch.equal(action[:, :15], robot.data.joint_pos[:, :15]))
        self.assertTrue(torch.allclose(action[:, 15:43], torch.full((1, 28), .4)))
        self.assertEqual(action[0, 43:46].tolist(), [0., 0., 0.])
        self.assertTrue(torch.allclose(action[:, 46:50], torch.full((1, 4), .4)))
        hold.clear()
        self.assertTrue(torch.equal(hold.action()[:, :43], robot.data.joint_pos))
        self.assertTrue(torch.allclose(hold.action()[:, 46:50], torch.full((1, 4), .4)))

    def test_minimal_runtime_files_are_required_to_import_entrypoint(self):
        root = Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory() as temporary:
            deployment = Path(temporary)
            (deployment / "vla_isaac").mkdir()
            for name in ("serve_unified_scene.py", "g1_control_primitives.py", "scene_configuration.py", "robot_observations.py"):
                shutil.copyfile(root / name, deployment / name)
            for name in ("__init__.py", "unified_transport.py", "whole_body.py", "reflex_registry.py", "simulation_settings.py", "depth_geometry.py"):
                shutil.copyfile(root.parent / "vla_isaac" / name, deployment / "vla_isaac" / name)
            process = subprocess.run([sys.executable, "-I", "-c",
                "import sys; sys.path.insert(0,sys.argv[1]); import serve_unified_scene; "
                "assert 'probe_arena_scene' not in sys.modules; "
                "assert 'probe_vla_contacts' not in sys.modules; print('minimal deployment import passed')", temporary],
                capture_output=True, text=True, timeout=10, check=True)
            self.assertIn("minimal deployment import passed", process.stdout)

    def test_posture_reports_measured_height_separately_from_native_reference(self):
        import numpy as np
        robot = SimpleNamespace(data=SimpleNamespace(root_pos_w=np.array([[0, 0, -.3]])))
        term = SimpleNamespace(get_wbc_goal={"base_height_command": np.array([[.35]]),
            "torso_orientation_rpy_cmd": np.array([[0., .2, 0.]])})
        observation = measured_body_posture(robot, term, -.72)
        self.assertAlmostEqual(observation["pelvisHeightM"], .42)
        self.assertEqual(observation["command"]["pelvisHeightM"], .35)
        self.assertEqual(observation["command"]["torsoOrientationRpy"], {"roll": 0, "pitch": .2, "yaw": 0})


if __name__ == "__main__":
    unittest.main()
