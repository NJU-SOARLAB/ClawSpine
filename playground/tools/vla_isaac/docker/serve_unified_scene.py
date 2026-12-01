"""One unmodified local USD world, the same G1 body, and scene-neutral skills.

Container-only. This is a robot execution backend, NOT a task benchmark. A fresh
process is the only scene reset interface. Native VLA language, RGB, measured
43-joint state and returned 50D commands are forwarded without task rewrites.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import hashlib
import io
import json
import math
from pathlib import Path
import signal
import time
import traceback

from g1_control_primitives import UpperBodyHold, finite_list, hold_action, measured_body_posture
from vla_isaac.unified_transport import PROTOCOL, TERMINAL, UnifiedState, start_http
from vla_isaac.whole_body import CONTROL_STEP_MS, WholeBodySegment, describe_whole_body, load_experiment_limits, stopped_whole_body_measurement, whole_body_fall_reason
from vla_isaac.reflex_registry import RegisteredReflexSegment
from vla_isaac.simulation_settings import DEFAULT_SETTINGS, RENDER_PRESETS, public_reflex_observation, background_physics_enabled, robot_contact_observation
from vla_isaac.depth_geometry import camera_calibration, calibration_diagnostics, project_depth
from vla_isaac.stereo_camera import (load_camera_config, projection_spec, stereo_mounts,
    validate_rendered_fov, half_resolution, frame_key)
from scene_configuration import load_scene_configuration, build_scene_assets, configure_scene_contacts
from robot_observations import (local_box_corners, world_box, robot_model_metadata,
    observe_robot_kinematics, observe_contacts)

CHECKPOINT_SHA256 = "83a2b9658f3a775b9e4bb2e2ba10c8c8f4abadd0c93a5e6715da9a922f751518"
POLICY = {"provider": "nvidia-gr00t", "model": "GN1x-Tuned-Arena-G1-Loco-Manipulation/gn1_6", "checkpointSha256": CHECKPOINT_SHA256,
    "controller": "homie_v2", "embodiment": "g1_wbc_joint_43dof", "executionMode": "live"}
WHOLE_BODY_POLICY = {"provider": "clawspine", "model": "bounded-joint-velocity-low-reflex-v1",
    "controller": "homie_v2", "embodiment": "g1_wbc_joint_43dof", "executionMode": "live", "vlaRequired": False}
BACKGROUND_PATH = "/World/envs/env_0/scene"
NAVIGATION_STOP_DISTANCE_M = 0.025
NAVIGATION_STOP_HEADING_RAD = 0.07
NAVIGATION_POSITION_TOLERANCE_M = 0.05
NAVIGATION_HEADING_TOLERANCE_RAD = 0.12
NAVIGATION_MIN_WALK_SPEED_MPS = 0.06
DEFAULT_NAVIGATION_CONFIG = {
    "minWalkSpeedMps": NAVIGATION_MIN_WALK_SPEED_MPS,
    "stopDistanceM": NAVIGATION_STOP_DISTANCE_M,
    "stopHeadingRad": NAVIGATION_STOP_HEADING_RAD,
    "positionToleranceM": NAVIGATION_POSITION_TOLERANCE_M,
    "headingToleranceRad": NAVIGATION_HEADING_TOLERANCE_RAD,
}


def load_navigation_config(path=None):
    """Load controller-owned values once; no live mutation or task predicates."""
    contents = None
    if path is not None:
        source = Path(path)
        if not source.is_file() or source.stat().st_size > 65536:
            raise ValueError("navigation config must be a bounded JSON file")
        contents = source.read_bytes()
        overrides = json.loads(contents)
    else:
        overrides = {}
    if not isinstance(overrides, dict) or set(overrides) - set(DEFAULT_NAVIGATION_CONFIG):
        raise ValueError("unknown navigation configuration fields")
    values = {**DEFAULT_NAVIGATION_CONFIG, **overrides}
    for key, value in values.items():
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value <= 0:
            raise ValueError("navigation configuration requires finite positive numbers: " + key)
    if values["minWalkSpeedMps"] > 0.25:
        raise ValueError("navigation minimum speed exceeds the existing 0.25 m/s cap")
    if values["stopDistanceM"] > values["positionToleranceM"] or values["stopHeadingRad"] > values["headingToleranceRad"]:
        raise ValueError("navigation stop thresholds must not exceed stopped-pose tolerances")
    if values["headingToleranceRad"] > math.pi:
        raise ValueError("navigation heading tolerance must not exceed pi radians")
    identity = {"source": "file" if contents is not None else "legacy-defaults",
                "sha256": hashlib.sha256(contents).hexdigest() if contents is not None else None}
    return values, identity


def vector(values, keys="xyz"):
    return dict(zip(keys, values))


def pose(robot):
    w, x, y, z = finite_list(robot.data.root_quat_w[0])
    return {"frame": "world", "position": vector(finite_list(robot.data.root_pos_w[0])), "orientation": {"x": x, "y": y, "z": z, "w": w}}


def yaw_of(quaternion):
    w, x, y, z = quaternion
    return math.atan2(2 * (w * z + x * y), 1 - 2 * (y * y + z * z))


def angle_error(target, current):
    return math.atan2(math.sin(target - current), math.cos(target - current))


def navigation_command(position, quaternion, target, config=None):
    """Scene-independent low-speed body-frame pose servo (not an oracle route)."""
    config = DEFAULT_NAVIGATION_CONFIG if config is None else config
    yaw = yaw_of(quaternion)
    dx, dy = target["x"] - position[0], target["y"] - position[1]
    distance = math.hypot(dx, dy)
    # At short range, holonomic body-frame correction avoids spinning through
    # 180 degrees to remove a few centimetres of lateral/overshoot error.
    heading = math.atan2(dy, dx) if distance > 0.20 else target["yaw"]
    turn = angle_error(heading, yaw)
    arrival = distance <= config["stopDistanceM"] and abs(angle_error(target["yaw"], yaw)) <= config["stopHeadingRad"]
    # Native Homie V2 switches to its standing policy when the three-command
    # vector norm is <0.05. Do not request a sub-deadzone final walking speed.
    speed = max(config["minWalkSpeedMps"], min(0.25, distance * 0.6)) if distance > config["stopDistanceM"] else 0.0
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


def navigation_stop_measurement(position, quaternion, target, config=None):
    """Compare a genuinely measured stopped pose to the public skill request."""
    config = DEFAULT_NAVIGATION_CONFIG if config is None else config
    position_error = math.hypot(position[0] - target["x"], position[1] - target["y"])
    heading_error = abs(angle_error(target["yaw"], yaw_of(quaternion)))
    w, x, y, z = quaternion
    return {"target": deepcopy(target), "finalPose": {"frame": "world", "position": vector(position),
            "orientation": {"x": x, "y": y, "z": z, "w": w}},
        "positionErrorM": position_error, "headingErrorRad": heading_error,
        "positionToleranceM": config["positionToleranceM"], "headingToleranceRad": config["headingToleranceRad"],
        "converged": position_error <= config["positionToleranceM"] and heading_error <= config["headingToleranceRad"]}


def navigation_stop_outcome(reason, requested_outcome, measurement):
    """No measured residual can resurrect cancelled or failed authority."""
    if not measurement["converged"] and requested_outcome == "stopped":
        return ("navigation-stopped-outside-tolerance" if reason == "navigation-pose-reached" else reason), "failed"
    return reason, requested_outcome


def csv_floats(value, count):
    values = [float(item) for item in value.split(",")]
    if len(values) != count or not all(math.isfinite(x) and abs(x) <= 100 for x in values):
        raise ValueError("invalid finite pose argument")
    return values


def save_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")
    temporary.replace(path)


def make_environment(args, arena_args):
    import gymnasium as gym
    from isaaclab.assets import AssetBaseCfg
    from isaaclab.sensors import CameraCfg
    from isaaclab.sim import DomeLightCfg, PinholeCameraCfg
    from isaaclab_arena.assets.background import Background
    from isaaclab_arena.embodiments.g1.g1 import G1WBCJointEmbodiment
    from isaaclab_arena.environments.arena_env_builder import ArenaEnvBuilder
    from isaaclab_arena.environments.isaaclab_arena_environment import IsaacLabArenaEnvironment
    from isaaclab_arena.scene.scene import Scene
    from isaaclab_arena.tasks.no_task import NoTask
    from isaaclab_arena.utils.pose import Pose
    x, y, floor_z, yaw = csv_floats(args.spawn, 4)
    data, source_identity = load_scene_configuration(args.scene_config) if getattr(args, "scene_config", None) else (None, {})
    assets, objects = build_scene_assets(data, args.scene_usd, floor_z)
    robot = G1WBCJointEmbodiment(enable_cameras=True, use_tiled_camera=False,
        initial_pose=Pose(position_xyz=(x, y, floor_z + 0.78), rotation_wxyz=(math.cos(yaw / 2), 0, 0, math.sin(yaw / 2))))
    environment = IsaacLabArenaEnvironment(name="clawspine_unified_scene", scene=Scene(assets), embodiment=robot, task=NoTask())
    builder = ArenaEnvBuilder(environment, arena_args)
    name, cfg = builder.build_registered()
    cfg.sim.device = "cpu"
    # Fabric-backed environment joint measurements use PhysX tensors, not USD
    # drive targets. Neither task success nor automatic reset terms exist.
    cfg.seed, cfg.scene.num_envs = args.seed, 1
    preset = RENDER_PRESETS[getattr(args, "simulation_settings", DEFAULT_SETTINGS)["renderQuality"]]
    cfg.sim.render_interval = max(1, round(preset["sensorPeriodS"] / cfg.sim.dt))
    cfg.sim.render.enable_shadows = preset["shadows"]
    cfg.sim.render.enable_reflections = preset["reflections"]
    cfg.sim.render.enable_global_illumination = preset["globalIllumination"]
    camera_config = load_camera_config(getattr(args, "camera_config", None))
    camera_projection = projection_spec(camera_config)
    mounts = stereo_mounts(cfg.scene.robot_head_cam.offset, camera_config["baselineM"])
    cfg.scene.robot_head_cam.width, cfg.scene.robot_head_cam.height = camera_config["width"], camera_config["height"]
    cfg.scene.robot_head_cam.spawn = PinholeCameraCfg(focal_length=camera_projection["focalLength"],
        horizontal_aperture=camera_projection["horizontalAperture"], vertical_aperture=camera_projection["verticalAperture"],
        clipping_range=(0.05, 100))
    cfg.scene.robot_head_cam.offset = mounts["left"]
    cfg.scene.robot_head_cam.data_types = ["rgb", "distance_to_image_plane"]
    cfg.scene.robot_head_cam.update_period = preset["sensorPeriodS"]
    # Request latest CameraData too, but Fabric may still leave that USD view
    # stale: the actual render product and a PhysX mount cross-check are used.
    cfg.scene.robot_head_cam.update_latest_camera_pose = True
    cfg.scene.robot_right_cam = deepcopy(cfg.scene.robot_head_cam)
    cfg.scene.robot_right_cam.prim_path = cfg.scene.robot_head_cam.prim_path + "Right"
    cfg.scene.robot_right_cam.offset = mounts["right"]
    cfg.scene.third_person_cam = CameraCfg(prim_path="{ENV_REGEX_NS}/ObserverCamera", update_period=preset["sensorPeriodS"],
        width=preset["observerSize"][0], height=preset["observerSize"][1], data_types=["rgb"], spawn=PinholeCameraCfg(focal_length=20, horizontal_aperture=24,
        clipping_range=(0.05, 100)), offset=CameraCfg.OffsetCfg(pos=tuple(csv_floats(args.observer_eye, 3)), rot=(1, 0, 0, 0), convention="world"))
    cfg.scene.light = AssetBaseCfg(prim_path="/World/UnifiedDome", spawn=DomeLightCfg(intensity=650))
    contacts = configure_scene_contacts(cfg, assets, data)
    if getattr(args, "controller", "homie_v2") == "sonic":
        from sonic_action import configure_sonic
        configure_sonic(cfg, args.sonic_model_dir, args.seed)
    env = gym.make(name, cfg=cfg)
    env.unwrapped.clawspine_scene_metadata = {"objects": objects, "contacts": contacts, "sourceIdentity": source_identity,
        "backgroundUsd": assets[0].usd_path}
    env.unwrapped.clawspine_camera_config = camera_config
    if env.unwrapped.termination_manager.active_terms:
        raise RuntimeError("unexpected task/automatic-reset termination in scene-neutral backend")
    return env


class SceneMeasurements:
    """Generic live environment joints; public observed catalog, private audit."""
    def __init__(self, base):
        import omni.usd
        import omni.physics.tensors as tensors
        from pxr import Usd, UsdGeom, UsdPhysics
        self.base, self.stage = base, omni.usd.get_context().get_stage()
        self.usd, self.geom, self.physics = Usd, UsdGeom, UsdPhysics
        root = self.stage.GetPrimAtPath(BACKGROUND_PATH)
        if not root.IsValid():
            raise RuntimeError("composed background root missing")
        self.tensor_view = tensors.create_simulation_view("torch")
        self.tensor_view.set_subspace_roots("/")
        self.articulations = []
        self.catalog = {}
        self.dynamic = {}
        bbox = UsdGeom.BBoxCache(Usd.TimeCode.Default(), ["default", "render", "proxy"])
        for child in root.GetChildren():
            if not child.IsA(UsdGeom.Xformable):
                continue
            bound = bbox.ComputeWorldBound(child).ComputeAlignedRange()
            if bound.IsEmpty():
                continue
            self.catalog[str(child.GetPath())] = {"id": str(child.GetPath()), "label": child.GetName(),
                "bounds": {"min": list(bound.GetMin()), "max": list(bound.GetMax())},
                "boundsSource": "authored-composed-USD-not-navigation-or-reachability-proof", "joints": []}
        for prim in Usd.PrimRange(root):
            if not prim.HasAPI(UsdPhysics.ArticulationRootAPI):
                continue
            path = str(prim.GetPath())
            owner = next((key for key in self.catalog if path == key or path.startswith(key + "/")), None)
            # Authored background articulation metadata may be disabled in
            # PhysX. Mark unavailable instead of inventing a zero measurement
            # or preventing unrelated robot/object observation from starting.
            try:
                view = self.tensor_view.create_articulation_view(path)
                if view.count != 1:
                    raise RuntimeError("no unique live PhysX articulation")
            except (AttributeError, RuntimeError) as error:
                if owner:
                    self.catalog[owner].setdefault("unavailableJointObservations", []).append(
                        {"path": path, "available": False, "reason": type(error).__name__})
                continue
            names = list(view.shared_metatype.dof_names)
            authored = {}
            for child in Usd.PrimRange(prim):
                if child.IsA(UsdPhysics.RevoluteJoint) or child.IsA(UsdPhysics.PrismaticJoint):
                    joint = UsdPhysics.Joint(child)
                    revolute = child.IsA(UsdPhysics.RevoluteJoint)
                    limits = [child.GetAttribute("physics:" + key).Get() for key in ("lowerLimit", "upperLimit")]
                    limits = [math.radians(value) if revolute else value for value in limits]
                    authored[child.GetName()] = {"id": str(child.GetPath()), "path": str(child.GetPath()), "name": child.GetName(),
                        "type": "revolute" if revolute else "prismatic", "unit": "rad" if revolute else "m",
                        "lower": limits[0], "upper": limits[1], "bodies": [[str(p) for p in relation.GetTargets()]
                        for relation in (joint.GetBody0Rel(), joint.GetBody1Rel())]}
            metadata = []
            for name in names:
                row = authored.get(name)
                if row is None:
                    row = {"id": path + "/" + name, "path": path + "/" + name, "name": name, "type": "generic", "unit": "unknown", "lower": None, "upper": None}
                metadata.append(row)
            self.articulations.append((path, view, metadata))
            if owner:
                self.catalog[owner]["joints"].extend(deepcopy(metadata))
        for row in base.clawspine_scene_metadata["objects"]:
            asset = base.scene[row["name"]]
            path = asset.cfg.prim_path.replace("{ENV_REGEX_NS}", "/World/envs/env_0").replace(".*", "0")
            bound = bbox.ComputeWorldBound(self.stage.GetPrimAtPath(path)).ComputeAlignedRange()
            bounds = {"min": list(bound.GetMin()), "max": list(bound.GetMax())}
            self.dynamic[row["name"]] = (asset, local_box_corners(bounds, finite_list(asset.data.root_pos_w[0]), finite_list(asset.data.root_quat_w[0])))
            self.catalog[row["name"]] = {**row, "id": row["name"], "primPath": path, "bounds": bounds,
                "boundsSource": "initial-composed-AABB-transported-by-live-rigid-pose; conservative-not-interior-or-reachability", "joints": []}
        self.robot_model = robot_model_metadata(self.stage, base.scene["robot"])
        self.contacts = base.clawspine_scene_metadata["contacts"]

    def measure_objects(self):
        result = {}
        for name, (asset, corners) in self.dynamic.items():
            position, quaternion = finite_list(asset.data.root_pos_w[0]), finite_list(asset.data.root_quat_w[0])
            result[name] = {"pose": pose(asset), "linearVelocity": finite_list(asset.data.root_lin_vel_w[0]),
                "angularVelocity": finite_list(asset.data.root_ang_vel_w[0]), "bounds": world_box(corners, position, quaternion),
                "source": "live-PhysX-rigid-object-state"}
        return result

    def measure(self):
        result = {}
        for path, view, metadata in self.articulations:
            positions = finite_list(view.get_dof_positions()[0])
            velocities = finite_list(view.get_dof_velocities()[0])
            for index, row in enumerate(metadata):
                result[row["id"]] = {**row, "position": positions[index], "velocity": velocities[index], "source": "live-PhysX-articulation-tensor"}
        return result


class NativePolicy:
    def __init__(self, args, state):
        self.args, self.state = args, state
        self.pool = ThreadPoolExecutor(1, thread_name_prefix="unified-native-vla")
        self.policy, self.execution_id = None, None

    def get(self, observation, execution):
        import torch
        from isaaclab_arena.policy.action_chunking_client import ActionChunkingClientSidePolicy
        with torch.inference_mode():
            if self.policy is None:
                parser = ActionChunkingClientSidePolicy.add_args_to_parser(argparse.ArgumentParser())
                config = parser.parse_args(["--remote_host", self.args.remote_host, "--remote_port", str(self.args.remote_port), "--remote_timeout_ms", "60000", "--policy_device", "cpu"])
                config.num_envs = 1
                self.policy = ActionChunkingClientSidePolicy.from_args(config)
                protocol = self.policy.protocol
                if (protocol.action_dim, protocol.action_horizon, protocol.action_chunk_length) != (50, 50, 50):
                    raise RuntimeError("native VLA must return pinned 50D actions")
                if set(protocol.observation_keys) != {"camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"}:
                    raise RuntimeError("unexpected native observation contract")
                original = self.policy.remote_client.get_action

                def query(obs):
                    with self.state.lock:
                        e = self.state.execution
                        self.state.tick()
                        if e["status"] != "active" or e["executionId"] != self.execution_id:
                            raise RuntimeError("native policy authority revoked")
                        if e["policyQueriesAttempted"] >= e["maxPolicyQueries"]:
                            self.state.request_stop("native-query-budget-exhausted", "stopped")
                            raise RuntimeError("native query budget exhausted")
                        e["policyQueriesAttempted"] += 1
                        query_number = e["policyQueriesAttempted"]
                    started = time.monotonic()
                    value = original(obs)
                    with self.state.lock:
                        self.state.tick()
                        if self.state.execution is not e or e["status"] != "active":
                            raise RuntimeError("late native output rejected after authority revoked")
                        e["policyQueriesCompleted"] += 1
                        self.state.event("native-model-query", executionId=e["executionId"], query=query_number, durationMs=(time.monotonic() - started) * 1000)
                    return value
                self.policy.remote_client.get_action = query
            if self.execution_id != execution["executionId"]:
                self.execution_id = execution["executionId"]
                self.policy.reset()
                # Exact caller intent, not a task-family default or hidden plan.
                self.policy.set_task_description(execution["request"]["intent"])
            return self.policy.get_action(None, observation)


class Recorder:
    def __init__(self, base, state, scene, args, navigation_config=None):
        import omni.replicator.core as rep
        self.base, self.state, self.scene, self.args = base, state, scene, args
        self.navigation_config = DEFAULT_NAVIGATION_CONFIG if navigation_config is None else navigation_config
        self.camera_config = base.clawspine_camera_config
        self.stereo_params = {}
        for eye, name in (("left", "robot_head_cam"), ("right", "robot_right_cam")):
            camera = base.scene[name]
            annotator = rep.AnnotatorRegistry.get_annotator("CameraParams")
            annotator.attach(camera.render_product_paths[0])
            self.stereo_params[eye] = annotator
        self.floor_z = csv_floats(args.spawn, 4)[2]
        self.action_term = base.action_manager.get_term("g1_action")
        self.sequence, self.frame_sequence, self.sim_time, self.control_source = 0, 0, 0.0, "authoring-hold"
        self.original_update = base.scene.update
        self.last_camera = 0
        self.quiet_since = None
        self.kinematics = None
        self.media = state.output / "media"
        self.media.mkdir(exist_ok=True)
        self.frame_index = (self.media / "frames.jsonl").open("x")

        def observed_update(dt):
            self.original_update(dt)
            if dt > 0:
                self.sim_time += float(dt)
                self.sequence += 1
                with state.lock:
                    if state.execution and state.execution["status"] in ("active", "stopping"):
                        state.execution["physicsSteps"] += 1
                self.capture_measurements()
        base.scene.update = observed_update

    def capture_measurements(self):
        robot, state = self.base.scene["robot"], self.state
        linear = finite_list(robot.data.root_lin_vel_w[0])
        angular = finite_list(robot.data.root_ang_vel_w[0])
        joints = {name: {"position": float(robot.data.joint_pos[0, i]), "velocity": float(robot.data.joint_vel[0, i])} for i, name in enumerate(robot.joint_names)}
        upper_speed = max(abs(v["velocity"]) for name, v in joints.items() if not any(part in name for part in ("hip", "knee", "ankle")))
        measurements = {"linearSpeedMps": math.sqrt(sum(x * x for x in linear)), "angularSpeedRadps": math.sqrt(sum(x * x for x in angular)), "upperJointSpeedRadps": upper_speed}
        if hasattr(self.action_term, "controller"):
            measurements["controllerInferenceCounts"] = dict(self.action_term.controller.inference_counts)
        body_posture = measured_body_posture(robot, self.action_term, self.floor_z)
        quiet = measurements["linearSpeedMps"] <= 0.10 and measurements["angularSpeedRadps"] <= 0.20 and upper_speed <= 0.20
        with state.lock:
            e = state.execution
            if e and e["status"] == "stopping" and self.control_source == e.get("holdMode", "measured-hold") and quiet:
                measurements["holdMode"] = self.control_source
                self.quiet_since = self.sim_time if self.quiet_since is None else self.quiet_since
                measurements["stableDurationS"] = self.sim_time - self.quiet_since
                if measurements["stableDurationS"] >= 0.50:
                    if e["skill"] == "navigate":
                        measurements["navigation"] = navigation_stop_measurement(finite_list(robot.data.root_pos_w[0]),
                            finite_list(robot.data.root_quat_w[0]), e["request"]["target"], self.navigation_config)
                        e["reason"], e["_outcome"] = navigation_stop_outcome(e["reason"], e.get("_outcome", "stopped"), measurements["navigation"])
                        state.event("navigation-stopped-pose", identity=e["identity"], measurement=measurements["navigation"])
                    elif e["skill"] == "whole_body" and "reflex" not in e["request"]:
                        measurements["wholeBody"] = stopped_whole_body_measurement(e["request"], joints, body_posture)
                        state.event("whole-body-stopped-joints", identity=e["identity"], measurement=measurements["wholeBody"])
                    state.finish_stopped(measurements)
            else:
                self.quiet_since = None
            # Kinematics at the real control boundary, not four repeated copies
            # of the large Jacobian per control tick. Its own stamp is retained.
            fresh_kinematics = self.kinematics is None or self.sequence % self.base.cfg.decimation == 0
            if fresh_kinematics:
                self.kinematics = {**observe_robot_kinematics(robot, getattr(self, "upper_names", None)),
                    "sequence": self.sequence, "simTimeS": self.sim_time}
            kinematics = self.kinematics
            objects = self.scene.measure_objects()
            contacts = observe_contacts(self.base, self.scene.contacts)
            common = {"schema": "clawspine.unified-sim-sample.v1", "runId": state.run_id, "sceneId": state.scene_id,
                "robotId": state.robot_id, "embodiment": "g1_wbc_joint_43dof", "sequence": self.sequence,
                "capturedAtMs": int(time.time() * 1000), "clock": state.measured_clock(), "simTimeS": self.sim_time,
                "phase": state.phase, "pose": pose(robot), "bodyPosture": body_posture, "joints": joints, "baseLinearVelocity": vector(linear),
                "baseAngularVelocity": vector(angular), "measurements": measurements, "controlSource": self.control_source,
                "sceneJoints": self.scene.measure(), "objects": objects,
                "kinematics": kinematics if fresh_kinematics else {"refSequence": kinematics["sequence"]}, "contacts": contacts,
                "execution": state.status()}
            state.audit_snapshot = deepcopy(common)
            if state.log_sampler.audit_due(state.settings, state.clock(), e["executionId"] if e else None, e["status"] if e else "idle"):
                state.audit.write(json.dumps({**common, "retention": "full" if state.settings["logging"]["full"] else "sampled-wall-time"}, allow_nan=False) + "\n")
                state.audit.flush()
            state.snapshot = {key: deepcopy(common[key]) for key in ("robotId", "sequence", "capturedAtMs", "clock", "simTimeS", "pose", "bodyPosture", "joints", "execution")}
            state.snapshot["objects"] = deepcopy(self.scene.catalog)
            for name, value in objects.items():
                state.snapshot["objects"][name].update(deepcopy(value))
            state.snapshot["kinematics"] = kinematics
            state.snapshot["contacts"] = contacts
            state.snapshot["robotContacts"] = robot_contact_observation(contacts, self.scene.robot_model["bodyNames"])
            for obj in state.snapshot["objects"].values():
                obj["joints"] = [common["sceneJoints"].get(joint["id"], joint) for joint in obj["joints"]]
            state.snapshot["streams"] = state.stream_health()
        return common

    def cameras(self):
        import numpy as np
        from PIL import Image
        self.frame_sequence += 1
        metadata = {"frameId": f"{self.state.clock_id}-{self.frame_sequence}", "sequence": self.frame_sequence,
            "capturedAtMs": int(time.time() * 1000), "clock": self.state.measured_clock(), "simTimeS": self.sim_time,
            "encoding": "png", "phase": self.state.phase, "executionId": self.state.execution["executionId"] if self.state.execution else None,
            "episodeId": self.state.execution["identity"]["episodeId"] if self.state.execution else None}
        files = {}
        archive_channels = self.state.log_sampler.image_channels(self.state.settings, self.state.clock())
        def publish(key, pixels, frame, archive=False):
            stream = io.BytesIO()
            Image.fromarray(pixels.astype(np.uint8)).save(stream, format="PNG", compress_level=2)
            png = stream.getvalue()
            with self.state.lock:
                self.state.frames[key] = (frame, png)
            if archive:
                file = f"{key.replace(':', '-')}-{self.frame_sequence:07d}.png"
                (self.media / file).write_bytes(png)
                files[key] = {"file": file, "sha256": hashlib.sha256(png).hexdigest(),
                    **{name: frame[name] for name in ("eye", "intrinsics", "cameraPose") if name in frame}}

        for eye, name in (("left", "robot_head_cam"), ("right", "robot_right_cam"), (None, "third_person_cam")):
            camera = self.base.scene[name]
            camera.update(0.0, force_recompute=True)
            pixels = camera.data.output["rgb"][0].detach().cpu().numpy()[..., :3]
            if pixels.ndim != 3 or not np.isfinite(pixels).all() or pixels.std() < 0.3:
                raise RuntimeError("actual camera pixels missing or flat: " + name)
            frame = {**metadata, "width": pixels.shape[1], "height": pixels.shape[0]}
            if eye is None:
                publish("third_person", pixels, frame, "third_person" in archive_channels)
                continue
            rendered = self.stereo_params[eye].get_data()
            intrinsics, camera_pose = camera_calibration(camera, rendered)
            fov = validate_rendered_fov(intrinsics, self.camera_config)
            frame.update(eye=eye, sensorId=name, stereoBaselineM=self.camera_config["baselineM"],
                intrinsics=intrinsics, cameraPose=camera_pose, fov=fov, resolution="full", sampling="native")
            publish(frame_key("rgb", eye, "full"), pixels, frame,
                "rgb" in archive_channels and self.state.settings["logging"]["full"])
            reduced_rgb, reduced_intrinsics = half_resolution(pixels, intrinsics)
            reduced_frame = {**frame, "width": reduced_rgb.shape[1], "height": reduced_rgb.shape[0],
                "intrinsics": reduced_intrinsics, "resolution": "half", "sampling": "factor-two point sample, full(u,v)=(2*u,2*v)"}
            publish(frame_key("rgb", eye), reduced_rgb, reduced_frame,
                "rgb" in archive_channels and (eye == "left" or self.state.settings["logging"]["full"]))
            depth = camera.data.output["distance_to_image_plane"][0].detach().cpu().numpy()
            source_depth = np.asarray(depth, dtype="<f4").reshape(camera.cfg.height, camera.cfg.width)
            depth, _ = half_resolution(source_depth, intrinsics)
            depth_bytes = depth.tobytes(order="C")
            depth_meta = {**reduced_frame, "encoding": "32FC1", "unit": "m",
                "depthSource": "RTX-distance_to_image_plane; not stereo-matching estimation"}
            key = frame_key("depth", eye)
            with self.state.lock:
                self.state.frames[key] = (depth_meta, depth_bytes)
            if eye == "left":
                # Use native measured rays; source pixel/depth samples enable audit.
                cloud = {**metadata, **project_depth(source_depth, intrinsics, camera_pose, pixels)}
                cloud["calibration"] = calibration_diagnostics(camera, rendered, intrinsics, camera_pose, self.base.scene["robot"])
                cloud["calibration"]["outputIntrinsics"] = reduced_intrinsics
                cloud["calibration"]["sampling"] = reduced_frame["sampling"]
                cloud.pop("encoding", None)
                with self.state.lock:
                    self.state.pointcloud = cloud
            if "depth" in archive_channels:
                depth_file = f"depth-{eye}-{self.frame_sequence:07d}.f32"
                (self.media / depth_file).write_bytes(depth_bytes)
                files[key] = {"file": depth_file, "sha256": hashlib.sha256(depth_bytes).hexdigest(), "encoding": "32FC1", "unit": "m",
                    "width": depth.shape[1], "height": depth.shape[0], "eye": eye, "intrinsics": reduced_intrinsics, "cameraPose": camera_pose}
        if files:
            self.frame_index.write(json.dumps({**metadata, "files": files,
                "retention": "full-selected-channels" if self.state.settings["logging"]["full"] else "low-frequency-wall-time"}) + "\n")
            self.frame_index.flush()


def apply_live_render_settings(base, state):
    """Documented pinned IsaacLab/RTX knobs; observer resolution needs restart."""
    preset = RENDER_PRESETS[state.settings["renderQuality"]]
    base.cfg.sim.render_interval = max(1, round(preset["sensorPeriodS"] / base.cfg.sim.dt))
    for name in ("robot_head_cam", "robot_right_cam", "third_person_cam"):
        base.scene[name].cfg.update_period = preset["sensorPeriodS"]
    import carb
    config = carb.settings.get_settings()
    for setting, key in (("/rtx/shadows/enabled", "shadows"), ("/rtx/reflections/enabled", "reflections"),
                         ("/rtx/indirectDiffuse/enabled", "globalIllumination")):
        config.set_bool(setting, preset[key])


def scheduling_description(asynchronous):
    return ("fixed-step CPU physics; runs independently of LLM/tool waits, max wall-clock realtime, retained posture hold with zero base velocity between skills"
            if asynchronous else "fixed-step CPU physics; paused between skills and while awaiting native policy") + "; independent wall-clock owner watchdog remains active"


def translation_obstructed(base, action, floor_z):
    """Same ray clearance in every commanded translation direction, no route."""
    import omni.physx
    p = finite_list(base.scene["robot"].data.root_pos_w[0])
    yaw = yaw_of(finite_list(base.scene["robot"].data.root_quat_w[0]))
    direction = world_translation_direction(float(action[0, 43]), float(action[0, 44]), yaw)
    if direction is None:
        return False
    query = omni.physx.get_physx_scene_query_interface()
    for height in (0.20, 0.65, 1.0):
        origin = (p[0] + direction[0] * 0.20, p[1] + direction[1] * 0.20, floor_z + height)
        hit = query.raycast_closest(origin, direction, 0.35)
        if hit.get("hit") and "/Robot/" not in str(hit.get("rigidBody", "")):
            return True
    return False


def run(args, state, app, arena_args):
    import torch
    navigation_profile = getattr(args, "_navigation_profile", None)
    if navigation_profile is None:
        navigation_profile = load_navigation_config(getattr(args, "navigation_config", None))
    navigation_config, navigation_config_identity = navigation_profile
    with torch.inference_mode():
        args.simulation_settings = deepcopy(state.settings)
        env = make_environment(args, arena_args)
        base = env.unwrapped
        state.active_render_quality = state.settings["renderQuality"]
        applied_render_quality = state.active_render_quality
        observation, _ = env.reset(seed=args.seed)
        robot = base.scene["robot"]
        term = base.action_manager.get_term("g1_action")
        controller_name = getattr(args, "controller", "homie_v2")
        if len(robot.joint_names) != 43 or term.action_dim != 50:
            raise RuntimeError("wrong actual G1 embodiment")
        whole_body_mode = getattr(args, "control_mode", "vla") == "whole_body"
        whole_body_description = None
        if whole_body_mode:
            if not math.isclose(base.step_dt, CONTROL_STEP_MS / 1000, rel_tol=0, abs_tol=1e-9):
                raise RuntimeError("whole_body requires actual native 50 Hz control")
            if hasattr(term, "upper_joint_names"):
                actual_upper_names = list(term.upper_joint_names)
            else:
                wbc_names = {index: name for name, index in term.wbc_g1_joints_order.items()}
                actual_upper_names = [wbc_names[int(index)] for index in term.robot_model.get_joint_group_indices("upper_body")]
            whole_body_description = describe_whole_body(list(robot.joint_names),
                finite_list(robot.data.soft_joint_pos_limits[0]), actual_upper_names,
                load_experiment_limits(getattr(args, "whole_body_config", None)), controller=controller_name)
        scene = SceneMeasurements(base)
        recorder = Recorder(base, state, scene, args, navigation_config)
        recorder.upper_names = actual_upper_names if whole_body_mode else None
        base.scene["third_person_cam"].set_world_poses_from_view(torch.tensor([csv_floats(args.observer_eye, 3)], device=base.device), torch.tensor([csv_floats(args.observer_target, 3)], device=base.device))
        held = hold_action(robot, term, torch)
        upper_hold = UpperBodyHold(robot, term, torch, actual_upper_names) if whole_body_mode else None
        for _ in range(100):
            observation, *_ = env.step(held)
        floor_z = csv_floats(args.spawn, 4)[2]
        height = float(robot.data.root_pos_w[0, 2]) - floor_z
        if not 0.55 < height < 0.95 or state.audit_snapshot["measurements"]["linearSpeedMps"] > 0.3:
            raise RuntimeError("G1 did not establish actual supported standing in this scene")
        recorder.cameras()
        recorder.capture_measurements()
        import carb
        actual_render_gpu = carb.settings.get_settings().get("/renderer/activeGpu")
        state.phase = "ready"
        state.description = {"protocol": PROTOCOL, "robotId": state.robot_id, "embodiment": "g1_wbc_joint_43dof",
            "jointNames": list(robot.joint_names), "policy": {**(WHOLE_BODY_POLICY if whole_body_mode else POLICY), "controller": controller_name},
            "skills": ["navigate", "whole_body"] if whole_body_mode else ["navigate", "manipulate"], "cameraKinds": ["rgb", "depth", "third_person"],
            "cameraRig": {**base.clawspine_camera_config, "eyes": ["left", "right"], "parallelOpticalAxes": True,
                "rgbResolution": "native 1080p or half (default); square pixels, no crop or ISP", "depthResolution": "half native RGB per axis",
                "depthSource": "RTX image-plane distance, not stereo matching", "baselineSource": "configurable research assumption; replace with hardware calibration"},
            "scene": {"id": args.scene_id, **base.clawspine_scene_metadata["sourceIdentity"],
                "backgroundUsd": base.clawspine_scene_metadata["backgroundUsd"],
                **({"assetSha256": hashlib.sha256(Path(args.scene_usd).read_bytes()).hexdigest()} if args.scene_usd else {})},
            "robotModel": scene.robot_model,
            "observations": "actual head/observer RGB, robot proprioception, generic composed object/joint catalog and measured scene joint state; no goal predicates or reference plan",
            "taskJudge": False, "physicsDevice": "cpu", "renderDevice": f"cuda:{actual_render_gpu}" if actual_render_gpu is not None else "unreported",
            "renderer": {"requestedActiveGpu": args.render_gpu, "activeGpu": actual_render_gpu,
                "multiGpuEnabled": carb.settings.get_settings().get("/renderer/multiGpu/enabled"),
                "runtimeCache": getattr(args, "runtime_cache", None)}, "nativeActionDim": 50,
            "noPolicy": args.no_policy, "navigation": "bounded local pose servo, no global planner; obstacles cause a measured stop",
            "navigationParameters": dict(navigation_config), "navigationConfigIdentity": navigation_config_identity,
            "navigationTolerance": {"positionM": navigation_config["positionToleranceM"], "headingRad": navigation_config["headingToleranceRad"],
                "verifiedAt": "after-actual-0.5-second-measured-stop", "outsideTolerance": "failed-no-authority-resume"},
            "scheduling": scheduling_description(state.settings["asyncSimulation"]),
            "logging": "sampled wall-time audit + lifecycle/tool receipts + optional low-frequency RGB by default; full sensor logging is opt-in",
            "manipulation": "zero-shot native box-specialized GR00T; fixture skill coverage unproven"}
        if whole_body_mode:
            state.description.update(controlMode="whole_body", wholeBody=whole_body_description,
                manipulation="VLA bypassed; upper joint references plus body velocity and selected controller posture references; not autonomous IK or grasp planning",
                nativeVlaClientInstantiated=False)
        if controller_name == "sonic":
            state.description["controller"] = deepcopy(term.controller.provenance)
            state.description["policy"]["controllerModel"] = deepcopy(term.controller.provenance)
        if state.reflex_registry is not None:
            state.description["lowReflexes"] = {"available": True, "entrypoint": "step(observation, elapsed_s, parameters)",
                "controlStepMs": CONTROL_STEP_MS, "source": "workspace Python .py file", "versionBinding": "captured source SHA at admission",
                "output": "upperJointPositions absolute radians + velocity body vx/vy/wz + optional bodyPosture pelvisHeightM/torsoOrientationRpy; configured per-tick joint/posture slew applied",
                "isolation": "trusted code, no security sandbox; only public observations passed, no simulator handle"}
        save_json(state.output / "ready.json", {"description": state.description, "initial": state.audit_snapshot,
            "spawn": csv_floats(args.spawn, 4), "automaticTaskResets": False, "sceneOrObjectWritesAfterSpawn": 0})
        state.event("backend-ready", actualJointCount=43, sceneJointCount=len(state.audit_snapshot["sceneJoints"]))
        native = None if whole_body_mode else NativePolicy(args, state)
        future, future_execution, active_id = None, None, None
        segment = None
        last_render = 0

        def advance_background():
            # Holding is a standing controller output, not a replay of the
            # previous locomotion command. LLM waiting must not freeze physics
            # in async mode, nor keep the last requested base velocity alive.
            nonlocal observation
            started = time.monotonic()
            recorder.control_source = "asynchronous-standing-hold"
            action = upper_hold.action() if upper_hold is not None else held
            observation, *_ = env.step(action)
            # Simulate at most real time while waiting; slow hardware can run
            # below 1x. This does not promise hard real-time controller latency.
            time.sleep(max(0.0, base.step_dt - (time.monotonic() - started)))

        try:
            while not state.closed.is_set() and app.is_running():
                state.reload_settings()
                if applied_render_quality != state.settings["renderQuality"]:
                    apply_live_render_settings(base, state)
                    applied_render_quality = state.settings["renderQuality"]
                state.description["scheduling"] = scheduling_description(state.settings["asyncSimulation"])
                render_period = RENDER_PRESETS[state.settings["renderQuality"]]["dashboardPeriodS"]
                state.tick()
                with state.lock:
                    e = state.execution
                    status = e["status"] if e else "idle"
                # A revoked inference may finish after measured physical stop.
                # Its result never crosses into the next execution's authority.
                if future is not None and (e is None or future_execution != e["executionId"] or status in TERMINAL):
                    if future.done():
                        try:
                            future.result()
                        except Exception:
                            pass
                        future = None
                    elif status == "active" and e["skill"] == "manipulate":
                        time.sleep(0.005)
                        continue
                if status in TERMINAL or status == "idle":
                    if state.shutdown_requested:
                        state.closed.set()
                        continue
                    if background_physics_enabled(state.settings, status):
                        advance_background()
                    if time.monotonic() - last_render >= render_period:
                        base.sim.render()
                        recorder.cameras()
                        recorder.capture_measurements()
                        last_render = time.monotonic()
                    elif not state.settings["asyncSimulation"]:
                        time.sleep(0.01)
                    continue
                if active_id != e["executionId"]:
                    active_id = e["executionId"]
                    held = upper_hold.action() if upper_hold is not None else hold_action(robot, term, torch)
                    recorder.quiet_since = None
                    segment = None
                    if e["skill"] == "whole_body" and status == "active":
                        try:
                            segment = (RegisteredReflexSegment(e["request"], e["_reflexModule"], list(robot.joint_names), finite_list(held[0]), whole_body_description)
                                if "reflex" in e["request"] else WholeBodySegment(e["request"], list(robot.joint_names), finite_list(held[0]), whole_body_description))
                            state.event("whole-body-segment-started", identity=e["identity"], executionId=e["executionId"],
                                durationMs=e["request"]["durationMs"], startJoints=finite_list(robot.data.joint_pos[0]),
                                startJointTargets=finite_list(held[0, :43]),
                                startTargetSource="retained-applied-upper-setpoints" if upper_hold.targets is not None else "measured-position",
                                vlaClientInstantiated=False, policyQueries=0)
                        except (ValueError, RuntimeError) as error:
                            with state.lock:
                                state.request_stop("whole-body-invalid-measured-start:" + str(error), "failed")
                            continue
                if status == "stopping":
                    hold_mode = e.get("holdMode", "measured-hold")
                    if recorder.control_source != hold_mode:
                        recorder.quiet_since = None
                        if upper_hold is not None and hold_mode == "commanded-upper-hold":
                            held = upper_hold.action()
                        else:
                            if upper_hold is not None:
                                upper_hold.clear()
                            held = upper_hold.action() if upper_hold is not None else hold_action(robot, term, torch)
                    recorder.control_source = hold_mode
                    action = held
                    with state.lock:
                        e["holdControlSteps"] += 1
                elif e["skill"] == "navigate":
                    command, arrived = navigation_command(finite_list(robot.data.root_pos_w[0]), finite_list(robot.data.root_quat_w[0]), e["request"]["target"], navigation_config)
                    action = held.clone()
                    action[0, 43:46] = torch.tensor(command, device=base.device)
                    if arrived or translation_obstructed(base, action, floor_z):
                        with state.lock:
                            state.request_stop("navigation-pose-reached" if arrived else "navigation-obstacle", "stopped" if arrived else "failed",
                                "commanded-upper-hold" if arrived and whole_body_mode else "measured-hold")
                        continue
                    recorder.control_source = "navigation-" + controller_name.replace("_", "-")
                    with state.lock:
                        e["navigationControlSteps"] += 1
                elif e["skill"] == "whole_body":
                    if segment.complete:
                        with state.lock:
                            state.request_stop("whole-body-segment-complete", "stopped", "commanded-upper-hold")
                        continue
                    try:
                        if isinstance(segment, RegisteredReflexSegment):
                            action_value = segment.next_action(public_reflex_observation(state.snapshot, state.settings))
                            with state.lock:
                                e["lowReflexTicks"] += 1
                        else:
                            action_value = segment.next_action()
                        action = torch.tensor([action_value], dtype=held.dtype, device=base.device)
                    except Exception as error:
                        with state.lock:
                            state.event("low-reflex-error", identity=e["identity"], error=str(error), errorType=type(error).__name__)
                            state.request_stop("low-reflex-error:" + str(error), "failed")
                        continue
                    if not torch.isfinite(action).all():
                        with state.lock:
                            state.request_stop("whole-body-nonfinite-native-action", "failed")
                        continue
                    if translation_obstructed(base, action, floor_z):
                        with state.lock:
                            state.request_stop("whole-body-translation-obstacle", "failed")
                        continue
                    recorder.control_source = ("registered-low-reflex-" if isinstance(segment, RegisteredReflexSegment) else "whole-body-joint-velocity-") + controller_name.replace("_", "-")
                    with state.lock:
                        e["wholeBodyControlSteps"] += 1
                else:
                    if args.no_policy:
                        with state.lock:
                            state.request_stop("native-policy-disabled-development-canary", "failed")
                        continue
                    if future is None:
                        # Only native protocol observation inputs are copied.
                        policy_obs = {"camera_obs": {"robot_head_cam_rgb": observation["camera_obs"]["robot_head_cam_rgb"].detach().clone()},
                            "policy": {"robot_joint_pos": observation["policy"]["robot_joint_pos"].detach().clone()}}
                        future_execution = e["executionId"]
                        future = native.pool.submit(native.get, policy_obs, deepcopy(e))
                    if not future.done():
                        # Preserve agent-paced inference by default. Async mode
                        # advances real physics using a zero-velocity hold while
                        # the independent watchdog still revokes stale authority.
                        if background_physics_enabled(state.settings, status, awaiting_policy=True):
                            advance_background()
                        if time.monotonic() - last_render >= render_period:
                            base.sim.render()
                            recorder.cameras()
                            recorder.capture_measurements()
                            last_render = time.monotonic()
                        time.sleep(0.005)
                        continue
                    try:
                        action = future.result()
                        if future_execution != e["executionId"] or tuple(action.shape) != (1, 50) or not torch.isfinite(action).all():
                            raise RuntimeError("invalid or foreign native action")
                    except Exception as error:
                        with state.lock:
                            state.request_stop("native-policy-error:" + type(error).__name__, "failed")
                            state.event("native-policy-error", error=str(error))
                        future = None
                        continue
                    future = None
                    with state.lock:
                        if e["status"] != "active":
                            continue
                        e["nativeControlSteps"] += 1
                    recorder.control_source = "native-gr00t-50d"
                    # Hold measured upper joint positions at the instant of stop,
                    # not a returned future policy command or initial pose.
                    held = hold_action(robot, term, torch)
                with state.lock:
                    holding = recorder.control_source in ("measured-hold", "commanded-upper-hold")
                    if (holding and (e["status"] != "stopping" or recorder.control_source != e.get("holdMode", "measured-hold"))) or (not holding and e["status"] != "active"):
                        continue
                    state.event("robot-control", executionId=e["executionId"], identity=e["identity"],
                        controlSource=recorder.control_source, action50d=finite_list(action[0]),
                        nextPhysicsSequence=recorder.sequence + 1)
                # The watchdog is independent of rendering/PhysX and must never
                # wait behind a complete simulator step holding the owner lock.
                observation, *_ = env.step(action)
                if upper_hold is not None and recorder.control_source != "measured-hold":
                    upper_hold.applied(action)
                with state.lock:
                    base_height = float(robot.data.root_pos_w[0, 2]) - floor_z
                    fall_reason = (whole_body_fall_reason(base_height, finite_list(robot.data.root_quat_w[0]), whole_body_description["experimentLimits"])
                        if whole_body_mode else "robot-base-height-fall" if base_height < 0.45 else None)
                    if fall_reason:
                        state.request_stop(fall_reason, "failed")
                if time.monotonic() - last_render >= render_period:
                    recorder.cameras()
                    recorder.last_camera = recorder.sequence
                    last_render = time.monotonic()
                if state.execution["status"] in TERMINAL:
                    save_json(state.output / ("execution-" + state.execution["executionId"] + ".json"), state.status())
        finally:
            save_json(state.output / "backend-final.json", {"phase": state.phase, "execution": state.status(), "lastMeasurement": state.audit_snapshot})
            if native is not None:
                native.pool.shutdown(wait=False, cancel_futures=True)
            env.close()


def runtime_kit_arguments(render_gpu, runtime_cache=None):
    if type(render_gpu) is not int or render_gpu < 0:
        raise ValueError("render GPU must be a nonnegative visible device index")
    values = [f"--/renderer/activeGpu={render_gpu}", "--/renderer/multiGpu/enabled=false", "--/app/settings/persistent=false"]
    if runtime_cache:
        cache = Path(runtime_cache).resolve()
        if any(char.isspace() for char in str(cache)):
            raise ValueError("Kit's space-delimited arguments require a runtime-cache path without whitespace")
        cache.mkdir(parents=True, exist_ok=True)
        # Kit resolves actual directories through path tokens. Merely setting
        # an unused /app/cachePath key does not redirect renderer I/O.
        values.extend((f"--/app/userConfigPath={cache}/user.config.json", f"--/app/tokens/cache={cache}/kit",
                       f"--/app/tokens/data={cache}/data", f"--/app/tokens/logs={cache}/logs"))
    return " ".join(values)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--scene-usd")
    source.add_argument("--scene-config", help="Generic registry background/object scene data, loaded before admission only")
    parser.add_argument("--scene-id", required=True)
    parser.add_argument("--spawn", required=True, help="x,y,floorZ,yawRadians; pre-admission fixture only")
    parser.add_argument("--observer-eye", required=True)
    parser.add_argument("--observer-target", required=True)
    parser.add_argument("--run-id", required=True)
    parser.add_argument("--robot-id", default="g1")
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--token-file", required=True)
    parser.add_argument("--admin-token-file", required=True)
    parser.add_argument("--port", type=int, default=28561)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--remote-host", default="127.0.0.1")
    parser.add_argument("--remote-port", type=int, default=28557)
    parser.add_argument("--no-policy", action="store_true")
    parser.add_argument("--control-mode", choices=("vla", "whole_body"), default="vla")
    parser.add_argument("--controller", choices=("homie_v2", "sonic"), default="homie_v2")
    parser.add_argument("--sonic-model-dir", help="External gear_sonic_deploy directory containing policy/release and planner/target_vel/V2")
    parser.add_argument("--whole-body-config", help="Optional JSON low-reflex experiment limits; explicit null disables a limit")
    parser.add_argument("--robot-workspace", help="Trusted model-editable workspace containing registered Python Low Reflex modules")
    parser.add_argument("--settings-file", help="Read-only host-persisted plugin preferences JSON; live reloaded, no scene/control authority")
    parser.add_argument("--camera-config", help="Optional frozen stereo camera JSON: width,height,horizontalFovDeg,baselineM (vertical FOV follows aspect ratio)")
    parser.add_argument("--navigation-config", help="Frozen local navigation controller JSON; affects navigate only, not direct whole_body commands")
    parser.add_argument("--render-gpu", type=int, default=0, help="Renderer visible GPU index; independent of CPU physics")
    parser.add_argument("--runtime-cache", help="Per-worker writable Kit cache/data/config directory, required for process-isolated concurrent workers")
    args = parser.parse_args()
    args._navigation_profile = load_navigation_config(args.navigation_config)
    # Kubernetes and scheduler containers need not have Docker's marker. Actual
    # Isaac/Arena imports below are required; outer launchers record runtime pin.
    state = UnifiedState(args.robot_id, args.scene_id, args.run_id, args.output_dir, settings_file=args.settings_file)
    if args.robot_workspace:
        state.enable_reflexes(args.robot_workspace)
    server = start_http(state, args.token_file, args.admin_token_file, args.port)
    app = None

    def stop(_signal, _frame):
        import faulthandler
        save_json(state.output / "shutdown-request.json", {"signal": _signal, "capturedAtMs": int(time.time() * 1000), "owner": "clawspine-body"})
        faulthandler.dump_traceback_later(10, repeat=False)
        with state.lock:
            state.shutdown_requested = True
            if state.execution and state.execution["status"] in ("active", "stopping"):
                state.request_stop("process-shutdown", "cancelled")
            else:
                state.closed.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    try:
        from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
        from isaaclab_arena.utils.isaaclab_utils.simulation_app import get_app_launcher
        arena_parser = get_isaaclab_arena_cli_parser()
        kit_arguments = runtime_kit_arguments(args.render_gpu, args.runtime_cache)
        if not any("--kit_args" in action.option_strings for action in arena_parser._actions):
            raise RuntimeError("installed Arena/AppLauncher lacks required --kit_args GPU/cache isolation support")
        arena_args = arena_parser.parse_args(["--headless", "--enable_cameras", "--device", "cpu", "--num_envs", "1", "--no-solve-relations", "--seed", str(args.seed),
            "--kit_args=" + kit_arguments])
        app = get_app_launcher(arena_args).app
        # Kit may install process handlers during SimulationApp initialization.
        # The body owns cooperative stop and measured drain for this process.
        save_json(state.output / "signal-handlers.json", {"afterKitSigterm": str(signal.getsignal(signal.SIGTERM)), "afterKitSigint": str(signal.getsignal(signal.SIGINT))})
        signal.signal(signal.SIGTERM, stop)
        signal.signal(signal.SIGINT, stop)
        run(args, state, app, arena_args)
    except BaseException as error:
        save_json(state.output / "failure.json", {"error": str(error), "type": type(error).__name__, "traceback": traceback.format_exc(), "taskSuccessClaimed": False})
        traceback.print_exc()
    finally:
        state.closed.set()
        server.shutdown()
        state.events.close()
        state.audit.close()
        if app:
            app.close()


if __name__ == "__main__":
    main()
