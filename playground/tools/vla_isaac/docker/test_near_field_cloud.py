"""Keep output quantization below subpixel error on the sensor near plane."""
import math
from pathlib import Path
import sys
import unittest
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vla_isaac.depth_geometry import project_depth, _quaternion_rotation


class NearFieldPrecision(unittest.TestCase):
    def test_close_hand_ray_survives_world_json_quantization(self):
        k = {"width": 1920, "height": 1108, "fx": 554.25623, "fy": 554.25623, "cx": 960, "cy": 554}
        pose = {"position": {"x": .01234567, "y": .18345678, "z": .56789123},
                "orientation": {"x": 0., "y": math.sin(.41), "z": 0., "w": math.cos(.41)}}
        depth = np.full((1108, 1920), .05038809776306152, dtype=np.float32)
        cloud = project_depth(depth, k, pose, max_points=1)
        point = np.array(cloud["points"][0])
        translation = np.array([pose["position"][axis] for axis in "xyz"])
        local = (point - translation) @ _quaternion_rotation(pose["orientation"])
        pixel = np.array([local[0] / local[2] * k["fx"] + k["cx"], local[1] / local[2] * k["fy"] + k["cy"]])
        self.assertLess(np.linalg.norm(pixel - cloud["sourcePixels"][0]), .003)


if __name__ == "__main__":
    unittest.main()
