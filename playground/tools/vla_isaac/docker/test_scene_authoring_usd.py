"""Real USD geometry tests, inside pinned image; no policy/GPU needed."""
import unittest

from pxr import Gf, Usd, UsdGeom, UsdPhysics
from scene_authoring import scene_inventory, support_surfaces


class UsdAuthoringTests(unittest.TestCase):
    def test_support_comes_from_actual_upward_face_not_root_bounds(self):
        stage = Usd.Stage.CreateInMemory()
        path = "/World/envs/env_0/galileo_locomanip/TaskAssets/table/top"
        mesh = UsdGeom.Mesh.Define(stage, path)
        mesh.CreatePointsAttr([Gf.Vec3f(0, 0, .4), Gf.Vec3f(1, 0, .4),
                              Gf.Vec3f(1, 1, .4), Gf.Vec3f(0, 1, .4)])
        mesh.CreateFaceVertexCountsAttr([4])
        mesh.CreateFaceVertexIndicesAttr([0, 1, 2, 3])
        UsdPhysics.CollisionAPI.Apply(mesh.GetPrim())
        inventory = scene_inventory(stage, set())
        self.assertFalse(inventory["boundsAreNavigableArea"])
        support = support_surfaces(stage, inventory)["surfaces"]
        self.assertEqual(len(support), 1)
        self.assertAlmostEqual(support[0]["meanHeightM"], .4)
        self.assertAlmostEqual(support[0]["xyAreaM2"], 1)
        self.assertFalse(support[0]["supportContactVerified"])
        self.assertFalse(support[0]["reachableByRobotVerified"])
        self.assertEqual(support_surfaces(stage, inventory)["surfaces"][0]["id"], support[0]["id"])
        # Reverse winding is not an upward support candidate.
        mesh.CreateFaceVertexIndicesAttr([3, 2, 1, 0])
        self.assertEqual(support_surfaces(stage, inventory)["surfaces"], [])


if __name__ == "__main__":
    unittest.main()
