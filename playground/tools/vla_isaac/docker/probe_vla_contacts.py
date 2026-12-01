"""One bounded, contact-witnessed native VLA episode, outside the Harness.

Container-only; no environment reset after initial reset. The only task changes
are disabling the three auto-reset terminations, adding a read-only contact
sensor and depth channel, and manual fail/stop conditions. Native GR00T action
mapping and WBC are untouched. A model must release the object itself: the
runner never opens fingers, attaches objects, teleports, or fabricates contact.
"""

from __future__ import annotations

import argparse
from copy import deepcopy
from dataclasses import asdict
import hashlib
import json
import math
import os
from pathlib import Path
import sys
import time
import traceback
from uuid import uuid4

from probe_arena_scene import concrete_path, finite_list, hold_action
from run_recorded_baseline import (
    argument_parser as baseline_parser, configure_before_make, load_dependencies, public_arguments,
)
from vla_isaac.evidence import ManipulationWitness, Sample


SCHEMA = "clawspine.arena-native-vla-physical-contacts.v1"


def configure_support_sleep(cfg, enabled, rigid_props_factory=None):
    """Explicit measurement condition, never an unchanged official baseline.

    Keeping two measured bodies in the solver prevents sleeping from suppressing
    their real contact reports. This does not substitute a cached force, apply
    an external force, or change any acceptance threshold. All other authored
    body properties, including mass/gravity/friction/damping, remain unchanged.
    """
    report = {"enabled": bool(enabled), "explicitOptInFlag": "--disable-support-sleep",
              "measurementConditionChanged": bool(enabled), "bodies": {},
              "scope": "brown_box and blue_sorting_bin only; no global sleeping setting",
              "sideEffects": "These two bodies remain in contact solving; additional CPU work and genuine residual "
                             "jitter may become visible. No forces are cached, invented or injected."}
    for name in ("brown_box", "blue_sorting_bin"):
        spawn = getattr(cfg.scene, name).spawn
        original = getattr(spawn, "rigid_props", None)
        original_threshold = getattr(original, "sleep_threshold", None)
        report["bodies"][name] = {"originalConfiguredSleepThreshold": original_threshold,
                                  "requestedSleepThresholdOverride": 0.0 if enabled else None}
        if enabled:
            if original is None:
                if rigid_props_factory is None:
                    from isaaclab.sim import RigidBodyPropertiesCfg

                    rigid_props_factory = RigidBodyPropertiesCfg
                replacement = rigid_props_factory(sleep_threshold=0.0)
            else:
                replacement = deepcopy(original)
                replacement.sleep_threshold = 0.0
            spawn.rigid_props = replacement
    return report


def inspect_original_support_sleep(cfg, report):
    """Read source USD plus schema fallback before spawning the instrumented scene."""
    from pxr import PhysxSchema, Usd, UsdGeom, UsdPhysics
    from isaaclab_arena.utils.usd_helpers import open_stage

    defaults_stage = Usd.Stage.CreateInMemory()
    defaults_prim = UsdGeom.Xform.Define(defaults_stage, "/Defaults").GetPrim()
    default_threshold = PhysxSchema.PhysxRigidBodyAPI.Apply(defaults_prim).GetSleepThresholdAttr().Get()
    if default_threshold is None or not math.isfinite(float(default_threshold)):
        raise ValueError("Cannot resolve the actual PhysX schema sleep-threshold fallback")
    for name, metadata in report["bodies"].items():
        source = getattr(cfg.scene, name).spawn.usd_path
        with open_stage(source) as stage:
            bodies = [prim for prim in stage.Traverse() if prim.HasAPI(UsdPhysics.RigidBodyAPI)]
            if len(bodies) != 1:
                raise ValueError("Expected one source rigid body for each measured support asset")
            prim = bodies[0]
            attr = prim.GetAttribute("physxRigidBody:sleepThreshold")
            source_value = attr.Get() if attr.IsValid() else None
            original = metadata["originalConfiguredSleepThreshold"]
            effective = original if original is not None else source_value if source_value is not None else default_threshold
            metadata.update({"sourceUsd": str(source), "sourceRigidBodyPrim": str(prim.GetPath()),
                             "sourceUsdSleepThreshold": source_value,
                             "sourceUsdHasAuthoredSleepThreshold": bool(attr.IsValid() and attr.HasAuthoredValueOpinion()),
                             "schemaDefaultSleepThreshold": float(default_threshold),
                             "originalEffectiveSleepThreshold": float(effective),
                             "originalEffectiveValueSource": "configured" if original is not None else "source-usd"
                                                            if source_value is not None else "physx-schema-fallback"})


def write_result(output, result):
    temporary = output / "physical-contacts.json.tmp"
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(result, stream, indent=2, allow_nan=False)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(output / "physical-contacts.json")


def contact_paths(readiness):
    """Only the previously measured pinned scene can supply exact filter paths."""
    if readiness.get("status") != "passed" or readiness.get("environment") != "galileo_g1_locomanip_pick_and_place":
        raise ValueError("A passed pinned Galileo scene-readiness artifact is required")
    source = readiness["contactWitnessPreparation"]
    groups = {key: source[key] for key in (
        "leftHandRigidBodyPaths", "rightHandRigidBodyPaths", "destinationFilterPaths"
    )}
    filters = []
    indices = {}
    for group, paths in groups.items():
        if not isinstance(paths, list) or not paths or len(paths) > 32:
            raise ValueError("Missing or unbounded actual contact filter group")
        indices[group] = list(range(len(filters), len(filters) + len(paths)))
        for path in paths:
            if (not isinstance(path, str) or not path.startswith("/World/envs/env_0/")
                    or any(character in path for character in "*[](){}|?\\")):
                raise ValueError("Contact filters must be exact measured single-environment prim paths")
        filters.extend(paths)
    if len(filters) != len(set(filters)):
        raise ValueError("Contact filter groups overlap")
    sensor_path = source["objectSensorPrimPath"]
    if not sensor_path.startswith("/World/envs/env_0/brown_box/"):
        raise ValueError("Unexpected object contact sensor prim")
    return sensor_path, filters, indices


def configure_contacts(cfg, builder, readiness, args):
    configure_before_make(cfg, args)
    expected_path, filters, indices = contact_paths(readiness)
    sensor_cfg = builder.arena_env.task.pick_up_object.get_contact_sensor_cfg(filters)
    if concrete_path(sensor_cfg.prim_path) != expected_path:
        raise ValueError("Current Arena object contact helper disagrees with measured rigid-body path")
    sensor_cfg.update_period = 0.0
    sensor_cfg.history_length = max(4, cfg.decimation)
    sensor_cfg.max_contact_data_count_per_prim = 128
    sensor_cfg.track_pose = True
    cfg.scene.object_contact = sensor_cfg
    if not cfg.scene.brown_box.spawn.activate_contact_sensors:
        raise ValueError("Object spawn does not activate actual contact reports")
    camera = cfg.scene.robot_head_cam
    if "rgb" not in camera.data_types:
        raise ValueError("Pinned RGB observation is missing")
    camera.data_types = list(dict.fromkeys([*camera.data_types, "distance_to_image_plane"]))
    disabled = []
    for name in ("success", "time_out", "object_dropped"):
        if getattr(cfg.terminations, name, None) is None:
            raise ValueError(f"Pinned auto-reset termination is missing: {name}")
        setattr(cfg.terminations, name, None)
        disabled.append(name)
    return {"objectSensorPrimPath": expected_path, "filters": filters, "groups": indices,
            "supportSleep": configure_support_sleep(cfg, getattr(args, "disable_support_sleep", False)),
            "disabledAutoResetTerms": disabled, "depthOutput": "distance_to_image_plane",
            "contactQuantity": "Normal force vectors, not friction or total contact force",
            "captureTiming": "Every actual physics scene.update; no interpolation, smoothing or synthetic force"}


def rotate_vector(quaternion, point):
    """Rotate by an actual normalized wxyz quaternion, with no scale assumption."""
    w, x, y, z = quaternion
    norm = math.sqrt(w * w + x * x + y * y + z * z)
    if not math.isfinite(norm) or abs(norm - 1) > 0.01:
        raise ValueError("Invalid measured quaternion")
    w, x, y, z = (value / norm for value in quaternion)
    px, py, pz = point
    tx, ty, tz = 2 * (y * pz - z * py), 2 * (z * px - x * pz), 2 * (x * py - y * px)
    return (px + w * tx + y * tz - z * ty,
            py + w * ty + z * tx - x * tz,
            pz + w * tz + x * ty - y * tx)


def inverse_rotate(quaternion, point):
    return rotate_vector((quaternion[0], *(-value for value in quaternion[1:])), point)


def contained_in_shallow_bin(box_corners, object_position, object_quaternion, bin_position,
                             bin_quaternion, bin_bounds, wall_margin_m=0.02):
    """Full box footprint inside conservative bin bounds, bottom below its rim.

    The actual ~5 cm shallow bin cannot contain a ~20 cm box entirely below its
    rim. This geometric test alone proves nothing: destination normal contact,
    release, carry, gravity, and settling are independently mandatory.
    """
    transformed = []
    for corner in box_corners:
        offset = rotate_vector(object_quaternion, corner)
        world = [object_position[axis] + offset[axis] for axis in range(3)]
        transformed.append(inverse_rotate(bin_quaternion, [world[axis] - bin_position[axis] for axis in range(3)]))
    lower = [min(point[axis] for point in transformed) for axis in range(3)]
    upper = [max(point[axis] for point in transformed) for axis in range(3)]
    inside = all(lower[axis] >= bin_bounds["min"][axis] + wall_margin_m
                 and upper[axis] <= bin_bounds["max"][axis] - wall_margin_m for axis in (0, 1))
    inside = inside and bin_bounds["min"][2] - 0.005 <= lower[2] <= bin_bounds["max"][2] + 0.01
    return bool(inside), {"boxMinInBinFrame": lower, "boxMaxInBinFrame": upper}


def release_observed(sample, threshold):
    return (sample.object_contained and sample.destination_contact_n >= threshold
            and sample.left_grasp_contact_n < threshold and sample.right_grasp_contact_n < threshold)


def grasp_aware_hold(robot, term, last_native_action, torch):
    if tuple(last_native_action.shape) != (1, 50) or not bool(torch.isfinite(last_native_action).all()):
        raise ValueError("Cannot preserve an invalid last native WBC command")
    if float(last_native_action[0, 46].cpu()) <= 0:
        raise ValueError("Last native pelvis-height command is not positive")
    action = hold_action(robot, term, torch)
    # The four measured/current joint and native-command constraints matter:
    # preserve grasp joints, stop navigation, preserve last pelvis height/RPY.
    action[:, 46:50] = last_native_action[:, 46:50].to(action.device)
    return action


def geometry_corners_in_physics_frame(stage, asset_metadata, rigid_path, quaternion):
    from pxr import Gf, Usd, UsdGeom

    rigid_prim = stage.GetPrimAtPath(rigid_path)
    if not rigid_prim.IsValid():
        raise ValueError("Measured object rigid-body prim is absent from actual stage")
    bbox = UsdGeom.BBoxCache(Usd.TimeCode.Default(), [UsdGeom.Tokens.default_, UsdGeom.Tokens.render,
                                                   UsdGeom.Tokens.proxy])
    matrix = UsdGeom.XformCache().GetLocalToWorldTransform(rigid_prim)
    points = []
    for shape in asset_metadata["geometries"]:
        prim = stage.GetPrimAtPath(shape["path"])
        if not prim.IsValid() or str(prim.GetTypeName()) != shape["type"]:
            raise ValueError("Actual object geometry differs from scene readiness")
        bounds = bbox.ComputeRelativeBound(prim, rigid_prim).ComputeAlignedRange()
        for corner in range(8):
            local = [bounds.GetMax()[axis] if corner & (1 << axis) else bounds.GetMin()[axis] for axis in range(3)]
            # Include actual authored scale/rotation but never a potentially
            # stale USD translation immediately after the initial PhysX reset.
            offset = matrix.TransformDir(Gf.Vec3d(*local))
            points.append(inverse_rotate(quaternion, [float(offset[axis]) for axis in range(3)]))
    if not points or not all(math.isfinite(value) for point in points for value in point):
        raise ValueError("Cannot measure bounded physical geometry")
    return points


def attachment_audit(stage, object_path):
    """Inspect actual USD constraints; no inference from object following alone."""
    from pxr import Usd, UsdPhysics

    attachments = []
    scanned = 0
    for prim in stage.Traverse():
        scanned += 1
        is_joint = prim.IsA(UsdPhysics.Joint)
        is_attachment = "attachment" in str(prim.GetTypeName()).lower() or any(
            "attachment" in str(schema).lower() for schema in prim.GetAppliedSchemas())
        if not (is_joint or is_attachment):
            continue
        if is_joint and UsdPhysics.Joint(prim).GetJointEnabledAttr().Get() is False:
            continue
        targets = [str(target) for relation in prim.GetRelationships() for target in relation.GetTargets()]
        if any(target == object_path or object_path.startswith(target + "/")
               or target.startswith(object_path + "/") for target in targets):
            attachments.append({"path": str(prim.GetPath()), "targets": targets})
    return {"attachments": attachments, "stagePrimsScanned": scanned}


class PhysicalSampler:
    """Read after actual physics updates, never fabricate missing sensor values."""

    def __init__(self, base, output, readiness, setup, episode_id, query_count, on_sample=None):
        import torch
        import omni.usd
        from pxr import PhysxSchema, UsdPhysics

        self.torch, self.UsdPhysics, self.PhysxSchema = torch, UsdPhysics, PhysxSchema
        self.base, self.output, self.setup = base, output, setup
        self.robot, self.box, self.bin = (base.scene[key] for key in ("robot", "brown_box", "blue_sorting_bin"))
        self.sensor = base.scene["object_contact"]
        self.stage = omni.usd.get_context().get_stage()
        self.rigid_path = setup["objectSensorPrimPath"]
        self.prim = self.stage.GetPrimAtPath(self.rigid_path)
        if not self.prim.IsValid() or not self.prim.HasAPI(UsdPhysics.RigidBodyAPI):
            raise ValueError("Actual sensed object is not a rigid body")
        for path in setup["filters"]:
            prim = self.stage.GetPrimAtPath(path)
            if not prim.IsValid() or not prim.HasAPI(UsdPhysics.RigidBodyAPI):
                raise ValueError(f"Actual contact filter is not an existing rigid body: {path}")
        if self.sensor.num_bodies != 1 or self.sensor.contact_physx_view.filter_count != len(setup["filters"]):
            raise ValueError("PhysX resolved a different sensor/filter shape than the exact configured mapping")
        support_paths = {"brown_box": self.rigid_path,
                         "blue_sorting_bin": setup["filters"][setup["groups"]["destinationFilterPaths"][0]]}
        self.support_sleep_attributes = []
        for name, path in support_paths.items():
            prim = self.stage.GetPrimAtPath(path)
            attr = prim.GetAttribute("physxRigidBody:sleepThreshold")
            actual = attr.Get() if attr.IsValid() else None
            metadata = setup["supportSleep"]["bodies"][name]
            if setup["supportSleep"]["enabled"] and actual is None:
                raise ValueError("Explicit no-sleep measurement override was not authored on the actual body")
            effective = float(actual) if actual is not None else metadata["schemaDefaultSleepThreshold"]
            metadata.update({"actualRigidBodyPrimPath": path, "actualUsdSleepThreshold": actual,
                             "actualEffectiveSleepThreshold": effective,
                             "actualUsdHasAuthoredSleepThreshold": bool(attr.IsValid() and attr.HasAuthoredValueOpinion())})
            expected = 0.0 if setup["supportSleep"]["enabled"] else metadata["originalEffectiveSleepThreshold"]
            if not math.isfinite(effective) or not math.isclose(effective, expected, rel_tol=1e-6, abs_tol=1e-9):
                raise ValueError(f"Actual {name} sleep threshold disagrees with explicit measurement setup")
            self.support_sleep_attributes.append((name, prim, expected, metadata["schemaDefaultSleepThreshold"]))
        self.query_count = query_count
        self.on_sample = on_sample
        self.witness = ManipulationWitness(episode_id=episode_id)
        self.stream = (output / "physical-samples.jsonl").open("x", encoding="utf-8")
        self.physics_steps = 0
        self.control_step = 0
        self.phase = "initial"
        self.armed = False
        self.bytes_written = 0
        self.latest = None
        self.max_forces = {"left": 0.0, "right": 0.0, "destination": 0.0}
        self.audit = attachment_audit(self.stage, self.rigid_path)
        self.upper_indices = [index for index, name in enumerate(self.robot.joint_names)
                              if base.action_manager.get_term("g1_action").wbc_g1_joints_order[name] >= 12]
        self.initial_root = finite_list(self.robot.data.root_pos_w[0])
        self.box_corners = geometry_corners_in_physics_frame(
            self.stage, readiness["assets"]["brown_box"], self.rigid_path,
            finite_list(self.box.data.root_quat_w[0]))
        bin_path = setup["filters"][setup["groups"]["destinationFilterPaths"][0]]
        bin_corners = geometry_corners_in_physics_frame(
            self.stage, readiness["assets"]["blue_sorting_bin"], bin_path,
            finite_list(self.bin.data.root_quat_w[0]))
        self.bin_bounds = {"min": [min(point[axis] for point in bin_corners) for axis in range(3)],
                           "max": [max(point[axis] for point in bin_corners) for axis in range(3)]}
        self.geometry = {"objectCornersInPhysicsBodyFrame": self.box_corners, "binBoundsInPhysicsBodyFrame": self.bin_bounds,
                         "wallMarginM": 0.02, "binFloorToleranceM": 0.005, "binRimToleranceM": 0.01,
                         "criterion": "Full object footprint inside conservative bin bounds; bottom at/below rim. "
                                      "Actual bin support contact and released hands independently required."}
        self.original_update = base.scene.update

        def observed_update(*args, **kwargs):
            returned = self.original_update(*args, **kwargs)
            if self.armed:
                actual_dt = kwargs.get("dt", args[0] if args else None)
                if actual_dt is None or not math.isclose(float(actual_dt), float(base.physics_dt), abs_tol=1e-9):
                    raise ValueError("Unexpected timestep at actual physics sample boundary")
                self.physics_steps += 1
                self.capture()
            return returned

        base.scene.update = observed_update
        self.capture()

    def capture(self):
        torch = self.torch
        actual_sleep = {}
        for name, prim, _, fallback in self.support_sleep_attributes:
            attr = prim.GetAttribute("physxRigidBody:sleepThreshold")
            value = attr.Get() if attr.IsValid() else None
            if self.setup["supportSleep"]["enabled"] and value is None:
                raise ValueError("Explicit no-sleep measurement property disappeared inside the episode")
            actual_sleep[name] = float(value) if value is not None else fallback
        if any(not math.isclose(actual_sleep[name], expected, rel_tol=1e-6, abs_tol=1e-9)
               for name, _, expected, _ in self.support_sleep_attributes):
            raise ValueError("Sleep-threshold measurement condition changed inside one physical episode")
        matrix = self.sensor.data.force_matrix_w
        if matrix is None or tuple(matrix.shape) != (1, 1, len(self.setup["filters"]), 3):
            raise ValueError("Actual filtered normal-force matrix is missing or has changed shape")
        if not bool(torch.isfinite(matrix).all()):
            raise ValueError("Actual contact sensor produced non-finite forces")
        norms = torch.linalg.vector_norm(matrix[0, 0], dim=-1)
        forces = [float(norms[self.setup["groups"][key]].sum().cpu()) for key in (
            "leftHandRigidBodyPaths", "rightHandRigidBodyPaths", "destinationFilterPaths")]
        root = finite_list(self.robot.data.root_pos_w[0])
        obj = finite_list(self.box.data.root_pos_w[0])
        contained, containment = contained_in_shallow_bin(
            self.box_corners, obj, finite_list(self.box.data.root_quat_w[0]),
            finite_list(self.bin.data.root_pos_w[0]), finite_list(self.bin.data.root_quat_w[0]), self.bin_bounds)
        body = self.UsdPhysics.RigidBodyAPI(self.prim)
        dynamic = body.GetRigidBodyEnabledAttr().Get() is not False and body.GetKinematicEnabledAttr().Get() is not True
        gravity_enabled = (self.PhysxSchema.PhysxRigidBodyAPI(self.prim).GetDisableGravityAttr().Get() is not True
                           and float(self.base.cfg.sim.gravity[2]) < 0)
        sample = Sample(
            sim_time_s=self.physics_steps * float(self.base.physics_dt), robot_position=tuple(root),
            object_position=tuple(obj), object_speed_mps=float(torch.linalg.vector_norm(self.box.data.root_lin_vel_w[0]).cpu()),
            robot_linear_speed_mps=float(torch.linalg.vector_norm(self.robot.data.root_lin_vel_w[0]).cpu()),
            robot_angular_speed_rps=float(torch.linalg.vector_norm(self.robot.data.root_ang_vel_w[0]).cpu()),
            upper_body_max_joint_speed_rps=float(self.robot.data.joint_vel[0, self.upper_indices].abs().max().cpu()),
            left_grasp_contact_n=forces[0], right_grasp_contact_n=forces[1], destination_contact_n=forces[2],
            object_contained=contained, object_dynamic=bool(dynamic), gravity_enabled=bool(gravity_enabled),
            attachment_present=bool(self.audit["attachments"]), policy_query_count=self.query_count())
        # Persist raw measured data before a strict witness rejection can raise.
        payload = {"type": "actual-post-physics-sample", "controlStep": self.control_step, "phase": self.phase,
                   "sample": asdict(sample), "normalForceVectorsWorld": finite_list(matrix[0, 0]),
                   "netNormalForceWorld": finite_list(self.sensor.data.net_forces_w[0, 0]),
                   "actualSupportSleepThresholds": actual_sleep,
                   "containment": containment, "attachmentAuditControlStep": self.control_step,
                   "attachmentAudit": self.audit}
        line = json.dumps(payload, separators=(",", ":"), allow_nan=False) + "\n"
        self.bytes_written += len(line.encode())
        if self.bytes_written > 128 * 1024 * 1024:
            raise ValueError("Bounded physical evidence byte limit exceeded")
        self.stream.write(line)
        self.stream.flush()
        self.latest = sample
        for key, force in zip(self.max_forces, forces, strict=True):
            self.max_forces[key] = max(self.max_forces[key], force)
        self.witness.add(sample)
        if self.on_sample is not None:
            self.on_sample(sample)
        gravity = finite_list(self.robot.data.projected_gravity_b[0])
        tilt = math.acos(max(-1.0, min(1.0, -gravity[2])))
        if obj[2] < -0.6:
            raise ValueError("Manual object-drop stop: measured object below -0.6m")
        if tilt > 0.9 or self.initial_root[2] - root[2] > 0.55:
            raise ValueError("Manual fall stop: excessive actual body tilt or height drop")

    def before_step(self, step, phase):
        self.control_step, self.phase = step, phase
        # No API action can create attachments: policy only returns action tensors.
        # Audit actual constraints every control cycle; physics samples within
        # that cycle share the same structural audit, but never share force data.
        self.audit = attachment_audit(self.stage, self.rigid_path)

    def close(self):
        self.armed = False
        self.base.scene.update = self.original_update
        self.stream.close()


def save_camera(base, output, label):
    import numpy as np
    from PIL import Image

    sensor = base.scene["robot_head_cam"]
    rgb = sensor.data.output["rgb"][0].detach().cpu().numpy()
    depth = sensor.data.output["distance_to_image_plane"][0].detach().cpu().numpy()
    if rgb.shape != (480, 640, 3) or rgb.dtype != np.uint8 or float(rgb.std()) <= 5:
        raise ValueError("Actual rendered head RGB frame is invalid")
    if depth.shape[:2] != (480, 640) or not np.isfinite(depth).any():
        raise ValueError("Actual depth camera output is absent/unrendered")
    Image.fromarray(rgb).save(output / f"{label}-rgb.png")
    # Preserve genuine inf/invalid depth pixels, never invent finite replacements.
    np.save(output / f"{label}-depth.npy", depth, allow_pickle=False)
    valid = depth[np.isfinite(depth)]
    return {"rgbFile": f"{label}-rgb.png", "depthFile": f"{label}-depth.npy", "rgbShape": list(rgb.shape),
            "depthShape": list(depth.shape), "depthQuantity": "distance_to_image_plane, metres",
            "finiteDepthFraction": float(np.isfinite(depth).mean()), "validDepthMinM": float(valid.min()),
            "validDepthMaxM": float(valid.max()), "invalidDepthPixelsPreserved": True}


def run(args, output, result):
    import torch

    readiness = json.loads(Path(args.scene_readiness).read_text())
    result["sceneReadinessSha256"] = hashlib.sha256(Path(args.scene_readiness).read_bytes()).hexdigest()
    deps = load_dependencies()
    parser = deps.policy_class.add_args_to_parser(deps.environments_parser(deps.base_parser()))
    public_args = parser.parse_args(public_arguments(args))
    public_args.num_episodes, public_args.num_steps = 1, None
    builder = deps.builder(public_args)
    name, cfg = builder.build_registered()
    setup = configure_contacts(cfg, builder, readiness, args)
    inspect_original_support_sleep(cfg, setup["supportSleep"])
    result["setup"] = setup
    write_result(output, result)
    env = policy = sampler = None
    started = time.monotonic()
    try:
        env = deps.make(name, cfg=cfg)
        base = env.unwrapped
        if base.num_envs != 1 or str(base.device) != args.device or base.termination_manager.active_terms:
            raise ValueError("Expected one CPU environment with all auto-reset terminations disabled")
        deps.set_seed(args.seed, env)
        observation, _ = env.reset(seed=args.seed)
        if not args.stand_only:
            policy = deps.policy_class.from_args(public_args)
            policy.reset()
            policy.set_task_description(builder.arena_env.task.get_task_description())
        query_count = lambda: 0 if policy is None else policy.recorder.remote_completed
        sampler = PhysicalSampler(base, output, readiness, setup, result["episodeId"], query_count)
        result.update({"status": "sampling", "geometry": sampler.geometry,
                       "actualPhysicsDt": float(base.physics_dt), "actualControlDt": float(base.step_dt),
                       "actualJointNames": list(base.scene["robot"].joint_names),
                       "initialCamera": save_camera(base, output, "initial")})
        write_result(output, result)
        term = base.action_manager.get_term("g1_action")
        action = hold_action(sampler.robot, term, torch) if args.stand_only else None
        sampler.armed = True
        release_seen = False
        maximum = min(25, args.max_steps) if args.stand_only else args.max_steps
        for step in range(1, maximum + 1):
            if time.monotonic() - started > args.max_wall_seconds:
                raise TimeoutError("Bounded physical probe wall-time limit reached")
            if policy is not None:
                if policy.recorder.closed:
                    raise ValueError("Model query recorder closed; cannot prove further real inference")
                with torch.inference_mode():
                    action = policy.get_action(env, observation)
            sampler.before_step(step, "native-policy" if policy else "standing-only")
            previous_physics_steps = sampler.physics_steps
            with torch.inference_mode():
                observation, _, terminated, truncated, _ = env.step(action)
            if sampler.physics_steps - previous_physics_steps != cfg.decimation:
                raise ValueError("Missing or extra physical sample boundary within native control step")
            if bool(terminated.any()) or bool(truncated.any()):
                result["initialResetOnly"] = False
                raise ValueError("Unexpected environment termination/autoreset")
            result["nativeControlSteps"] = step
            if step % 25 == 0:
                result.update({"witness": sampler.witness.result(), "maxMeasuredNormalForcesN": sampler.max_forces})
                write_result(output, result)
            if policy and release_observed(sampler.latest, sampler.witness.thresholds.min_contact_n):
                release_seen = True
                result["modelReleaseObservedAtStep"] = step
                result["releaseCamera"] = save_camera(base, output, "released")
                action = grasp_aware_hold(sampler.robot, term, action, torch)
                result["settleCommand"] = {"source": "measured43joint-hold; zero nav; last-native height/RPY",
                                            "action": finite_list(action[0]), "fingerOpenCommandIssued": False}
                break
        if release_seen:
            for settle in range(1, args.settle_steps + 1):
                if time.monotonic() - started > args.max_wall_seconds:
                    raise TimeoutError("Bounded settling wall-time limit reached")
                sampler.before_step(result["nativeControlSteps"] + settle, "grasp-aware-hold-after-model-release")
                previous_physics_steps = sampler.physics_steps
                with torch.inference_mode():
                    observation, _, terminated, truncated, _ = env.step(action)
                if sampler.physics_steps - previous_physics_steps != cfg.decimation:
                    raise ValueError("Missing physical sample boundary within settling step")
                if bool(terminated.any()) or bool(truncated.any()):
                    result["initialResetOnly"] = False
                    raise ValueError("Unexpected reset during release settling")
                result["settleControlSteps"] = settle
                if sampler.witness.result()["ok"]:
                    break
        sampler.armed = False
        result.update({"witness": sampler.witness.result(), "finalCamera": save_camera(base, output, "final"),
                       "maxMeasuredNormalForcesN": sampler.max_forces, "physicsSamples": sampler.physics_steps + 1,
                       "modelRpc": {"attempted": 0 if policy is None else policy.recorder.remote_attempts,
                                    "completed": query_count()}, "modelReleasedObject": release_seen,
                       "lastPhysicalSample": asdict(sampler.latest), "wallSeconds": time.monotonic() - started,
                       "status": "contact-sensors-ready" if args.stand_only else "physical-witness-passed"
                                 if sampler.witness.result()["ok"] else "physical-witness-incomplete",
                       "physicalDemoAccepted": bool(not args.stand_only and sampler.witness.result()["ok"]),
                       "harnessAccepted": False})
        write_result(output, result)
        print(json.dumps({key: result[key] for key in ("status", "physicalDemoAccepted", "harnessAccepted",
                                                       "witness", "modelRpc")}), flush=True)
    except Exception as error:
        result.update({"status": "failed", "physicalDemoAccepted": False, "errorType": type(error).__name__,
                       "error": str(error)})
        if sampler is not None:
            result.update({"witness": sampler.witness.result(), "physicsSamples": sampler.physics_steps + 1,
                           "maxMeasuredNormalForcesN": sampler.max_forces,
                           "lastPhysicalSample": asdict(sampler.latest) if sampler.latest else None})
        if policy is not None:
            result["modelRpc"] = {"attempted": policy.recorder.remote_attempts, "completed": policy.recorder.remote_completed}
        write_result(output, result)
        raise
    finally:
        if sampler is not None:
            sampler.close()
        if policy is not None:
            policy.shutdown_remote(kill_server=False)
            result["cleanup"]["remoteClientClosed"] = True
            result["captureReport"] = policy.recorder.report
            write_result(output, result)
        if env is not None:
            result["cleanup"]["environmentCloseRequested"] = True
            write_result(output, result)
            env.close()
            result["cleanup"]["environmentClosed"] = True
            write_result(output, result)


def main():
    parser = baseline_parser()
    parser.description = __doc__
    parser.add_argument("--scene-readiness", required=True)
    parser.add_argument("--max-steps", type=int, default=2000)
    parser.add_argument("--settle-steps", type=int, default=100)
    parser.add_argument("--max-wall-seconds", type=float, default=1200)
    parser.add_argument("--stand-only", action="store_true")
    parser.add_argument("--disable-support-sleep", action="store_true",
                        help="Explicit NEW measurement condition: only box/bin sleep_threshold=0; never fill forces")
    args = parser.parse_args()
    if not Path("/.dockerenv").exists():
        raise RuntimeError("Run only inside the pinned Arena Docker image")
    if (args.device != "cpu" or not 1 <= args.max_steps <= 2000 or not 1 <= args.settle_steps <= 100
            or not 0 < args.max_wall_seconds <= 1800 or args.remote_host != "127.0.0.1"):
        raise ValueError("Require CPU physics, loopback native policy, bounded <=2000 native/100 settle steps")
    args.capture_max_samples = args.max_steps + 1
    output = Path(args.output_dir)
    if not output.is_absolute():
        raise ValueError("Use an explicit absolute output directory")
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError("Output directory must be new/empty")
    sys.stdout.reconfigure(line_buffering=True, write_through=True)
    result = {"schema": SCHEMA, "status": "starting", "episodeId": str(uuid4()), "initialResetOnly": True,
              "physicalDemoAccepted": False, "harnessAccepted": False, "standOnly": args.stand_only,
              "disableSupportSleepRequested": args.disable_support_sleep,
              "nativeControlSteps": 0, "settleControlSteps": 0, "scriptedGripperRelease": False,
              "modelActionMappingChanged": False, "controllerChanged": False,
              "scope": "Standalone physical evidence probe, not Mission/HR admission or Hardware safety acceptance",
              "cleanup": {"remoteClientClosed": False, "environmentCloseRequested": False,
                          "environmentClosed": False, "kitCloseRequested": False}}
    write_result(output, result)
    app = None
    try:
        from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
        from isaaclab_arena.utils.isaaclab_utils.simulation_app import get_app_launcher

        arena_args, _ = get_isaaclab_arena_cli_parser().parse_known_args(public_arguments(args))
        app = get_app_launcher(arena_args).app
        run(args, output, result)
    except Exception as error:
        result.update({"status": "failed", "physicalDemoAccepted": False,
                       "errorType": type(error).__name__, "error": str(error)})
        write_result(output, result)
        traceback.print_exc()
        raise
    finally:
        if app is not None:
            result["cleanup"]["kitCloseRequested"] = True
            write_result(output, result)
            app.close()


if __name__ == "__main__":
    main()
