"""Pure contact-runner boundary tests; run inside pinned Arena Docker only."""

from copy import deepcopy
from dataclasses import replace
import json
import math
from pathlib import Path
import tempfile
from types import SimpleNamespace as NS
import unittest

import torch

from probe_vla_contacts import (
    attachment_audit, configure_contacts, configure_support_sleep, contact_paths, contained_in_shallow_bin,
    geometry_corners_in_physics_frame, grasp_aware_hold,
    inverse_rotate, release_observed, rotate_vector, write_result,
)
from vla_isaac.evidence import Sample


def readiness():
    return {"status": "passed", "environment": "galileo_g1_locomanip_pick_and_place",
            "contactWitnessPreparation": {
                "objectSensorPrimPath": "/World/envs/env_0/brown_box/Geometry/body",
                "leftHandRigidBodyPaths": ["/World/envs/env_0/Robot/left_hand_index_0_link"],
                "rightHandRigidBodyPaths": ["/World/envs/env_0/Robot/right_hand_index_0_link"],
                "destinationFilterPaths": ["/World/envs/env_0/blue_sorting_bin/Geometry/body"]}}


class ContactProbeTests(unittest.TestCase):
    def test_exact_disjoint_filter_groups_and_no_missing_readiness(self):
        path, filters, groups = contact_paths(readiness())
        self.assertEqual(len(filters), 3)
        self.assertEqual(groups["destinationFilterPaths"], [2])
        self.assertTrue(path.startswith("/World/envs/env_0/brown_box/"))
        for modify in (
            lambda r: r.update(status="failed"),
            lambda r: r["contactWitnessPreparation"].update(leftHandRigidBodyPaths=[]),
            lambda r: r["contactWitnessPreparation"].update(leftHandRigidBodyPaths=["/World/envs/env_0/Robot/.*"]),
            lambda r: r["contactWitnessPreparation"].update(rightHandRigidBodyPaths=r["contactWitnessPreparation"]["leftHandRigidBodyPaths"]),
        ):
            broken = readiness()
            modify(broken)
            with self.assertRaises(ValueError):
                contact_paths(broken)

    def test_only_targeted_terminations_disabled_and_sensor_added_before_make(self):
        sentinel = object()
        cfg = NS(sim=NS(device="cuda:0"), seed=None, decimation=4,
                 scene=NS(num_envs=6, brown_box=NS(spawn=NS(activate_contact_sensors=True)),
                          blue_sorting_bin=NS(spawn=NS(rigid_props=None)),
                          robot_head_cam=NS(data_types=["rgb"])),
                 terminations=NS(success=sentinel, time_out=sentinel, object_dropped=sentinel, unrelated=sentinel))
        sensor = NS(prim_path="{ENV_REGEX_NS}/brown_box/Geometry/body")
        builder = NS(arena_env=NS(task=NS(pick_up_object=NS(get_contact_sensor_cfg=lambda filters: sensor))))
        setup = configure_contacts(cfg, builder, readiness(), NS(device="cpu", seed=42))
        self.assertEqual(cfg.sim.device, "cpu")
        self.assertEqual(cfg.seed, 42)
        self.assertEqual(cfg.scene.num_envs, 1)
        self.assertEqual(cfg.scene.robot_head_cam.data_types, ["rgb", "distance_to_image_plane"])
        self.assertIs(cfg.scene.object_contact, sensor)
        self.assertEqual(sensor.history_length, 4)
        self.assertEqual(sensor.update_period, 0)
        for name in setup["disabledAutoResetTerms"]:
            self.assertIsNone(getattr(cfg.terminations, name))
        self.assertIs(cfg.terminations.unrelated, sentinel)
        self.assertFalse(setup["supportSleep"]["enabled"])

    def test_default_sleep_condition_is_not_changed(self):
        original = NS(sleep_threshold=0.001, disable_gravity=False, linear_damping=0.3)
        cfg = NS(scene=NS(brown_box=NS(spawn=NS(rigid_props=original)),
                          blue_sorting_bin=NS(spawn=NS(rigid_props=None))))
        report = configure_support_sleep(cfg, False)
        self.assertIs(cfg.scene.brown_box.spawn.rigid_props, original)
        self.assertIsNone(cfg.scene.blue_sorting_bin.spawn.rigid_props)
        self.assertFalse(report["measurementConditionChanged"])
        self.assertEqual(report["bodies"]["brown_box"]["originalConfiguredSleepThreshold"], 0.001)
        self.assertIsNone(report["bodies"]["brown_box"]["requestedSleepThresholdOverride"])

    def test_explicit_no_sleep_only_changes_two_sleep_thresholds(self):
        original = NS(sleep_threshold=0.001, disable_gravity=False, linear_damping=0.3,
                      kinematic_enabled=False, solver_position_iteration_count=4)
        robot = NS(spawn=NS(rigid_props=NS(sleep_threshold=0.02)))
        cfg = NS(scene=NS(brown_box=NS(spawn=NS(rigid_props=original)),
                          blue_sorting_bin=NS(spawn=NS(rigid_props=None)), robot=robot))
        report = configure_support_sleep(cfg, True, rigid_props_factory=lambda **values: NS(**values))
        actual = cfg.scene.brown_box.spawn.rigid_props
        self.assertEqual(actual.sleep_threshold, 0)
        self.assertEqual(original.sleep_threshold, 0.001)
        self.assertEqual({key: value for key, value in vars(actual).items() if key != "sleep_threshold"},
                         {key: value for key, value in vars(original).items() if key != "sleep_threshold"})
        self.assertEqual(vars(cfg.scene.blue_sorting_bin.spawn.rigid_props), {"sleep_threshold": 0.0})
        self.assertIs(cfg.scene.robot, robot)
        self.assertEqual(robot.spawn.rigid_props.sleep_threshold, 0.02)
        self.assertTrue(report["measurementConditionChanged"])

    def test_grasp_aware_hold_never_opens_hand_and_preserves_native_height_rpy(self):
        names = [f"joint_{index}" for index in range(43)]
        current = torch.linspace(-0.5, 0.5, 43).reshape(1, 43)
        robot = NS(joint_names=names, data=NS(joint_pos=current))
        term = NS(action_dim=50, wbc_g1_joints_order=dict(zip(names, reversed(range(43)))))
        native = torch.ones((1, 50))
        native[:, 46:] = torch.tensor([[0.42, 0.1, -0.3, 0.5]])
        original = native.clone()
        result = grasp_aware_hold(robot, term, native, torch)
        self.assertTrue(torch.equal(result[:, :43], current))
        self.assertEqual(result[:, 43:46].tolist(), [[0, 0, 0]])
        self.assertTrue(torch.equal(result[:, 46:], native[:, 46:]))
        self.assertTrue(torch.equal(native, original))
        native[0, 46] = 0
        with self.assertRaises(ValueError):
            grasp_aware_hold(robot, term, native, torch)

    def test_shallow_bin_footprint_support_geometry_not_centroid_proximity(self):
        corners = [(x, y, z) for x in (-0.1, 0.1) for y in (-0.1, 0.1) for z in (-0.1, 0.1)]
        bounds = {"min": [-0.4, -0.25, 0], "max": [0.4, 0.25, 0.05]}
        identity = [1, 0, 0, 0]
        contained, geometry = contained_in_shallow_bin(corners, [0, 0, 0.11], identity, [0, 0, 0], identity, bounds)
        self.assertTrue(contained)
        self.assertGreater(geometry["boxMaxInBinFrame"][2], bounds["max"][2])
        self.assertFalse(contained_in_shallow_bin(corners, [0, 0, 0.4], identity, [0, 0, 0], identity, bounds)[0])
        self.assertFalse(contained_in_shallow_bin(corners, [0.33, 0, 0.11], identity, [0, 0, 0], identity, bounds)[0])
        self.assertFalse(contained_in_shallow_bin(corners, [0, 0, -0.3], identity, [0, 0, 0], identity, bounds)[0])

    def test_geometry_rotation_roundtrip_and_invalid_quaternion(self):
        quat = (math.cos(0.3), 0, 0, math.sin(0.3))
        original = (1.2, -0.3, 0.5)
        actual = inverse_rotate(quat, rotate_vector(quat, original))
        for want, got in zip(original, actual):
            self.assertAlmostEqual(want, got)
        with self.assertRaises(ValueError):
            rotate_vector([0, 0, 0, 0], original)

    def test_release_needs_measured_support_and_both_hands_clear(self):
        sample = Sample(1, (0, 0, 0), (0, 0, 0), 0, 0, 0, 0, 0, 0, 2,
                        True, True, True, False, 3)
        self.assertTrue(release_observed(sample, 0.1))
        for patch in ({"left_grasp_contact_n": 0.2}, {"right_grasp_contact_n": 0.2},
                      {"destination_contact_n": 0}, {"object_contained": False}):
            self.assertFalse(release_observed(replace(sample, **patch), 0.1))

    def test_durable_failure_is_not_a_success_receipt(self):
        with tempfile.TemporaryDirectory() as directory:
            output = Path(directory)
            write_result(output, {"status": "sampling", "physicalDemoAccepted": False})
            write_result(output, {"status": "failed", "physicalDemoAccepted": False, "harnessAccepted": False})
            result = json.loads((output / "physical-contacts.json").read_text())
            self.assertEqual(result["status"], "failed")
            self.assertFalse(result["physicalDemoAccepted"])
            self.assertFalse(result["harnessAccepted"])

    def test_actual_usd_geometry_preserves_scale_and_ignores_stale_translation(self):
        try:
            from pxr import Gf, Usd, UsdGeom, UsdPhysics
        except ImportError:
            self.skipTest("Pure USD libraries not exposed in this invocation")
        stage = Usd.Stage.CreateInMemory()
        root = UsdGeom.Xform.Define(stage, "/Object")
        root.AddTranslateOp().Set(Gf.Vec3d(10, -5, 0.8))
        root.AddScaleOp().Set(Gf.Vec3f(4, 2, 1))
        body = UsdGeom.Xform.Define(stage, "/Object/Body")
        UsdPhysics.RigidBodyAPI.Apply(body.GetPrim())
        cube = UsdGeom.Cube.Define(stage, "/Object/Body/Shape")
        cube.GetSizeAttr().Set(0.2)
        metadata = {"geometries": [{"path": "/Object/Body/Shape", "type": "Cube"}]}
        points = geometry_corners_in_physics_frame(stage, metadata, "/Object/Body", [1, 0, 0, 0])
        for axis, half_extent in enumerate((0.4, 0.2, 0.1)):
            self.assertAlmostEqual(max(point[axis] for point in points), half_extent)
            self.assertAlmostEqual(min(point[axis] for point in points), -half_extent)

    def test_actual_usd_attachment_constraint_is_detected(self):
        try:
            from pxr import Sdf, Usd, UsdGeom, UsdPhysics
        except ImportError:
            self.skipTest("Pure USD libraries not exposed in this invocation")
        stage = Usd.Stage.CreateInMemory()
        UsdGeom.Xform.Define(stage, "/Object")
        UsdGeom.Xform.Define(stage, "/Hand")
        self.assertEqual(attachment_audit(stage, "/Object")["attachments"], [])
        joint = UsdPhysics.FixedJoint.Define(stage, "/Constraint")
        joint.CreateBody0Rel().SetTargets([Sdf.Path("/Object")])
        joint.CreateBody1Rel().SetTargets([Sdf.Path("/Hand")])
        self.assertEqual(len(attachment_audit(stage, "/Object")["attachments"]), 1)
        joint.GetJointEnabledAttr().Set(False)
        self.assertEqual(attachment_audit(stage, "/Object")["attachments"], [])


if __name__ == "__main__":
    unittest.main()
