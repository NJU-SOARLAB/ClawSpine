import copy
import math
import unittest

from scene_authoring_contract import (REQUEST_SCHEMA, SCENE, aabb_overlap,
                                     quaternion_with_absolute_yaw, validate_request)


def request():
    return {"schema": REQUEST_SCHEMA, "scene": SCENE, "seed": 42, "probeSteps": 25,
            "views": [{"id": "overview", "eye": [-.5, -4, 1.5], "target": [.2, -.7, 0]}]}


class ContractTests(unittest.TestCase):
    def test_inspection_and_explicit_alternate_start(self):
        req = request()
        self.assertIs(validate_request(req), req)
        req["robotStart"] = {"xy": [-1, -1], "yawDegrees": 90}
        req["addObjects"] = [{"assetId": "author_can", "registryName": "tomato_soup_can",
                              "position": [0, 0, 1], "yawDegrees": 0}]
        req["placements"] = [{"assetId": "author_can", "position": [.1, 0, 1], "yawDegrees": 90}]
        req["spatialQueries"] = [{"id": "route", "from": [-1, -1, .5], "to": [0, 0, .5]}]
        validate_request(req)

    def test_rejects_unknown_runtime_or_authority_fields(self):
        for name in ("episodeId", "backendURL", "policy", "command", "outputDir", "harnessAccepted"):
            req = request()
            req[name] = "forbidden"
            with self.subTest(name=name), self.assertRaises(ValueError):
                validate_request(req)

    def test_rejects_nonfinite_or_bool_coordinates(self):
        for value in (float("nan"), float("inf"), True, "1", 51):
            req = request()
            req["views"][0]["eye"][0] = value
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_request(req)

    def test_rejects_path_and_duplicate_identifiers(self):
        for value in ("../escape", "/tmp/out", "a/b", "Overview"):
            req = request()
            req["views"][0]["id"] = value
            with self.assertRaises(ValueError):
                validate_request(req)
        req = request()
        req["views"].append(copy.deepcopy(req["views"][0]))
        with self.assertRaises(ValueError):
            validate_request(req)

    def test_rejects_unknown_placement_and_registry_object(self):
        req = request()
        req["placements"] = [{"assetId": "robot", "position": [0, 0, 0], "yawDegrees": 0}]
        with self.assertRaises(ValueError):
            validate_request(req)
        req.pop("placements")
        req["addObjects"] = [{"assetId": "author_x", "registryName": "arbitrary_remote_usd",
                              "position": [0, 0, 0], "yawDegrees": 0}]
        with self.assertRaises(ValueError):
            validate_request(req)

    def test_rejects_missing_views_or_excess_steps(self):
        for patch in ({"views": []}, {"probeSteps": 0}, {"probeSteps": 101}, {"probeSteps": True}):
            req = request() | patch
            with self.assertRaises(ValueError):
                validate_request(req)

    def test_yaw_absolute_not_offset(self):
        previous = [math.cos(math.pi / 4), 0, 0, math.sin(math.pi / 4)]
        self.assertAlmostEqual(quaternion_with_absolute_yaw(previous, 0)[0], 1)
        result = quaternion_with_absolute_yaw([1, 0, 0, 0], 90)
        self.assertAlmostEqual(result[3], math.sin(math.pi / 4))

    def test_overlap_never_claims_exact_collision(self):
        box = {"min": [0, 0, 0], "max": [1, 1, 1]}
        self.assertTrue(aabb_overlap(box, box)["overlap"])
        self.assertFalse(aabb_overlap(box, box)["exactCollisionVerified"])
        touching = {"min": [1, 0, 0], "max": [2, 1, 1]}
        self.assertFalse(aabb_overlap(box, touching)["overlap"])


if __name__ == "__main__":
    unittest.main()
