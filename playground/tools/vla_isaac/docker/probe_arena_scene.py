"""Container-only Arena scene readiness; bounded standing, never a VLA/grasp claim.

Run with the pinned Arena image's /isaac-sim/python.sh and mount only this
script read-only plus an output directory. Physics deliberately uses the CPU;
the actual robot head camera uses RTX/GPU rendering. This is not a GPU-PhysX or
mobile-manipulation acceptance test. A JSON artifact, not Kit's exit status, is
the authoritative outcome because app.close() can exit(0) after an exception.
"""

import argparse
import hashlib
import json
import math
import traceback
from pathlib import Path


ENVIRONMENT = "galileo_g1_locomanip_pick_and_place"
EMBODIMENT = "g1_wbc_joint"
SCHEMA = "clawspine.arena-scene-readiness.v1"


def finite_list(value):
    """Detach measured tensor values without retaining a simulation reference."""
    values = value.detach().cpu().tolist()

    def check(item):
        if isinstance(item, list):
            return all(check(child) for child in item)
        return math.isfinite(item)

    if not check(values):
        raise RuntimeError("Non-finite simulation measurement")
    return values


def write_result(output, result):
    # Replace only our own artifact; never leave a partly written passing JSON.
    temporary = output / "arena-scene-readiness.json.tmp"
    temporary.write_text(json.dumps(result, indent=2, allow_nan=False) + "\n")
    temporary.replace(output / "arena-scene-readiness.json")


def hold_action(robot, action_term, torch):
    """50D Arena action is 43 SIM-order joints + nav3 + height1 + torso3.

    The Arena term converts these simulation-order joints to its WBC YAML
    order itself. Neither a raw GR00T 35D vector nor a zero 50D vector is a
    valid stand command: the latter requests zero pelvis height.
    """
    names = list(robot.joint_names)
    mapping = action_term.wbc_g1_joints_order
    if len(names) != 43 or len(set(names)) != 43 or set(names) != set(mapping):
        raise RuntimeError("Actual articulation does not match the pinned 43-joint WBC mapping")
    if sorted(mapping.values()) != list(range(43)) or action_term.action_dim != 50:
        raise RuntimeError("Unexpected WBC action dimensions or mapping")
    joints = robot.data.joint_pos.clone()
    if tuple(joints.shape) != (1, 43) or not torch.isfinite(joints).all():
        raise RuntimeError("Expected one finite 43-joint measured reset state")
    tail = torch.tensor([[0.0, 0.0, 0.0, 0.75, 0.0, 0.0, 0.0]], device=joints.device)
    return torch.cat((joints, tail), dim=-1)


def concrete_path(path):
    return str(path).replace("{ENV_REGEX_NS}", "/World/envs/env_0").replace("env_.*", "env_0")


def asset_metadata(stage, path):
    """Inspect composed USD, including instance-proxy meshes and colliders."""
    from pxr import Usd, UsdGeom, UsdPhysics

    prim = stage.GetPrimAtPath(path)
    if not prim.IsValid():
        raise RuntimeError(f"Missing composed scene prim: {path}")
    meshes, geometries, colliders, rigid_bodies = [], [], [], []
    for child in Usd.PrimRange(prim, Usd.TraverseInstanceProxies()):
        child_path = str(child.GetPath())
        if child.IsA(UsdGeom.Mesh):
            meshes.append(child_path)
        # The official brown_box visual/collision shape is a real USD Cube,
        # not a tessellated Mesh. Both are renderer/PhysX geometry, unlike an
        # empty Xform placeholder. Keep the actual type in the evidence.
        if child.GetTypeName() in ("Mesh", "Cube", "Sphere", "Capsule", "Cylinder", "Cone", "Plane"):
            geometries.append({"path": child_path, "type": child.GetTypeName()})
        if child.HasAPI(UsdPhysics.CollisionAPI):
            collider = UsdPhysics.CollisionAPI(child)
            if collider.GetCollisionEnabledAttr().Get() is not False:
                colliders.append(child_path)
        if child.HasAPI(UsdPhysics.RigidBodyAPI):
            body = UsdPhysics.RigidBodyAPI(child)
            rigid_bodies.append({
                "path": child_path,
                "enabled": body.GetRigidBodyEnabledAttr().Get() is not False,
                "kinematic": body.GetKinematicEnabledAttr().Get() is True,
            })
    if not geometries or not colliders:
        raise RuntimeError(f"Scene asset has no composed physical geometry or enabled colliders: {path}")
    bounds = UsdGeom.BBoxCache(
        Usd.TimeCode.Default(), [UsdGeom.Tokens.default_, UsdGeom.Tokens.render, UsdGeom.Tokens.proxy]
    ).ComputeWorldBound(prim).ComputeAlignedRange()
    bbox = {"min": list(bounds.GetMin()), "max": list(bounds.GetMax())}
    if not all(math.isfinite(value) for values in bbox.values() for value in values):
        raise RuntimeError(f"Non-finite composed asset bounds: {path}")
    return {"primPath": path, "meshes": meshes, "geometries": geometries, "enabledColliders": colliders,
            "rigidBodies": rigid_bodies, "usdWorldBounds": bbox,
            "boundsNote": "Composed USD bounds; use live PhysX pose for moving-body measurements"}


def contact_recipe(builder, robot_metadata, object_metadata, destination_metadata):
    """Discover real filter paths; no invented contact readings or grasp proof."""
    robot_bodies = robot_metadata["rigidBodies"]
    hands = {}
    for side in ("left", "right"):
        candidates = [entry["path"] for entry in robot_bodies
                      if entry["enabled"] and entry["path"].rsplit("/", 1)[-1].startswith(f"{side}_hand_")]
        if not candidates:
            raise RuntimeError(f"No actual {side} hand rigid bodies found for future contact witness")
        hands[side] = sorted(candidates)
    destination_bodies = [entry["path"] for entry in destination_metadata["rigidBodies"] if entry["enabled"]]
    # A static destination can be filtered by its actual collider paths instead.
    destinations = destination_bodies or destination_metadata["enabledColliders"]
    filters = hands["left"] + hands["right"] + sorted(destinations)
    pick_up_object = builder.arena_env.task.pick_up_object
    sensor_cfg = pick_up_object.get_contact_sensor_cfg(contact_against_prim_paths=filters)
    sensor_path = concrete_path(sensor_cfg.prim_path)
    if sensor_path not in [entry["path"] for entry in object_metadata["rigidBodies"]]:
        raise RuntimeError("Arena contact helper did not resolve to the actual object rigid body")
    return {
        "status": "discovered-not-installed", "forcesMeasured": False,
        "objectSensorPrimPath": sensor_path, "leftHandRigidBodyPaths": hands["left"],
        "rightHandRigidBodyPaths": hands["right"], "destinationFilterPaths": sorted(destinations),
        "filterPrimPathsExpr": filters,
        "installation": "Before gym.make, assign cfg.scene.object_contact = "
                        "builder.arena_env.task.pick_up_object.get_contact_sensor_cfg(filters). "
                        "Set update_period=0.0 and history_length>=3; object spawn already activates contact reports.",
        "measurement": "Read scene['object_contact'].data.force_matrix_w with the documented "
                       "(env, sensed-body, filter, xyz) axes. Record resolved body/filter ordering, "
                       "per-physics-step values and physical dt. Never synthesize absent readings.",
        "acceptance": "A grasp witness additionally requires object lift, measured hand contact, "
                      "bounded relative motion, destination support, release and final settling. "
                      "Arena proximity-only task success is not sufficient.",
    }


def run_scene(output, steps, seed):
    import gymnasium as gym
    import numpy as np
    import torch
    from PIL import Image
    import omni.usd
    from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
    from isaaclab_arena_environments.cli import (
        get_arena_builder_from_cli, get_isaaclab_arena_environments_cli_parser,
    )

    parser = get_isaaclab_arena_environments_cli_parser(get_isaaclab_arena_cli_parser())
    args = parser.parse_args(public_arguments(seed))
    builder = get_arena_builder_from_cli(args)
    name, cfg = builder.build_registered()
    if cfg.sim.device != "cpu":
        raise RuntimeError("Scene readiness must use explicit CPU physics baseline")
    # Arena's parse_env_cfg forwards device/num_envs, not the CLI seed.
    cfg.seed = seed
    # Wait for real scene textures, not only a successfully created render product.
    cfg.wait_for_textures = True
    env = None
    result = {"schema": SCHEMA, "status": "running", "physicalDemoAccepted": False,
              "vlaPolicyCalled": False, "environment": ENVIRONMENT, "embodiment": EMBODIMENT,
              "physicsDevice": str(cfg.sim.device), "seed": seed, "stepsRequested": steps,
              "initialResetOnly": True}
    write_result(output, result)
    try:
        env = gym.make(name, cfg=cfg)
        base = env.unwrapped
        observation, _ = env.reset(seed=seed)
        robot = base.scene["robot"]
        box = base.scene["brown_box"]
        term = base.action_manager.get_term("g1_action")
        action = hold_action(robot, term, torch)
        if base.action_manager.total_action_dim != 50:
            raise RuntimeError("Unexpected additional action terms")
        initial_root = robot.data.root_pos_w[0].clone()
        initial_box = box.data.root_pos_w[0].clone()
        stage = omni.usd.get_context().get_stage()
        assets = {}
        for key in ("robot", "brown_box", "blue_sorting_bin", "galileo_locomanip"):
            asset_cfg = getattr(cfg.scene, key)
            assets[key] = asset_metadata(stage, concrete_path(asset_cfg.prim_path))
            assets[key]["sourceUsd"] = str(asset_cfg.spawn.usd_path)
        if not any(body["enabled"] and not body["kinematic"] for body in assets["brown_box"]["rigidBodies"]):
            raise RuntimeError("Brown box has no enabled dynamic rigid body")
        cameras = []
        for sensor_name, sensor in base.scene.sensors.items():
            if hasattr(sensor.cfg, "data_types") and "rgb" in sensor.cfg.data_types:
                cameras.append((sensor_name, sensor))
        if not any(name == "robot_head_cam" for name, _ in cameras):
            raise RuntimeError("Actual robot head camera is absent")
        result.update({
            "assets": assets, "jointNamesSimulationOrder": list(robot.joint_names),
            "bodyNames": list(robot.body_names), "wbcJointOrder": term.wbc_g1_joints_order,
            "initialJointPositions": finite_list(robot.data.joint_pos[0]),
            "defaultJointPositions": finite_list(robot.data.default_joint_pos[0]),
            "holdActionSimulationOrder": finite_list(action[0]),
            "initialRobotPositionWorld": finite_list(initial_root),
            "initialObjectPositionWorld": finite_list(initial_box),
            "physicsDt": float(cfg.sim.dt), "controlDt": float(base.step_dt),
            "contactWitnessPreparation": contact_recipe(builder, assets["robot"], assets["brown_box"],
                                                       assets["blue_sorting_bin"]),
            "usedUsdLayers": sorted(str(layer.identifier) for layer in stage.GetUsedLayers()),
            "standSamples": [],
        })
        write_result(output, result)
        for step in range(steps):
            with torch.inference_mode():
                observation, _, terminated, truncated, _ = env.step(action)
            if bool(terminated.any()) or bool(truncated.any()):
                result["initialResetOnly"] = False
                raise RuntimeError("Environment terminated/autoreset during standing probe")
            root = robot.data.root_pos_w[0]
            gravity = robot.data.projected_gravity_b[0]
            drift = float(torch.linalg.vector_norm(root[:2] - initial_root[:2]).cpu())
            drop = float((initial_root[2] - root[2]).cpu())
            tilt = math.acos(max(-1.0, min(1.0, -float(gravity[2].cpu()))))
            sample = {"step": step + 1, "robotPositionWorld": finite_list(root),
                      "robotQuaternionWxyz": finite_list(robot.data.root_quat_w[0]),
                      "objectPositionWorld": finite_list(box.data.root_pos_w[0]),
                      "horizontalDriftM": drift, "rootDropM": drop, "tiltRad": tilt}
            result["standSamples"].append(sample)
            if drift > 0.30 or drop > 0.20 or tilt > 0.60:
                raise RuntimeError(f"Bounded stand failed at step {step + 1}: {sample}")
        result["cameraFrames"] = []
        for sensor_name, sensor in cameras:
            pixels = sensor.data.output["rgb"][0].detach().cpu().numpy()
            if pixels.shape[:2] != (sensor.cfg.height, sensor.cfg.width) or pixels.shape[-1] not in (3, 4):
                raise RuntimeError(f"Malformed {sensor_name} RGB frame: {pixels.shape}")
            if not np.isfinite(pixels).all() or float(pixels[..., :3].std()) < 5:
                raise RuntimeError(f"Empty/unrendered {sensor_name} RGB frame")
            file_name = f"arena-{sensor_name}.png"
            Image.fromarray(pixels[..., :3].astype(np.uint8)).save(output / file_name)
            result["cameraFrames"].append({
                "sensor": sensor_name, "primPath": concrete_path(sensor.cfg.prim_path),
                "file": file_name, "shape": list(pixels.shape), "rgbStd": float(pixels[..., :3].std()),
                "sha256": hashlib.sha256((output / file_name).read_bytes()).hexdigest(),
                "positionWorld": finite_list(sensor.data.pos_w[0]),
                "quaternionWorldWxyz": finite_list(sensor.data.quat_w_world[0]),
            })
        result.update({"status": "passed", "stepsCompleted": steps, "gpu": torch.cuda.get_device_name(0),
                       "finalJointPositions": finite_list(robot.data.joint_pos[0]),
                       "finalJointVelocities": finite_list(robot.data.joint_vel[0]),
                       "finalObjectPositionWorld": finite_list(box.data.root_pos_w[0]),
                       "finalObjectQuaternionWxyz": finite_list(box.data.root_quat_w[0]),
                       "observationGroups": sorted(observation.keys())})
        write_result(output, result)
        print(json.dumps({"schema": SCHEMA, "status": "passed", "physicalDemoAccepted": False,
                          "stepsCompleted": steps, "cameraFrames": result["cameraFrames"]}), flush=True)
    except Exception as error:
        result.update({"status": "failed", "errorType": type(error).__name__, "error": str(error)})
        write_result(output, result)
        raise
    finally:
        if env is not None:
            env.close()


def public_arguments(seed):
    return ["--headless", "--enable_cameras", "--device", "cpu", "--num_envs", "1", "--seed", str(seed),
            ENVIRONMENT, "--object", "brown_box", "--embodiment", EMBODIMENT]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--steps", type=int, default=25)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    if not Path("/.dockerenv").exists():
        raise RuntimeError("This probe must execute inside the pinned Arena Docker image")
    if not 1 <= args.steps <= 100:
        raise ValueError("Standing probe is limited to 1..100 control steps")
    output = Path(args.output_dir)
    output.mkdir(parents=True, exist_ok=True)
    app = None
    try:
        from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
        from isaaclab_arena.utils.isaaclab_utils.simulation_app import get_app_launcher

        arena_args, _ = get_isaaclab_arena_cli_parser().parse_known_args(public_arguments(args.seed))
        app = get_app_launcher(arena_args).app
        run_scene(output, args.steps, args.seed)
    except Exception as error:
        artifact = output / "arena-scene-readiness.json"
        result = json.loads(artifact.read_text()) if artifact.exists() else {"schema": SCHEMA}
        result.update({"status": "failed", "physicalDemoAccepted": False, "vlaPolicyCalled": False,
                       "errorType": type(error).__name__, "error": str(error)})
        write_result(output, result)
        traceback.print_exc()
        raise
    finally:
        if app is not None:
            app.close()


if __name__ == "__main__":
    main()
