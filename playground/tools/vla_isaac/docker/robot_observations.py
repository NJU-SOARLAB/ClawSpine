"""Read-only body geometry/proprioception; no IK, task controller or scene writes."""
import math


def values(tensor):
    return tensor.detach().cpu().tolist()


def rotate(quaternion, point):
    w, x, y, z = quaternion
    px, py, pz = point
    tx, ty, tz = 2 * (y * pz - z * py), 2 * (z * px - x * pz), 2 * (x * py - y * px)
    return [px + w * tx + y * tz - z * ty, py + w * ty + z * tx - x * tz, pz + w * tz + x * ty - y * tx]


def local_box_corners(bounds, position, quaternion):
    inverse = [quaternion[0], *[-x for x in quaternion[1:]]]
    return [rotate(inverse, [p[i] - position[i] for i in range(3)])
        for p in ((x, y, z) for x in (bounds["min"][0], bounds["max"][0])
            for y in (bounds["min"][1], bounds["max"][1]) for z in (bounds["min"][2], bounds["max"][2]))]


def world_box(corners, position, quaternion):
    points = [[p[i] + position[i] for i in range(3)] for p in (rotate(quaternion, point) for point in corners)]
    return {"min": [min(p[i] for p in points) for i in range(3)], "max": [max(p[i] for p in points) for i in range(3)]}


def jacobian_at_link_origin(com_jacobian, com_minus_origin_world):
    """PhysX spatial Jacobians are at COM; published link poses are at origin.

    v_com = v_origin + omega cross r, hence J_origin = J_com + skew(r) J_angular.
    This is a sensor-coordinate conversion, not a learned controller or IK solver.
    """
    x, y, z = com_minus_origin_world
    skew = com_jacobian.new_tensor([[0., -z, y], [z, 0., -x], [-y, x, 0.]])
    result = com_jacobian.clone()
    result[:3] += skew @ com_jacobian[3:]
    return result


def robot_model_metadata(stage, robot):
    from pxr import Usd, UsdPhysics
    path = robot.cfg.prim_path.replace("{ENV_REGEX_NS}", "/World/envs/env_0").replace(".*", "0")
    result = []
    for prim in Usd.PrimRange(stage.GetPrimAtPath(path)):
        if not prim.IsA(UsdPhysics.RevoluteJoint):
            continue
        joint = UsdPhysics.RevoluteJoint(prim)
        def quaternion(attr):
            q = attr.Get()
            return [float(q.GetReal()), *[float(x) for x in q.GetImaginary()]] if q else None
        result.append({"name": prim.GetName(), "type": "revolute", "axis": joint.GetAxisAttr().Get(),
            "parent": str(joint.GetBody0Rel().GetTargets()[0]).split("/")[-1] if joint.GetBody0Rel().GetTargets() else None,
            "child": str(joint.GetBody1Rel().GetTargets()[0]).split("/")[-1] if joint.GetBody1Rel().GetTargets() else None,
            "parentAnchor": list(joint.GetLocalPos0Attr().Get()), "childAnchor": list(joint.GetLocalPos1Attr().Get()),
            "parentRotationWxyz": quaternion(joint.GetLocalRot0Attr()), "childRotationWxyz": quaternion(joint.GetLocalRot1Attr()),
            "lowerRad": math.radians(joint.GetLowerLimitAttr().Get()), "upperRad": math.radians(joint.GetUpperLimitAttr().Get())})
    return {"source": "actual-loaded-USD-revolute-joints", "jointFrames": result,
        "bodyNames": list(robot.body_names), "units": "metres/radians, quaternion WXYZ",
        "scope": "robot model, not a grasp pose or task solution"}


def observe_robot_kinematics(robot, upper_names=None):
    names = list(robot.joint_names)
    selected = list(upper_names or names)
    links = {}
    wanted = [name for name in robot.body_names if name.endswith("hand_palm_link") or name.endswith("wrist_yaw_link") or name == "torso_link"]
    for name in wanted:
        i = robot.body_names.index(name)
        links[name] = {"position": values(robot.data.body_pos_w[0, i]), "quaternionWxyz": values(robot.data.body_quat_w[0, i]),
            "linearVelocity": values(robot.data.body_link_lin_vel_w[0, i]), "angularVelocity": values(robot.data.body_link_ang_vel_w[0, i]),
            "centerOfMassPosition": values(robot.data.body_com_pos_w[0, i])}
    jacobians = {}
    offsets = {}
    raw = robot.root_physx_view.get_jacobians()
    fixed = bool(robot.is_fixed_base)
    indices = [names.index(name) + (0 if fixed else 6) for name in selected]
    for name in wanted:
        if not name.endswith("hand_palm_link"):
            continue
        link_index = robot.body_names.index(name)
        body_index = link_index - (1 if fixed else 0)
        offset = values(robot.data.body_com_pos_w[0, link_index] - robot.data.body_pos_w[0, link_index])
        offsets[name] = offset
        jacobians[name] = values(jacobian_at_link_origin(raw[0, body_index][:, indices], offset))
    return {"frame": "world", "source": "live-PhysX-articulation-tensors", "links": links,
        "jacobians": {"jointNames": selected, "rowOrder": ["vx", "vy", "vz", "wx", "wy", "wz"],
            "frame": "world", "point": "link origin; not hand-tip offset", "values": jacobians,
            "sourcePoint": "PhysX link center of mass",
            "pointConversion": "Jv_origin = Jv_com + skew(COM-origin)_world @ Jw; angular rows unchanged",
            "centerOfMassOffsetsWorldM": offsets,
            "floatingBaseColumnsIncluded": False}}


def observe_contacts(base, configurations):
    result = {}
    for row in configurations:
        sensor = base.scene[row["name"]]
        matrix = sensor.data.force_matrix_w
        result[row["name"]] = {**row, "bodyNames": list(sensor.body_names),
            "forceMatrixWorldN": values(matrix[0]) if matrix is not None else None,
            "source": "actual-PhysX-contact-sensor", "axes": ["sensedBody", "filter", "xyz"],
            "available": matrix is not None}
    return result
