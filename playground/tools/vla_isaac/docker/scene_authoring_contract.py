"""Pure request/geometry contract for the external benchmark designer.

This module deliberately contains no evaluated-harness or policy interface.
Coordinates are measured world metres; all pose edits are isolated fixtures.
"""

import math
import re

REQUEST_SCHEMA = "clawspine.scene-authoring-request.v1"
RESULT_SCHEMA = "clawspine.scene-authoring-result.v1"
SCENE = "galileo_g1_locomanip_pick_and_place"
REGISTRY_OBJECTS = ("brown_box", "cracker_box", "sugar_box", "mustard_bottle", "tomato_soup_can", "power_drill")
ID = re.compile(r"^[a-z][a-z0-9_-]{0,63}$")


def keys(value, allowed, required=()):
    if not isinstance(value, dict) or set(value) - set(allowed) or set(required) - set(value):
        raise ValueError(f"Expected object with keys {allowed}, required {required}")


def number(value, low, high):
    if type(value) not in (int, float) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError(f"Expected finite number in {low}..{high}")
    return value


def vector(value, size=3):
    if not isinstance(value, list) or len(value) != size:
        raise ValueError(f"Expected {size} coordinates")
    return [number(item, -50, 50) for item in value]


def identifier(value):
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise ValueError("Expected bounded lowercase identifier, never a path")


def collection(value, maximum):
    if not isinstance(value, list) or len(value) > maximum:
        raise ValueError(f"Expected list with at most {maximum} entries")
    return value


def validate_request(request):
    keys(request, ("schema", "scene", "seed", "robotStart", "placements", "addObjects", "views",
                   "probeSteps", "spatialQueries"), ("schema", "scene", "seed", "views", "probeSteps"))
    if request["schema"] != REQUEST_SCHEMA or request["scene"] != SCENE:
        raise ValueError("Only the isolated Galileo authoring schema is supported")
    if type(request["seed"]) is not int or not 0 <= request["seed"] <= 2**31 - 1:
        raise ValueError("Seed must be a nonnegative 31-bit integer")
    if type(request["probeSteps"]) is not int or not 1 <= request["probeSteps"] <= 100:
        raise ValueError("Probe must be 1..100 measured standing control steps")
    if "robotStart" in request:
        keys(request["robotStart"], ("xy", "yawDegrees"), ("xy", "yawDegrees"))
        vector(request["robotStart"]["xy"], 2)
        number(request["robotStart"]["yawDegrees"], -180, 180)
    eligible = {"brown_box", "blue_sorting_bin"}
    for obj in collection(request.get("addObjects", []), 6):
        keys(obj, ("assetId", "registryName", "position", "yawDegrees"),
             ("assetId", "registryName", "position", "yawDegrees"))
        identifier(obj["assetId"])
        if not obj["assetId"].startswith("author_") or obj["assetId"] in eligible:
            raise ValueError("Added objects need unique author_ identifiers")
        if obj["registryName"] not in REGISTRY_OBJECTS:
            raise ValueError("Registry object is not in the pinned explicit small-object allowlist")
        eligible.add(obj["assetId"])
        vector(obj["position"])
        number(obj["yawDegrees"], -180, 180)
    changed = set()
    for obj in collection(request.get("placements", []), 8):
        keys(obj, ("assetId", "position", "yawDegrees"), ("assetId", "position", "yawDegrees"))
        if obj["assetId"] not in eligible or obj["assetId"] in changed:
            raise ValueError("Placement target must be a unique registered dynamic scene object")
        changed.add(obj["assetId"])
        vector(obj["position"])
        number(obj["yawDegrees"], -180, 180)
    views = collection(request["views"], 8)
    if not views:
        raise ValueError("At least one real rendered observer view is required")
    names = set()
    for view in views:
        keys(view, ("id", "eye", "target"), ("id", "eye", "target"))
        identifier(view["id"])
        if view["id"] in names:
            raise ValueError("View IDs must be unique")
        names.add(view["id"])
        if math.dist(vector(view["eye"]), vector(view["target"])) < .05:
            raise ValueError("Camera eye and target must differ")
    names = set()
    for query in collection(request.get("spatialQueries", []), 32):
        keys(query, ("id", "from", "to"), ("id", "from", "to"))
        identifier(query["id"])
        if query["id"] in names:
            raise ValueError("Spatial query IDs must be unique")
        names.add(query["id"])
        if math.dist(vector(query["from"]), vector(query["to"])) < .01:
            raise ValueError("Ray endpoints must differ")
    return request


def quaternion_with_absolute_yaw(quaternion, degrees):
    """Preserve measured roll/pitch while replacing its world yaw (WXYZ)."""
    w, x, y, z = quaternion
    yaw = math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))
    half = (math.radians(degrees) - yaw) / 2
    c, s = math.cos(half), math.sin(half)
    return [c * w - s * z, c * x - s * y, c * y + s * x, c * z + s * w]


def aabb_overlap(left, right):
    """Broad-phase only: overlap is NOT exact collision; separation IS a proxy."""
    depths = [min(left["max"][i], right["max"][i]) - max(left["min"][i], right["min"][i])
              for i in range(3)]
    return {"overlap": all(depth > 0 for depth in depths), "axisOverlapDepthM": depths,
            "exactCollisionVerified": False}
