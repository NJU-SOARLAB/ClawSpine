"""Configurable, calibrated binocular sensor; no scene/task knowledge.

Render native 1080p with square pixels. Horizontal FOV sets the optics;
vertical FOV follows from the image aspect ratio (about 88.5 degrees at 120H).
"""
from copy import deepcopy
import json
import math
from pathlib import Path

DEFAULT_CAMERA = {"width": 1920, "height": 1080, "horizontalFovDeg": 120.0,
                  "baselineM": 0.065}


def load_camera_config(path=None):
    patch = json.loads(Path(path).read_text()) if path else {}
    if not isinstance(patch, dict) or set(patch) - set(DEFAULT_CAMERA):
        raise ValueError("camera config accepts width, height, horizontalFovDeg and baselineM; vertical FOV is derived")
    value = {**DEFAULT_CAMERA, **patch}
    if any(type(value[k]) is not int or value[k] < 2 or value[k] > 4096 or value[k] % 2 for k in ("width", "height")):
        raise ValueError("stereo camera dimensions must be even integers in [2,4096]")
    if any(type(value[k]) not in (int, float) or not math.isfinite(value[k]) or not 1 < value[k] < 179
           for k in ("horizontalFovDeg",)):
        raise ValueError("pinhole FOV must be finite and between 1 and 179 degrees")
    if type(value["baselineM"]) not in (int, float) or not math.isfinite(value["baselineM"]) or not 0 < value["baselineM"] < 1:
        raise ValueError("stereo baseline must be finite and between 0 and 1 metre")
    return value


def projection_spec(config):
    focal = 20.0
    horizontal = 2 * focal * math.tan(math.radians(config["horizontalFovDeg"]) / 2)
    vertical = horizontal * config["height"] / config["width"]
    return {"focalLength": focal, "horizontalAperture": horizontal, "verticalAperture": vertical,
            "fx": config["width"] * focal / horizontal, "fy": config["height"] * focal / vertical}


def stereo_mounts(offset, baseline):
    """Parallel cameras, symmetrically displaced along camera optical +X.

    Mount position is expressed in the robot link frame, NOT world Y. Isaac's
    world convention has camera-right = -Y; ROS/OpenGL have camera-right = +X.
    """
    from .depth_geometry import _quaternion_rotation
    import numpy as np
    w, x, y, z = offset.rot
    rotation = _quaternion_rotation(dict(zip(("x", "y", "z", "w"), (x, y, z, w))))
    local_right = [0, -1, 0] if offset.convention == "world" else [1, 0, 0]
    if offset.convention not in ("world", "ros", "opengl"):
        raise ValueError("unsupported camera mount convention")
    right = rotation @ np.array(local_right)
    result = {}
    for eye, direction in (("left", -1), ("right", 1)):
        mount = deepcopy(offset)
        mount.pos = tuple(map(float, np.array(offset.pos) + direction * baseline / 2 * right))
        result[eye] = mount
    return result


def validate_rendered_fov(intrinsics, config, tolerance_deg=0.1):
    measured = {"horizontalFovDeg": math.degrees(2 * math.atan(intrinsics["width"] / (2 * intrinsics["fx"]))),
                "verticalFovDeg": math.degrees(2 * math.atan(intrinsics["height"] / (2 * intrinsics["fy"])))}
    expected = {"horizontalFovDeg": config["horizontalFovDeg"],
                "verticalFovDeg": math.degrees(2 * math.atan(config["height"] / config["width"] * math.tan(math.radians(config["horizontalFovDeg"]) / 2)))}
    if any(abs(measured[k] - expected[k]) > tolerance_deg for k in measured):
        raise RuntimeError("renderer did not honor stereo FOV: " + json.dumps({"requested": config, "measured": measured}))
    return measured


def half_resolution(pixels, intrinsics):
    """Uncropped factor-two point sampling and matching image-coordinate K.

    Select pixels [0,2,...] so each returned depth is an actual measured ray;
    don't average depth across object boundaries or invent metric surfaces.
    RGB uses the same sample grid, preserving point-cloud colour alignment.
    """
    result = pixels[::2, ::2].copy()
    scaled = {**intrinsics, **{key: intrinsics[key] / 2 for key in ("fx", "fy", "cx", "cy")},
              "width": result.shape[1], "height": result.shape[0]}
    return result, scaled


def frame_key(kind, eye="left", resolution="half"):
    if kind not in ("rgb", "depth", "third_person") or eye not in ("left", "right") or resolution not in ("half", "full"):
        raise ValueError("invalid camera kind, eye or resolution")
    if kind == "third_person":
        return kind
    # Depth is always half RGB's native dimensions; "full" means its native
    # 960x540 output, never an upscaled 1920x1080 synthetic depth image.
    return kind if eye == "left" and (kind == "depth" or resolution == "half") else f"{kind}:{eye}" + (f":{resolution}" if kind == "rgb" else "")
