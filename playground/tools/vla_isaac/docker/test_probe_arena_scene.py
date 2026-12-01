"""Pure contract tests; run with the pinned image's /isaac-sim/python.sh."""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import torch

from probe_arena_scene import concrete_path, contact_recipe, finite_list, hold_action, write_result


class ProbeContractTests(unittest.TestCase):
    def setUp(self):
        # Deliberately reverse the WBC order. The hold must remain in SIM order.
        names = [f"joint_{index}" for index in range(43)]
        self.joints = torch.arange(43, dtype=torch.float32).reshape(1, 43) / 100
        self.robot = SimpleNamespace(joint_names=names, data=SimpleNamespace(joint_pos=self.joints))
        self.term = SimpleNamespace(action_dim=50, wbc_g1_joints_order=dict(zip(names, reversed(range(43)))))

    def test_hold_is_measured_sim_order_and_nonzero_height(self):
        action = hold_action(self.robot, self.term, torch)
        self.assertEqual(tuple(action.shape), (1, 50))
        self.assertTrue(torch.equal(action[:, :43], self.joints))
        self.assertEqual(action[0, 43:].tolist(), [0, 0, 0, 0.75, 0, 0, 0])
        action[0, 0] = 4
        self.assertEqual(self.joints[0, 0].item(), 0)

    def test_wrong_joint_set_or_dimension_fails_closed(self):
        self.term.action_dim = 35
        with self.assertRaises(RuntimeError):
            hold_action(self.robot, self.term, torch)
        self.term.action_dim = 50
        self.robot.joint_names[0] = "wrong_joint"
        with self.assertRaises(RuntimeError):
            hold_action(self.robot, self.term, torch)

    def test_nonfinite_measurement_fails(self):
        with self.assertRaises(RuntimeError):
            finite_list(torch.tensor([float("nan")]))
        self.robot.data.joint_pos[0, 3] = float("inf")
        with self.assertRaises(RuntimeError):
            hold_action(self.robot, self.term, torch)

    def test_recipe_uses_actual_rigid_paths_and_has_no_force_claim(self):
        object_path = "/World/envs/env_0/brown_box/BoxRigidBody"
        get_config = lambda contact_against_prim_paths: SimpleNamespace(
            prim_path="{ENV_REGEX_NS}/brown_box/BoxRigidBody", filter_prim_paths_expr=contact_against_prim_paths
        )
        builder = SimpleNamespace(arena_env=SimpleNamespace(task=SimpleNamespace(
            pick_up_object=SimpleNamespace(get_contact_sensor_cfg=get_config))))
        robot = {"rigidBodies": [
            {"path": "/World/envs/env_0/Robot/left_hand_index_1_link", "enabled": True},
            {"path": "/World/envs/env_0/Robot/right_hand_thumb_0_link", "enabled": True},
        ]}
        box = {"rigidBodies": [{"path": object_path}]}
        destination = {"rigidBodies": [], "enabledColliders": ["/World/envs/env_0/blue_sorting_bin/Mesh"]}
        recipe = contact_recipe(builder, robot, box, destination)
        self.assertEqual(recipe["objectSensorPrimPath"], object_path)
        self.assertEqual(recipe["status"], "discovered-not-installed")
        self.assertFalse(recipe["forcesMeasured"])
        self.assertEqual(len(recipe["filterPrimPathsExpr"]), 3)
        robot["rigidBodies"].pop()
        with self.assertRaises(RuntimeError):
            contact_recipe(builder, robot, box, destination)

    def test_failure_artifact_replaces_prior_result(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            write_result(output, {"status": "running"})
            write_result(output, {"status": "failed", "physicalDemoAccepted": False})
            result = json.loads((output / "arena-scene-readiness.json").read_text())
            self.assertEqual(result["status"], "failed")
            self.assertFalse(result["physicalDemoAccepted"])
            self.assertFalse((output / "arena-scene-readiness.json.tmp").exists())

    def test_concrete_env_path(self):
        self.assertEqual(concrete_path("/World/envs/env_.*/Robot"), "/World/envs/env_0/Robot")


if __name__ == "__main__":
    unittest.main()
