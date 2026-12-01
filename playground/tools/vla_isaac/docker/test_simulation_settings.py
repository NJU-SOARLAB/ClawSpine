"""CPU-only preference/retention/projection contracts; not task success."""
from copy import deepcopy
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace as NS
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.simulation_settings import (DEFAULT_SETTINGS, LogSampler, merge_settings,
    public_reflex_observation, background_physics_enabled, robot_contact_observation)
from vla_isaac.depth_geometry import project_depth, camera_calibration, articulation_camera_pose
from vla_isaac.stereo_camera import DEFAULT_CAMERA, projection_spec, validate_rendered_fov, half_resolution, stereo_mounts, frame_key
from vla_isaac.unified_transport import UnifiedState
from serve_unified_scene import Recorder


class PreferenceContracts(unittest.TestCase):
    def test_defaults_are_compact_nonprivileged_and_agent_paced(self):
        value = merge_settings({})
        self.assertFalse(value["privilegedInfo"])
        self.assertFalse(value["logging"]["full"])
        self.assertFalse(value["asyncSimulation"])
        self.assertTrue(value["logging"]["lowFrequencyImages"])
        self.assertEqual(value["logging"]["lowFrequencyIntervalS"], 30)
        self.assertTrue(value["allowSimulationRestart"])
        self.assertEqual(value["renderQuality"], "performance")

    def test_partial_update_retains_other_channels(self):
        value = merge_settings({"logging": {"depth": False}, "observations": {"joints": False}})
        self.assertFalse(value["logging"]["depth"])
        self.assertTrue(value["logging"]["rgb"])
        self.assertFalse(value["observations"]["joints"])
        self.assertTrue(DEFAULT_SETTINGS["observations"]["joints"])

    def test_invalid_preference_not_silently_accepted(self):
        for patch in ({"asyncSimulation": "false"}, {"logging": {"unknown": True}},
                      {"renderQuality": "magic"}, {"logging": {"lowFrequencyIntervalS": 0}}):
            with self.assertRaises(ValueError):
                merge_settings(patch)

    def test_lr_has_robot_measurements_but_not_scene_oracles_by_default(self):
        original = {"objects": {"secret": [1, 2, 3]}, "sceneJoints": {"cupboard": .1},
                    "joints": {"arm": .4}, "pose": {"x": 1}, "contacts": {"left": 20},
                    "robotModel": {"jointFrames": []}, "kinematics": {"links": {"hand": {}}}}
        public = public_reflex_observation(original, DEFAULT_SETTINGS)
        self.assertNotIn("objects", public)
        self.assertNotIn("sceneJoints", public)
        self.assertEqual(public["joints"], original["joints"])
        self.assertEqual(public["pose"], original["pose"])
        self.assertEqual(public["robotModel"], original["robotModel"])
        self.assertIn("objects", original)
        self.assertIn("objects", public_reflex_observation(original, merge_settings({"privilegedInfo": True})))

    def test_lr_disabled_measurements_not_reintroduced_by_receipts(self):
        public = public_reflex_observation({"joints": {}, "bodyPosture": {}, "pose": {}, "kinematics": {},
            "contacts": {}, "execution": {"status": "stopped", "measurements": {"navigation": {"finalPose": {}}}}},
            merge_settings({"observations": {"joints": False, "odometry": False, "contacts": False}}))
        self.assertEqual(public, {"execution": {"status": "stopped"}})

    def test_odometry_disabled_removes_world_framed_kinematics(self):
        public = public_reflex_observation({"kinematics": {"frame": "world"}, "joints": {}},
            merge_settings({"observations": {"odometry": False}}))
        self.assertNotIn("kinematics", public)
        self.assertEqual(public["joints"], {})

    def test_contact_projection_reports_robot_reaction_not_remote_scene_pair(self):
        rows = {"private-box": {"available": True, "bodyNames": ["box"], "filterPrimPaths": ["/World/Robot/left_palm", "/World/blue_bin"],
            "forceMatrixWorldN": [[[1, 2, 3], [99, 88, 77]]]}}
        result = robot_contact_observation(rows, ["left_palm", "right_palm"])
        self.assertEqual(result["robotContacts"], [{"body": "left_palm", "forceWorldN": [-1, -2, -3]}])
        self.assertTrue(result["available"])
        self.assertNotIn("box", json.dumps(result))
        public = public_reflex_observation({"contacts": rows, "robotContacts": result}, DEFAULT_SETTINGS)
        self.assertEqual(public, {"contacts": result})

    def test_robot_mounted_contact_keeps_measured_direction(self):
        rows = {"foot_sensor": {"available": True, "bodyNames": ["foot"], "filterPrimPaths": ["/World/floor"], "forceMatrixWorldN": [[[0, 0, 50]]]}}
        self.assertEqual(robot_contact_observation(rows, ["foot"])["robotContacts"], [{"body": "foot", "forceWorldN": [0, 0, 50]}])

    def test_async_advances_idle_and_policy_wait_not_command_path(self):
        async_settings = merge_settings({"asyncSimulation": True})
        for status in ("idle", "stopped", "failed", "cancelled"):
            self.assertTrue(background_physics_enabled(async_settings, status))
            self.assertFalse(background_physics_enabled(DEFAULT_SETTINGS, status))
        self.assertTrue(background_physics_enabled(async_settings, "active", awaiting_policy=True))
        self.assertFalse(background_physics_enabled(async_settings, "active"))
        self.assertFalse(background_physics_enabled(async_settings, "stopping"))


class RetentionContracts(unittest.TestCase):
    def test_low_frequency_uses_monotonic_wall_not_simulation_ticks(self):
        sampler = LogSampler()
        self.assertEqual(sampler.image_channels(DEFAULT_SETTINGS, 100), {"rgb", "third_person"})
        for n in range(1, 300):
            self.assertEqual(sampler.image_channels(DEFAULT_SETTINGS, 100 + n / 10), set())
        self.assertEqual(sampler.image_channels(DEFAULT_SETTINGS, 130), {"rgb", "third_person"})

    def test_disable_all_periodic_images_but_keep_live_media(self):
        value = merge_settings({"logging": {"lowFrequencyImages": False}})
        self.assertEqual(LogSampler().image_channels(value, 100), set())

    def test_full_recording_selects_rgb_and_depth_independently(self):
        value = merge_settings({"logging": {"full": True, "rgb": False, "depth": True, "lowFrequencyImages": False}})
        self.assertEqual(LogSampler().image_channels(value, 100), {"depth"})

    def test_sampled_audit_keeps_transitions_and_bounded_regular_text(self):
        sampler = LogSampler()
        self.assertTrue(sampler.audit_due(DEFAULT_SETTINGS, 100, None, "idle"))
        self.assertFalse(sampler.audit_due(DEFAULT_SETTINGS, 101, None, "idle"))
        self.assertTrue(sampler.audit_due(DEFAULT_SETTINGS, 101, "run", "active"))
        self.assertFalse(sampler.audit_due(DEFAULT_SETTINGS, 101.2, "run", "active"))
        self.assertTrue(sampler.audit_due(DEFAULT_SETTINGS, 102.1, "run", "active"))
        self.assertTrue(sampler.audit_due(DEFAULT_SETTINGS, 102.2, "run", "stopping"))

    def test_persisted_settings_reloaded_without_losing_last_good_value(self):
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "settings.json"
            file.write_text('{"asyncSimulation":true}')
            now = [100.0]
            state = UnifiedState("g1", "scene", "run", Path(directory) / "run", clock=lambda: now[0], settings_file=file)
            try:
                self.assertTrue(state.settings["asyncSimulation"])
                file.write_text('{"asyncSimulation":false,"logging":{"lowFrequencyImages":false}}')
                now[0] += 1.1
                state.reload_settings()
                self.assertFalse(state.settings["asyncSimulation"])
                self.assertFalse(state.settings["logging"]["lowFrequencyImages"])
                file.write_text('incomplete json')
                now[0] += 1.1
                state.reload_settings()
                self.assertFalse(state.settings["asyncSimulation"])
            finally:
                state.events.close()
                state.audit.close()


class DepthContracts(unittest.TestCase):
    @staticmethod
    def render_params(width, height, fx, fy, cx, cy, world_from_ros=None, unit=1):
        import numpy as np
        projection = np.array([[2*fx/width, 0, 0, 0], [0, 2*fy/height, 0, 0],
                               [1-2*cx/width, 2*cy/height-1, 0, -1], [0, 0, .1, 0]])
        transform = np.eye(4) if world_from_ros is None else np.array(world_from_ros, dtype=float)
        transform[:3, 3] /= unit
        transform[:3, :3] = transform[:3, :3] @ np.diag([1, -1, -1])
        return {"cameraModel": "pinhole", "renderProductResolution": np.array([width, height]),
                "cameraProjection": projection, "cameraViewTransform": np.linalg.inv(transform).T,
                "metersPerSceneUnit": unit}

    def test_renderer_intrinsics_do_not_assume_square_pixels(self):
        camera = NS(cfg=NS(width=640, height=480))
        params = self.render_params(640, 480, 156.075, 285.63, 312, 251)
        k, pose = camera_calibration(camera, params)
        self.assertAlmostEqual(k["fx"], 156.075)
        self.assertAlmostEqual(k["fy"], 285.63)
        self.assertEqual((k["cx"], k["cy"]), (312, 251))
        self.assertEqual(pose["position"], dict.fromkeys("xyz", 0))
        # Identity ROS optical needs an OpenGL axis conversion on the input.
        self.assertEqual(pose["orientation"], {"x": 0, "y": 0, "z": 0, "w": 1})

    def test_each_half_turn_camera_pose_has_a_finite_quaternion(self):
        import numpy as np
        camera = NS(cfg=NS(width=2, height=2))
        for axis in range(3):
            transform = np.eye(4)
            transform[:3, :3] *= -1
            transform[axis, axis] = 1
            params = self.render_params(2, 2, 1, 1, 1, 1, transform)
            _, pose = camera_calibration(camera, params)
            expected = [0., 0., 0., 0.]
            expected[axis] = 1
            np.testing.assert_allclose(list(pose["orientation"].values()), expected)

    def test_camera_mount_uses_measured_parent_link_not_cached_usd_or_root(self):
        import numpy as np
        import torch
        camera = NS(cfg=NS(prim_path="/Robot/head_link/Camera", offset=NS(pos=(.2, 0, .1), rot=(1, 0, 0, 0), convention="ros")))
        robot = NS(body_names=["pelvis", "head_link"], data=NS(
            body_pos_w=torch.tensor([[[99., 99, 99], [3., 4, 5]]]),
            body_quat_w=torch.tensor([[[1., 0, 0, 0], [2**-.5, 0, 0, 2**-.5]]])))
        pose = articulation_camera_pose(camera, robot)
        np.testing.assert_allclose(list(pose["position"].values()), [3, 4.2, 5.1], atol=1e-6)
        self.assertEqual(pose["parentBody"], "head_link")
        # No guessed root-frame fallback if an unmeasured intermediate mount is used.
        camera.cfg.prim_path = "/Robot/unmeasured_bracket/Camera"
        self.assertIsNone(articulation_camera_pose(camera, robot))

    def test_render_view_inverse_units_and_rotated_plane_pixel_roundtrip(self):
        import numpy as np
        camera = NS(cfg=NS(width=8, height=6))
        world_from_ros = np.array([[0, 0, 1, 10], [-1, 0, 0, 20], [0, -1, 0, 30], [0, 0, 0, 1.]])
        params = self.render_params(8, 6, 4, 7, 3, 2, world_from_ros, unit=.01)
        k, pose = camera_calibration(camera, params)
        self.assertEqual(pose["position"], {"x": 10, "y": 20, "z": 30})
        depth = np.full((6, 8), 2.)
        cloud = project_depth(depth, k, pose)
        world = np.array(cloud["points"])
        # Optical front plane is world X=12, not a plane in sideways Z.
        np.testing.assert_allclose(world[:, 0], 12, atol=1e-5)
        homogeneous = np.column_stack((world / .01, np.ones(len(world))))
        clip = homogeneous @ params["cameraViewTransform"] @ params["cameraProjection"]
        uv = np.column_stack(((clip[:, 0]/clip[:, 3]+1)*4, (1-clip[:, 1]/clip[:, 3])*3))
        rows, cols = np.mgrid[0:6, 0:8]
        np.testing.assert_allclose(uv, np.column_stack((cols.ravel(), rows.ravel())), atol=2e-5)

    def test_new_render_view_pose_moves_cloud_without_changing_local_depth(self):
        import numpy as np
        camera = NS(cfg=NS(width=2, height=2))
        depth = np.ones((2, 2))
        first = self.render_params(2, 2, 1, 1, 1, 1)
        moved = np.eye(4)
        moved[:3, :3] = [[0, -1, 0], [1, 0, 0], [0, 0, 1]]
        moved[:3, 3] = [3, 4, 5]
        second = self.render_params(2, 2, 1, 1, 1, 1, moved)
        before = project_depth(depth, *camera_calibration(camera, first))
        after = project_depth(depth, *camera_calibration(camera, second))
        self.assertEqual(before["cameraPoints"], after["cameraPoints"])
        np.testing.assert_allclose(after["points"], np.array(before["points"]) @ moved[:3, :3].T + [3, 4, 5])

    def test_no_silent_pinhole_projection_of_fisheye_or_wrong_resolution(self):
        camera = NS(cfg=NS(width=2, height=2))
        for update in ({"cameraModel": "fisheyePolynomial"}, {"renderProductResolution": [4, 2]}):
            params = self.render_params(2, 2, 1, 1, 1, 1)
            params.update(update)
            with self.assertRaises(ValueError):
                camera_calibration(camera, params)

    def test_image_plane_depth_backprojects_actual_calibration(self):
        import numpy as np
        intrinsics = {"width": 2, "height": 2, "fx": 2, "fy": 2, "cx": 0, "cy": 0}
        pose = {"frame": "world", "position": {"x": 10, "y": 20, "z": 30},
                "orientation": {"x": 0, "y": 0, "z": 0, "w": 1}, "convention": "ros-optical"}
        result = project_depth(np.full((2, 2), 2.0), intrinsics, pose)
        self.assertEqual(result["cameraPoints"], [[0, 0, 2], [1, 0, 2], [0, 1, 2], [1, 1, 2]])
        self.assertEqual(result["points"], [[10, 20, 32], [11, 20, 32], [10, 21, 32], [11, 21, 32]])

    def test_invalid_depth_is_not_rendered_as_phantom_points(self):
        import numpy as np
        k = {"width": 2, "height": 2, "fx": 1, "fy": 1, "cx": 0, "cy": 0}
        pose = {"position": dict.fromkeys("xyz", 0), "orientation": {"x": 0, "y": 0, "z": 0, "w": 1}}
        cloud = project_depth(np.array([[float("nan"), float("inf")], [0, -1]]), k, pose)
        self.assertEqual(cloud["points"], [])
        self.assertEqual(cloud["pointCount"], 0)

    def test_world_rotation_and_color_correspond_to_measured_pixel(self):
        import numpy as np
        k = {"width": 2, "height": 1, "fx": 1, "fy": 1, "cx": 0, "cy": 0}
        pose = {"position": dict.fromkeys("xyz", 0), "orientation": {"x": 0, "y": 2**-.5, "z": 0, "w": 2**-.5}}
        cloud = project_depth(np.array([[1, 1]]), k, pose, np.array([[[10, 20, 30], [40, 50, 60]]]))
        self.assertEqual(cloud["points"], [[1, 0, 0], [1, 0, -1]])
        self.assertEqual(cloud["colors"], [[10, 20, 30], [40, 50, 60]])

    def test_point_cloud_is_bounded_not_raw_full_frame(self):
        import numpy as np
        k = {"width": 640, "height": 480, "fx": 300, "fy": 300, "cx": 320, "cy": 240}
        pose = {"position": dict.fromkeys("xyz", 0), "orientation": {"x": 0, "y": 0, "z": 0, "w": 1}}
        cloud = project_depth(np.ones((480, 640)), k, pose)
        self.assertLessEqual(cloud["pointCount"], 2400)
        self.assertGreater(cloud["pointCount"], 1000)

    def test_recorder_keeps_live_depth_but_not_continuous_sensor_files(self):
        import numpy as np
        import torch
        with tempfile.TemporaryDirectory() as directory:
            now = [100.0]
            state = UnifiedState("g1", "scene", "run", directory, clock=lambda: now[0])
            pixels = torch.tensor(np.tile(np.arange(64, dtype=np.uint8), (48, 1))[..., None].repeat(3, axis=2))[None]
            camera = NS(cfg=NS(width=64, height=48, prim_path="/Robot/head/Camera"), update=lambda *_a, **_kw: None,
                data=NS(output={"rgb": pixels, "distance_to_image_plane": torch.ones((1, 48, 64, 1))},
                    intrinsic_matrices=torch.tensor([[[32., 0, 32], [0, 32, 24], [0, 0, 1]]]),
                    pos_w=torch.zeros((1, 3)), quat_w_ros=torch.tensor([[1., 0, 0, 0]])))
            recorder = Recorder.__new__(Recorder)
            recorder.state, recorder.base = state, NS(scene={"robot_head_cam": camera, "robot_right_cam": camera, "third_person_cam": camera, "robot": NS(body_names=[])})
            recorder.stereo_params = {eye: NS(get_data=lambda: self.render_params(64, 48, 32, 32, 32, 24)) for eye in ("left", "right")}
            recorder.camera_config = {**DEFAULT_CAMERA, "width": 64, "height": 48, "horizontalFovDeg": 90}
            recorder.frame_sequence, recorder.sim_time = 0, 0.0
            recorder.media = Path(directory) / "media"
            recorder.media.mkdir()
            recorder.frame_index = (recorder.media / "frames.jsonl").open("x")
            try:
                for _ in range(10):
                    recorder.cameras()
                    now[0] += .5
                self.assertEqual(len(list(recorder.media.glob("*.png"))), 2)
                self.assertEqual(len(list(recorder.media.glob("*.f32"))), 0)
                self.assertEqual(set(state.frames), {"rgb", "rgb:left:full", "rgb:right:half", "rgb:right:full", "depth", "depth:right", "third_person"})
                self.assertEqual(state.frames["depth"][0]["sequence"], 10)
                self.assertEqual(len(state.frames["depth"][1]), 32 * 24 * 4)
                self.assertGreater(state.pointcloud["pointCount"], 0)
                state.update_settings({"logging": {"full": True, "rgb": False, "lowFrequencyImages": False}})
                recorder.cameras()
                self.assertEqual(len(list(recorder.media.glob("*.png"))), 2)
                self.assertEqual(len(list(recorder.media.glob("*.f32"))), 2)
            finally:
                recorder.frame_index.close()
                state.events.close()
                state.audit.close()


if __name__ == "__main__":
    unittest.main()
