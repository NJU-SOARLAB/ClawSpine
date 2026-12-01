"""Measured image-plane depth -> bounded calibrated ROS-optical/world cloud."""
import math


def camera_data_calibration(camera):
    """Legacy CameraData diagnostic: USD pose can stay stale under Fabric."""
    matrix = camera.data.intrinsic_matrices[0].detach().cpu().tolist()
    xyz = camera.data.pos_w[0].detach().cpu().tolist()
    w, x, y, z = camera.data.quat_w_ros[0].detach().cpu().tolist()
    intrinsics = {"fx": matrix[0][0], "fy": matrix[1][1], "cx": matrix[0][2], "cy": matrix[1][2],
                  "width": camera.cfg.width, "height": camera.cfg.height}
    pose = {"frame": "world", "position": dict(zip("xyz", xyz)),
            "orientation": {"x": x, "y": y, "z": z, "w": w}, "convention": "ros-optical"}
    if not all(math.isfinite(v) for v in (*xyz, w, x, y, z, *intrinsics.values())) or min(intrinsics["fx"], intrinsics["fy"]) <= 0:
        raise ValueError("actual camera calibration unavailable")
    return intrinsics, pose


def _rotation_quaternion(rotation):
    """Proper 3x3 rotation -> xyzw, including half-turns (zero trace branch)."""
    import numpy as np
    trace = float(np.trace(rotation))
    if trace > 0:
        scale = math.sqrt(trace + 1) * 2
        return [(rotation[2, 1] - rotation[1, 2]) / scale,
                (rotation[0, 2] - rotation[2, 0]) / scale,
                (rotation[1, 0] - rotation[0, 1]) / scale, scale / 4]
    i = int(np.argmax(np.diag(rotation)))
    j, k = (i + 1) % 3, (i + 2) % 3
    scale = math.sqrt(max(0, 1 + rotation[i, i] - rotation[j, j] - rotation[k, k])) * 2
    value = [0.0] * 4
    value[i], value[j], value[k] = scale / 4, (rotation[j, i] + rotation[i, j]) / scale, (rotation[k, i] + rotation[i, k]) / scale
    value[3] = (rotation[k, j] - rotation[j, k]) / scale
    return value


def _quaternion_rotation(q):
    import numpy as np
    x, y, z, w = (q[key] for key in ("x", "y", "z", "w"))
    norm = math.sqrt(x*x + y*y + z*z + w*w)
    if not math.isfinite(norm) or norm < 1e-9:
        raise ValueError("invalid measured camera orientation")
    x, y, z, w = (v / norm for v in (x, y, z, w))
    return np.array([[1-2*(y*y+z*z), 2*(x*y-z*w), 2*(x*z+y*w)],
                     [2*(x*y+z*w), 1-2*(x*x+z*z), 2*(y*z-x*w)],
                     [2*(x*z-y*w), 2*(y*z+x*w), 1-2*(x*x+y*y)]])


def articulation_camera_pose(camera, robot):
    """Independent measured body-link pose composed with the actual sensor mount.

    No USD world-pose read (Fabric does not have to update it) and no scene object
    oracle. This diagnostic supports cameras mounted directly on a measured link.
    Other mounts remain unavailable rather than assuming the robot's root pose.
    """
    import numpy as np
    parent = camera.cfg.prim_path.rstrip("/").split("/")[-2]
    if parent not in robot.body_names:
        return None
    index = robot.body_names.index(parent)
    xyz = robot.data.body_pos_w[0, index].detach().cpu().numpy()
    w, x, y, z = robot.data.body_quat_w[0, index].detach().cpu().tolist()
    world_from_body = _quaternion_rotation(dict(zip(("x", "y", "z", "w"), (x, y, z, w))))
    w, x, y, z = camera.cfg.offset.rot
    mount = _quaternion_rotation(dict(zip(("x", "y", "z", "w"), (x, y, z, w))))
    if camera.cfg.offset.convention == "opengl":
        mount = mount @ np.diag([1, -1, -1])
    elif camera.cfg.offset.convention == "world":
        mount = mount @ np.array([[0, 0, 1], [-1, 0, 0], [0, -1, 0]])
    elif camera.cfg.offset.convention != "ros":
        return None
    position = xyz + world_from_body @ np.array(camera.cfg.offset.pos)
    return {"parentBody": parent, "position": dict(zip("xyz", map(float, position))),
            "orientation": dict(zip(("x", "y", "z", "w"), map(float, _rotation_quaternion(world_from_body @ mount))))}


def _pose_residual(left_pose, right_pose):
    position_error = math.dist(list(left_pose["position"].values()), list(right_pose["position"].values()))
    left, right = list(left_pose["orientation"].values()), list(right_pose["orientation"].values())
    dot = sum(a * b for a, b in zip(left, right)) / math.sqrt(sum(a*a for a in left) * sum(b*b for b in right))
    return {"positionErrorM": position_error, "orientationErrorRad": 2 * math.acos(min(1, abs(dot)))}


def camera_calibration(camera, render_params):
    """Use the same render product's CameraParams, not a guessed square-pixel K.

    Replicator uses row-vector OpenGL projection/view matrices. Its view matrix
    maps world -> camera despite an older annotator doc labelling it otherwise.
    Invert once, then convert OpenGL (+X right,+Y up,-Z forward) to ROS optical.
    ``distance_to_image_plane`` is already metres; only USD translation needs
    metersPerSceneUnit. No render settings, physical camera or pixels are changed.
    """
    import numpy as np
    width, height = camera.cfg.width, camera.cfg.height
    if tuple(render_params["renderProductResolution"]) != (width, height):
        raise ValueError("render product and depth resolution mismatch")
    if render_params["cameraModel"] != "pinhole":
        raise ValueError("depth backprojection requires the renderer's pinhole camera model")
    projection = np.asarray(render_params["cameraProjection"], dtype=float).reshape(4, 4)
    view = np.asarray(render_params["cameraViewTransform"], dtype=float).reshape(4, 4)
    if not np.isfinite(projection).all() or not np.isfinite(view).all() or not np.isclose(projection[2, 3], -1):
        raise ValueError("invalid rendered perspective/view calibration")
    intrinsics = {"fx": float(projection[0, 0] * width / 2), "fy": float(projection[1, 1] * height / 2),
                  "cx": float((1 - projection[2, 0]) * width / 2), "cy": float((1 + projection[2, 1]) * height / 2),
                  "width": width, "height": height}
    if min(intrinsics["fx"], intrinsics["fy"]) <= 0:
        raise ValueError("invalid rendered focal calibration")
    world_from_gl = np.linalg.inv(view).T
    rotation = world_from_gl[:3, :3] @ np.diag([1, -1, -1])
    scale = float(render_params["metersPerSceneUnit"])
    if not math.isfinite(scale) or scale <= 0:
        raise ValueError("invalid renderer stage units")
    xyz = (world_from_gl[:3, 3] * scale).tolist()
    quaternion = _rotation_quaternion(rotation)
    pose = {"frame": "world", "position": dict(zip("xyz", xyz)),
            "orientation": dict(zip(("x", "y", "z", "w"), map(float, quaternion))), "convention": "ros-optical"}
    return intrinsics, pose


def calibration_diagnostics(camera, render_params, intrinsics, pose, robot=None):
    """Small renderer/legacy/actual-PhysX comparisons for infrastructure smoke."""
    legacy, live_pose = camera_data_calibration(camera)
    legacy_residual = _pose_residual(pose, live_pose)
    physical = articulation_camera_pose(camera, robot) if robot is not None else None
    return {"source": "render-product-CameraParams", "isaacLabIntrinsics": legacy,
            "renderedIntrinsics": intrinsics, "isaacLabPoseResidual": legacy_residual,
            "isaacLabPoseAuthority": "diagnostic-only; USD Xform may be stale under Fabric even with update_latest_camera_pose",
            "physicsMount": {"available": physical is not None, **({"source": "live-PhysX-body-link-plus-configured-sensor-mount",
                "parentBody": physical["parentBody"], "pose": physical, **_pose_residual(pose, physical)} if physical is not None else {})},
            "cameraProjection": render_params["cameraProjection"].reshape(-1).tolist(),
            "cameraViewTransform": render_params["cameraViewTransform"].reshape(-1).tolist(),
            "metersPerSceneUnit": float(render_params["metersPerSceneUnit"])}


def project_depth(depth, intrinsics, pose, rgb=None, max_points=2400):
    import numpy as np
    height, width = depth.shape
    if (width, height) != (intrinsics["width"], intrinsics["height"]):
        raise ValueError("depth and measured calibration shape mismatch")
    stride = max(1, math.ceil(math.sqrt(width * height / max_points)))
    rows, cols = np.mgrid[0:height:stride, 0:width:stride]
    z = depth[rows, cols]
    valid = np.isfinite(z) & (z > 0) & (z <= 100)
    z, rows, cols = z[valid][:max_points], rows[valid][:max_points], cols[valid][:max_points]
    local = np.column_stack(((cols - intrinsics["cx"]) * z / intrinsics["fx"],
                             (rows - intrinsics["cy"]) * z / intrinsics["fy"], z))
    rotation = _quaternion_rotation(pose["orientation"])
    world = local @ rotation.T + np.array([pose["position"][key] for key in "xyz"])
    # Five decimal metres costs ~0.1 pixels on 1080p rays only 5 cm away.
    # Preserve near-field sensor geometry; the cloud is already point-count bounded.
    result = {"frame": "world", "points": np.round(world, 7).tolist(),
              "cameraPoints": np.round(local, 7).tolist(), "pointCount": len(world), "stride": stride,
              "source": "measured-distance_to_image_plane", "depthUnit": "m", "intrinsics": intrinsics,
              "cameraPose": pose, "opticalAxes": "+x right, +y down, +z forward",
              "sourcePixels": np.column_stack((cols, rows)).tolist(), "sourceDepthM": z.tolist()}
    if rgb is not None:
        result["colors"] = rgb[rows, cols, :3].astype(np.uint8).tolist()
    return result
