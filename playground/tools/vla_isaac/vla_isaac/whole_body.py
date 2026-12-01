"""Bounded, robot-only upper-joint / base-velocity low reflex.

No LLM, VLA, scene writes, inverse-kinematics solver or task predicate lives here.
The returned native 50D action is consumed by the unchanged Arena Homie term.
Its actual upper-body group owns the editable targets; other joints remain
balance-policy owned. Optional experiment limits live only in this controller.
"""
from copy import deepcopy
import json
import math
from pathlib import Path


CONTROL_STEP_MS = 20
DEFAULT_EXPERIMENT_LIMITS = {"maxJointSpeedRadps": 0.5, "maxTranslationMps": 0.25,
    "maxYawRateRadps": 0.4, "maxDurationMs": 2000, "maxPelvisSpeedMps": 0.2,
    "maxTorsoSpeedRadps": 0.5, "maxBaseTiltRad": 1.3}


def _finite(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_whole_body_request(request):
    """Wire shape/numerics only; no actuator group or experiment policy here."""
    required = {"upperJointPositions", "velocity", "durationMs"}
    if not isinstance(request, dict) or not required.issubset(request) or set(request) - required - {"bodyPosture"}:
        raise ValueError("whole_body requires upperJointPositions, velocity, durationMs and optional bodyPosture")
    duration = request["durationMs"]
    if type(duration) is not int or duration <= 0:
        raise ValueError("whole_body durationMs must be a positive integer")
    targets = request["upperJointPositions"]
    if not isinstance(targets, dict) or any(not isinstance(name, str) or not name for name in targets):
        raise ValueError("whole_body requires named joint positions")
    if any(not _finite(value) for value in targets.values()):
        raise ValueError("whole_body joint positions must be finite radians")
    velocity = request["velocity"]
    if not isinstance(velocity, dict) or set(velocity) != {"frame", "vx", "vy", "wz"} or velocity["frame"] != "body":
        raise ValueError("whole_body velocity requires frame=body and vx, vy, wz")
    if any(not _finite(velocity[key]) for key in ("vx", "vy", "wz")):
        raise ValueError("whole_body velocity must be finite")
    if "bodyPosture" in request:
        posture = request["bodyPosture"]
        if not isinstance(posture, dict) or not posture or set(posture) - {"pelvisHeightM", "torsoOrientationRpy"}:
            raise ValueError("bodyPosture requires pelvisHeightM and/or torsoOrientationRpy")
        if "pelvisHeightM" in posture and (not _finite(posture["pelvisHeightM"]) or posture["pelvisHeightM"] <= 0):
            raise ValueError("bodyPosture pelvisHeightM must be finite and positive")
        if "torsoOrientationRpy" in posture:
            rpy = posture["torsoOrientationRpy"]
            if not isinstance(rpy, dict) or set(rpy) != {"roll", "pitch", "yaw"} or any(not _finite(v) for v in rpy.values()):
                raise ValueError("bodyPosture torsoOrientationRpy requires finite roll, pitch, yaw radians")
    return deepcopy(request)


def resolve_experiment_limits(overrides=None):
    overrides = {} if overrides is None else overrides
    if not isinstance(overrides, dict) or set(overrides) - set(DEFAULT_EXPERIMENT_LIMITS):
        raise ValueError("whole_body config accepts only documented experiment limits")
    limits = {**DEFAULT_EXPERIMENT_LIMITS, **overrides}
    for name, value in limits.items():
        if value is not None and (not _finite(value) or value <= 0):
            raise ValueError("whole_body experiment limit must be positive or null: " + name)
    return limits


def load_experiment_limits(path=None):
    return resolve_experiment_limits(json.loads(Path(path).read_text()) if path else None)


def describe_whole_body(joint_names, joint_limits, actual_upper_names, experiment_limits=None, *, controller="homie_v2"):
    """Bind the public contract to the actual loaded articulation and WBC groups."""
    if len(joint_names) != 43 or len(set(joint_names)) != 43 or len(joint_limits) != 43:
        raise RuntimeError("whole_body requires the actual 43 unique G1 joints")
    upper_names = list(actual_upper_names)
    if not upper_names or len(set(upper_names)) != len(upper_names) or not set(upper_names).issubset(joint_names):
        raise RuntimeError("actual controller upper-body group is unavailable or inconsistent with the loaded articulation")
    if controller not in {"homie_v2", "sonic"}:
        raise ValueError("unknown whole-body controller")
    experiments = resolve_experiment_limits(experiment_limits)
    limits = {}
    for name in upper_names:
        lower, upper = joint_limits[joint_names.index(name)]
        if not _finite(lower) or not _finite(upper) or not lower < upper:
            raise RuntimeError("actual robot joint limits unavailable: " + name)
        limits[name] = {"lower": lower, "upper": upper, "unit": "rad"}
    result = {"schema": "clawspine.g1-whole-body.v1", "jointNames": upper_names,
        "jointLimits": limits, "jointLimitSource": "loaded-IsaacLab-articulation-soft_joint_pos_limits",
        "jointPositionSemantics": "absolute robot joint angle in radians; omitted upper joints retain their last applied setpoint, or measured position when no prior target remains",
        "controlStepMs": CONTROL_STEP_MS, "durationMinMs": CONTROL_STEP_MS, "durationMaxMs": experiments["maxDurationMs"],
        "durationIncrementMs": CONTROL_STEP_MS, "maxJointSpeedRadps": experiments["maxJointSpeedRadps"],
        "velocityBounds": {"translationNormMps": experiments["maxTranslationMps"], "yawRateRadps": experiments["maxYawRateRadps"]},
        "experimentLimits": experiments, "experimentLimitScope": "optional low-reflex experiment configuration, not Core or HTTP safety policy; null disables that limit",
        "velocityFrame": "body: +vx forward, +vy left, +wz counter-clockwise yaw (rad/s)",
        "interpolation": "linear from retained applied upper setpoints (measured position initially/after cancellation); optional configured slew limit; no silent clamping",
        "segmentCompletion": "zero base velocity; preserve last actually applied upper and posture setpoints through measured-stop/Core drain and subsequent navigation/segments; no grasp detection or success claim",
        "cancellation": "cancel, error, owner loss and budget stop hold measured upper joints and zero base velocity; upper targets are cleared, last applied posture is retained to avoid an unsolicited stand-up",
        "balance": "native Homie V2 controls legs and waist from body velocity, configurable pelvis-height and torso-RPY references; this deployment is not SONIC",
        "bodyPosture": {"available": True, "controller": "homie_v2", "nativeActionIndices": {"pelvisHeightM": 46, "torsoOrientationRpy": [47, 48, 49]},
            "pelvisHeightM": "positive height above support floor, metres; lower targets request crouching through the learned balance controller, never root teleportation",
            "torsoOrientationRpy": "Homie V2 torso roll/pitch/yaw reference in radians; yaw is relative torso orientation, not world navigation heading",
            "default": {"pelvisHeightM": 0.75, "torsoOrientationRpy": {"roll": 0, "pitch": 0, "yaw": 0}},
            "omission": "retain last applied posture, including across navigation, cancellation and subsequent segments",
            "interpolation": "direct segments interpolate across duration; registered reflex outputs use configured per-tick posture slew",
            "maxPelvisSpeedMps": experiments["maxPelvisSpeedMps"], "maxTorsoSpeedRadps": experiments["maxTorsoSpeedRadps"],
            "validatedReachabilityRange": None, "physicalTaskSuccessVerified": False,
            "limitation": "policy inputs are wired, not a promise of a stable target height or ground pickup; inspect actual pelvis height, link poses, contacts and cameras"},
        "policyQueries": 0, "vlaRequired": False,
        "safetyScope": "bounded experimental command interface, not collision-free motion planning or hardware safety certification"}
    if controller == "sonic":
        result["balance"] = "released SONIC velocity planner + G1-mode encoder + decoder control all 29 body joints; 14 fingers retain their physical position actuators"
        result["jointPositionSemantics"] = "absolute robot joint angle references in radians; arm/waist references pass through SONIC motion encoding, while finger references drive existing hand actuators; measured tracking is not guaranteed"
        result["bodyPosture"].update(controller="sonic", pelvisHeightM="positive native motion-planner height reference in metres; G1 encoder has no independent height channel",
            torsoOrientationRpy="relative orientation reference composed with the SONIC planner root orientation before motion encoding",
            limitation="references are passed into released SONIC models; physical stability and reachable poses require measured validation on this 43DoF G1")
        result["policyQueryScope"] = "VLA queries only; low-level controller inference counts are recorded separately"
        result["controllerInference"] = "SONIC encoder/decoder each 20 ms control tick; native planner periodically and on command changes"
    return result


def validate_measured_targets(request, measured_joints, description):
    """The single LR policy boundary, using actual robot groups and run config."""
    request = validate_whole_body_request(request)
    if not isinstance(description, dict) or not isinstance(description.get("jointLimits"), dict):
        raise ValueError("whole_body actual robot contract unavailable")
    duration = request["durationMs"]
    if duration % CONTROL_STEP_MS:
        raise ValueError("whole_body durationMs must match the native 20 ms control tick")
    experiments = description["experimentLimits"]
    velocity = request["velocity"]
    if experiments["maxDurationMs"] is not None and duration > experiments["maxDurationMs"]:
        raise ValueError("whole_body duration exceeds configured experiment limit")
    if experiments["maxTranslationMps"] is not None and math.hypot(velocity["vx"], velocity["vy"]) > experiments["maxTranslationMps"]:
        raise ValueError("whole_body translation exceeds configured experiment limit")
    if experiments["maxYawRateRadps"] is not None and abs(velocity["wz"]) > experiments["maxYawRateRadps"]:
        raise ValueError("whole_body yaw rate exceeds configured experiment limit")
    for name, target in request["upperJointPositions"].items():
        if name not in description["jointLimits"]:
            raise ValueError("whole_body joint is not in the loaded WBC upper-body group: " + name)
        limits = description["jointLimits"][name]
        if not limits["lower"] <= target <= limits["upper"]:
            raise ValueError("whole_body target outside actual robot joint limits: " + name)
        current = measured_joints.get(name, {}).get("position")
        if not _finite(current):
            raise ValueError("whole_body measured start position missing: " + name)
        speed_limit = experiments["maxJointSpeedRadps"]
        if speed_limit is not None and abs(target - current) > speed_limit * duration / 1000 + 1e-6:
            raise ValueError("whole_body target exceeds configured joint interpolation speed: " + name)
    return request


class WholeBodySegment:
    """Deterministic one-segment playback; targets remain fixed across control ticks."""
    def __init__(self, request, joint_names, initial_action, description):
        if len(initial_action) != 50 or any(not _finite(value) for value in initial_action):
            raise ValueError("whole_body requires a finite initial-hold 50D action")
        self.names = list(joint_names)
        measured = {name: {"position": initial_action[i]} for i, name in enumerate(self.names)}
        self.request = validate_measured_targets(request, measured, description)
        self.initial = list(initial_action)
        self.initial[43:46] = [0.0, 0.0, 0.0]
        self.posture_targets = posture_targets(self.request.get("bodyPosture", {}))
        for index, target in self.posture_targets.items():
            speed = description["experimentLimits"]["maxPelvisSpeedMps" if index == 46 else "maxTorsoSpeedRadps"]
            if speed is not None and abs(target - self.initial[index]) > speed * request["durationMs"] / 1000 + 1e-6:
                raise ValueError("whole_body posture exceeds configured interpolation speed; use a longer or intermediate segment")
        self.steps = request["durationMs"] // CONTROL_STEP_MS
        self.completed_steps = 0

    @property
    def complete(self):
        return self.completed_steps >= self.steps

    def next_action(self):
        if self.complete:
            raise RuntimeError("whole_body segment exhausted; measured stop is required")
        self.completed_steps += 1
        fraction = self.completed_steps / self.steps
        action = self.initial.copy()
        for name, target in self.request["upperJointPositions"].items():
            index = self.names.index(name)
            action[index] = self.initial[index] + (target - self.initial[index]) * fraction
        velocity = self.request["velocity"]
        action[43:46] = [velocity["vx"], velocity["vy"], velocity["wz"]]
        for index, target in self.posture_targets.items():
            action[index] = self.initial[index] + (target - self.initial[index]) * fraction
        return action


def posture_targets(posture):
    targets = {46: posture["pelvisHeightM"]} if "pelvisHeightM" in posture else {}
    if "torsoOrientationRpy" in posture:
        targets.update({index: posture["torsoOrientationRpy"][axis] for index, axis in enumerate(("roll", "pitch", "yaw"), 47)})
    return targets


def whole_body_fall_reason(base_height_m, quaternion_wxyz, experiment_limits):
    """Controller attitude guard, not task failure/box loss detection.

    Crouching is not a fall: no nominal-standing-height cutoff is applied.
    This only stops the current execution; it does not latch Core or reset a task.
    """
    if base_height_m <= 0:
        return "robot-base-below-support-floor"
    maximum = experiment_limits["maxBaseTiltRad"]
    if maximum is not None:
        w, x, y, z = quaternion_wxyz
        norm = w*w + x*x + y*y + z*z
        tilt = math.acos(max(-1., min(1., 1. - 2. * (x*x + y*y) / norm)))
        if tilt > maximum:
            return "robot-base-tilt-limit"
    return None


def stopped_whole_body_measurement(request, measured_joints, body_posture=None):
    """Factual angle residuals only; stopping is not semantic task success."""
    targets = request["upperJointPositions"]
    return {"requestedDurationMs": request["durationMs"], "requestedVelocity": deepcopy(request["velocity"]),
        "requestedJointPositions": deepcopy(targets),
        "finalJointPositions": {name: measured_joints[name]["position"] for name in targets},
        "jointPositionErrorsRad": {name: measured_joints[name]["position"] - target for name, target in targets.items()},
        **({"requestedBodyPosture": deepcopy(request["bodyPosture"]), "finalBodyPosture": deepcopy(body_posture)} if "bodyPosture" in request else {}),
        "semanticTaskSuccessClaimed": False}
