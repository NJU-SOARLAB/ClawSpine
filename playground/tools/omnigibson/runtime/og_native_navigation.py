"""Unchanged pure navigation servo extracted from the existing unified G1 body."""
import math
from copy import deepcopy

NAVIGATION_STOP_DISTANCE_M = 0.025

NAVIGATION_STOP_HEADING_RAD = 0.07

NAVIGATION_POSITION_TOLERANCE_M = 0.05

NAVIGATION_HEADING_TOLERANCE_RAD = 0.12

NAVIGATION_MIN_WALK_SPEED_MPS = 0.06

def vector(values, keys="xyz"):
    return dict(zip(keys, values))

def yaw_of(quaternion):
    w, x, y, z = quaternion
    return math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))

def angle_error(target, current):
    return math.atan2(math.sin(target - current), math.cos(target - current))

def navigation_command(position, quaternion, target):
    """Scene-independent low-speed body-frame pose servo (not an oracle route)."""
    yaw = yaw_of(quaternion)
    dx, dy = target["x"] - position[0], target["y"] - position[1]
    distance = math.hypot(dx, dy)
    # At short range, holonomic body-frame correction avoids spinning through
    # 180 degrees to remove a few centimetres of lateral/overshoot error.
    heading = math.atan2(dy, dx) if distance > 0.20 else target["yaw"]
    turn = angle_error(heading, yaw)
    arrival = distance <= NAVIGATION_STOP_DISTANCE_M and abs(angle_error(target["yaw"], yaw)) <= NAVIGATION_STOP_HEADING_RAD
    # Native Homie V2 switches to its standing policy when the three-command
    # vector norm is <0.05. Do not request a sub-deadzone final walking speed.
    speed = max(NAVIGATION_MIN_WALK_SPEED_MPS, min(0.25, distance * 0.6)) if distance > NAVIGATION_STOP_DISTANCE_M else 0.0
    if distance > 0.20:
        forward, lateral = speed * max(0.0, math.cos(turn)), 0.0
    elif speed:
        forward = speed * (math.cos(yaw) * dx + math.sin(yaw) * dy) / distance
        lateral = speed * (-math.sin(yaw) * dx + math.cos(yaw) * dy) / distance
    else:
        forward, lateral = 0.0, 0.0
    return [forward, lateral, max(-0.4, min(0.4, turn * 0.8))], arrival

def world_translation_direction(body_vx, body_vy, yaw):
    speed = math.hypot(body_vx, body_vy)
    if speed <= 0.01:
        return None
    return ((math.cos(yaw) * body_vx - math.sin(yaw) * body_vy) / speed,
            (math.sin(yaw) * body_vx + math.cos(yaw) * body_vy) / speed, 0.0)

def navigation_stop_measurement(position, quaternion, target):
    """Compare a genuinely measured stopped pose to the public skill request."""
    position_error = math.hypot(position[0] - target["x"], position[1] - target["y"])
    heading_error = abs(angle_error(target["yaw"], yaw_of(quaternion)))
    w, x, y, z = quaternion
    return {"target": deepcopy(target), "finalPose": {"frame": "world", "position": vector(position),
            "orientation": {"x": x, "y": y, "z": z, "w": w}},
        "positionErrorM": position_error, "headingErrorRad": heading_error,
        "positionToleranceM": NAVIGATION_POSITION_TOLERANCE_M, "headingToleranceRad": NAVIGATION_HEADING_TOLERANCE_RAD,
        "converged": position_error <= NAVIGATION_POSITION_TOLERANCE_M and heading_error <= NAVIGATION_HEADING_TOLERANCE_RAD}

def navigation_stop_outcome(reason, requested_outcome, measurement):
    """No measured residual can resurrect cancelled or failed authority."""
    if not measurement["converged"] and requested_outcome == "stopped":
        return ("navigation-stopped-outside-tolerance" if reason == "navigation-pose-reached" else reason), "failed"
    return reason, requested_outcome
