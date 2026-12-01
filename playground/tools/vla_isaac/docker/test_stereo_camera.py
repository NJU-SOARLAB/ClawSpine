"""Sensor math and ABI tests; GPU pixel/FOV claims require real renderer smoke."""
from pathlib import Path
from types import SimpleNamespace as NS
import math
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.stereo_camera import (DEFAULT_CAMERA, load_camera_config, projection_spec,
    stereo_mounts, validate_rendered_fov, half_resolution, frame_key)
from serve_unified_scene import runtime_kit_arguments


class StereoContracts(unittest.TestCase):
    def test_requested_binocular_resolution_fov_and_baseline(self):
        self.assertEqual(load_camera_config(), DEFAULT_CAMERA)
        spec = projection_spec(DEFAULT_CAMERA)
        self.assertAlmostEqual(spec["fx"], 554.2562584220409)
        self.assertEqual((DEFAULT_CAMERA["width"], DEFAULT_CAMERA["height"]), (1920, 1080))
        self.assertAlmostEqual(spec["fx"], spec["fy"])
        measured = validate_rendered_fov({**DEFAULT_CAMERA, "fx": spec["fx"], "fy": spec["fy"]}, DEFAULT_CAMERA)
        self.assertAlmostEqual(measured["horizontalFovDeg"], 120)
        self.assertAlmostEqual(measured["verticalFovDeg"], 88.50715548)
        with self.assertRaisesRegex(RuntimeError, "did not honor"):
            validate_rendered_fov({**DEFAULT_CAMERA, "fx": spec["fx"], "fy": 540}, DEFAULT_CAMERA)

    def test_parallel_eyes_are_not_coincident_and_follow_mount_axes(self):
        for convention, right_axis in (("world", [0, -1, 0]), ("ros", [1, 0, 0]), ("opengl", [1, 0, 0])):
            mount = NS(pos=(.1, .2, .3), rot=(1, 0, 0, 0), convention=convention)
            pair = stereo_mounts(mount, .065)
            for i, axis in enumerate(right_axis):
                self.assertAlmostEqual(pair["right"].pos[i] - pair["left"].pos[i], .065 * axis)
                self.assertAlmostEqual((pair["right"].pos[i] + pair["left"].pos[i]) / 2, mount.pos[i])
            self.assertEqual(pair["left"].rot, pair["right"].rot)
            self.assertEqual(mount.pos, (.1, .2, .3))
        rotated = stereo_mounts(NS(pos=(0, 0, 0), rot=(math.sqrt(.5), 0, 0, math.sqrt(.5)), convention="ros"), .065)
        self.assertAlmostEqual(rotated["right"].pos[1] - rotated["left"].pos[1], .065)

    def test_half_resolution_preserves_measured_rays_and_fov_without_depth_average(self):
        import numpy as np
        spec = projection_spec(DEFAULT_CAMERA)
        intrinsics = {"width": 1920, "height": 1080, "fx": spec["fx"], "fy": spec["fy"], "cx": 960, "cy": 540}
        depth = np.arange(1920 * 1080, dtype=np.float32).reshape(1080, 1920)
        sampled, k = half_resolution(depth, intrinsics)
        self.assertEqual(sampled.shape, (540, 960))
        self.assertEqual(sampled[24, 71], depth[48, 142])
        self.assertEqual((71-k["cx"])/k["fx"], (142-intrinsics["cx"])/intrinsics["fx"])
        self.assertEqual((24-k["cy"])/k["fy"], (48-intrinsics["cy"])/intrinsics["fy"])
        self.assertAlmostEqual(validate_rendered_fov(k, DEFAULT_CAMERA)["verticalFovDeg"], 88.50715548)
        self.assertEqual(intrinsics["width"], 1920)

    def test_vertical_fov_follows_aspect_ratio_at_other_resolutions(self):
        config = {**DEFAULT_CAMERA, "width": 640, "height": 480, "horizontalFovDeg": 90}
        spec = projection_spec(config)
        self.assertAlmostEqual(spec["fx"], spec["fy"])
        measured = validate_rendered_fov({**config, "fx": spec["fx"], "fy": spec["fy"]}, config)
        self.assertAlmostEqual(measured["verticalFovDeg"], 73.73979529)

    def test_selector_keeps_legacy_default_and_does_not_upscale_depth(self):
        self.assertEqual(frame_key("rgb"), "rgb")
        self.assertEqual(frame_key("rgb", "right"), "rgb:right:half")
        self.assertEqual(frame_key("rgb", "left", "full"), "rgb:left:full")
        self.assertEqual(frame_key("depth", "right", "full"), "depth:right")
        self.assertEqual(frame_key("depth"), "depth")
        with self.assertRaises(ValueError):
            frame_key("rgb", "center")

    def test_per_worker_kit_cache_and_renderer_device_are_explicit(self):
        with tempfile.TemporaryDirectory() as root:
            args = runtime_kit_arguments(2, str(Path(root) / "worker-2"))
            self.assertIn("--/renderer/activeGpu=2", args)
            self.assertIn("--/renderer/multiGpu/enabled=false", args)
            self.assertIn("--/app/settings/persistent=false", args)
            self.assertIn(f"--/app/tokens/cache={root}/worker-2/kit", args)
            self.assertTrue((Path(root) / "worker-2").is_dir())
        with self.assertRaises(ValueError):
            runtime_kit_arguments(-1)


if __name__ == "__main__":
    unittest.main()
