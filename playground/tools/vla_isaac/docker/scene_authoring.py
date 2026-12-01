"""Isolated, container-only Galileo inspection/fixture authoring for GPT/Codex.

No policy client, DSH session, admitted episode or formal scorer is available.
The immutable output is developmental evidence, not benchmark acceptance.
"""

import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import traceback

from scene_authoring_contract import (REGISTRY_OBJECTS, RESULT_SCHEMA, SCENE, aabb_overlap,
                                     quaternion_with_absolute_yaw, validate_request)
from probe_arena_scene import concrete_path, finite_list, hold_action, public_arguments


def save_json(path, value):
    with path.open("x") as stream:
        json.dump(value, stream, indent=2, allow_nan=False)
        stream.write("\n")


def measured_pose(asset):
    return {"positionWorld": finite_list(asset.data.root_pos_w[0]),
            "quaternionWxyz": finite_list(asset.data.root_quat_w[0]),
            "linearVelocityWorld": finite_list(asset.data.root_lin_vel_w[0]),
            "angularVelocityWorld": finite_list(asset.data.root_ang_vel_w[0]),
            "source": "live-physx-root-state"}


def bbox(cache, prim):
    bounds = cache.ComputeWorldBound(prim).ComputeAlignedRange()
    if bounds.IsEmpty():
        return None
    result = {"min": list(bounds.GetMin()), "max": list(bounds.GetMax())}
    return result if all(math.isfinite(x) for side in result.values() for x in side) else None


def scene_inventory(stage, registered):
    """Keep exact hierarchy/types/semantics; names alone never imply affordance."""
    from pxr import Usd, UsdGeom, UsdPhysics

    cache = UsdGeom.BBoxCache(Usd.TimeCode.Default(),
                             [UsdGeom.Tokens.default_, UsdGeom.Tokens.render, UsdGeom.Tokens.proxy])
    entries = []
    geometry_types = {"Mesh", "Cube", "Sphere", "Capsule", "Cylinder", "Cone", "Plane"}
    count = 0
    for prim in Usd.PrimRange(stage.GetPseudoRoot(), Usd.TraverseInstanceProxies()):
        count += 1
        if count > 50000:
            raise RuntimeError("Scene exceeds bounded 50,000 prim inventory; no silent truncation")
        path = str(prim.GetPath())
        rigid = prim.HasAPI(UsdPhysics.RigidBodyAPI)
        collision = prim.HasAPI(UsdPhysics.CollisionAPI)
        articulation = prim.HasAPI(UsdPhysics.ArticulationRootAPI)
        joint = prim.IsA(UsdPhysics.Joint)
        semantic = {str(attr.GetName()): str(attr.Get()) for attr in prim.GetAttributes()
                    if any(word in str(attr.GetName()).lower() for word in ("semantic", "label"))}
        world_position = None
        if prim.IsA(UsdGeom.Xformable):
            world_position = list(UsdGeom.Xformable(prim).ComputeLocalToWorldTransform(
                Usd.TimeCode.Default()).ExtractTranslation())
        entries.append({"primPath": path, "parentPath": str(prim.GetParent().GetPath()),
                        "type": str(prim.GetTypeName()), "instanceProxy": prim.IsInstanceProxy(),
                        "rigidBody": {"enabled": UsdPhysics.RigidBodyAPI(prim).GetRigidBodyEnabledAttr().Get() is not False,
                                      "kinematic": UsdPhysics.RigidBodyAPI(prim).GetKinematicEnabledAttr().Get() is True}
                                     if rigid else None,
                        "collisionEnabled": UsdPhysics.CollisionAPI(prim).GetCollisionEnabledAttr().Get() is not False
                                            if collision else False,
                        "articulationRoot": articulation, "physicsJoint": joint,
                        "semanticAttributes": semantic,
                        "composedWorldPosition": world_position,
                        "usdWorldBounds": bbox(cache, prim) if collision or rigid or articulation
                                          or path in registered or prim.GetTypeName() in geometry_types else None})
    return {"schema": "clawspine.scene-inventory.v1", "entries": entries, "primCount": count,
            "boundsSource": "composed-USD-world-bounds-after-render; moving poses also recorded from PhysX",
            "boundsAreNavigableArea": False,
            "semanticsNote": "Authored semantic attributes only. Prim names are search hints, not verified meanings.",
            "allAffordancesUnverified": True}


def support_surfaces(stage, inventory):
    """Actual upward mesh polygons, not a guessed top of an aggregate AABB.

    Faces remain separate: a group AABB can include holes and disjoint surfaces.
    These are geometric support candidates, not contact/reachability proofs.
    """
    from pxr import Gf, Usd, UsdGeom

    surfaces, skipped = [], []
    for entry in inventory["entries"]:
        path = entry["primPath"]
        if not entry["collisionEnabled"] or not any(part in path for part in ("/TaskAssets/shelf/", "/TaskAssets/table/")):
            continue
        prim = stage.GetPrimAtPath(path)
        if not prim.IsA(UsdGeom.Mesh):
            continue
        mesh = UsdGeom.Mesh(prim)
        counts, indices = mesh.GetFaceVertexCountsAttr().Get(), mesh.GetFaceVertexIndicesAttr().Get()
        if len(counts) > 200000:
            skipped.append({"colliderPath": path, "faceCount": len(counts),
                            "reason": "exceeds bounded 200,000 face inspection; affordance unknown"})
            continue
        transform = UsdGeom.Xformable(prim).ComputeLocalToWorldTransform(Usd.TimeCode.Default())
        points = [transform.Transform(Gf.Vec3d(*point)) for point in mesh.GetPointsAttr().Get()]
        start = 0
        for face, count in enumerate(counts):
            polygon = [points[index] for index in indices[start:start + count]]
            start += count
            if count < 3:
                continue
            normal = Gf.Cross(polygon[1] - polygon[0], polygon[2] - polygon[0])
            length = normal.GetLength()
            if length < 1e-9 or normal[2] / length < .98:
                continue
            if max(point[2] for point in polygon) - min(point[2] for point in polygon) > .005:
                continue
            area = abs(sum(polygon[i][0] * polygon[(i + 1) % count][1]
                           - polygon[(i + 1) % count][0] * polygon[i][1] for i in range(count))) / 2
            if area < .005:
                continue
            identity = hashlib.sha256(f"{path}:{face}".encode()).hexdigest()[:12]
            surfaces.append({"id": f"support-{identity}", "colliderPath": path, "meshFaceIndex": face,
                             "polygonWorld": [list(point) for point in polygon], "xyAreaM2": area,
                             "meanHeightM": sum(point[2] for point in polygon) / count,
                             "worldBounds": {"min": [min(point[i] for point in polygon) for i in range(3)],
                                             "max": [max(point[i] for point in polygon) for i in range(3)]},
                             "source": "actual-composed-upward-collision-mesh-face",
                             "supportContactVerified": False, "reachableByRobotVerified": False})
    return {"schema": "clawspine.scene-support-candidates.v1", "surfaces": surfaces, "skippedMeshes": skipped,
            "limits": ["Upward polygons alone do not prove free placement volume or robot reachability.",
                       "Use actual scene queries and settled object observations to validate a placement.",
                       "Different triangle faces of one tabletop are not distinct task destinations by themselves."]}


def capture(base, output, views, phase, torch):
    import numpy as np
    from PIL import Image

    frames = []
    observer = base.scene["authoring_camera"]
    for view in views:
        observer.set_world_poses_from_view(torch.tensor([view["eye"]], device=base.device),
                                          torch.tensor([view["target"]], device=base.device))
        for attempt in range(1, 17):
            base.sim.render()
            observer.update(0.0, force_recompute=True)
            pixels = observer.data.output["rgb"][0].detach().cpu().numpy()[..., :3]
            if attempt >= 4 and np.isfinite(pixels).all() and pixels.std() >= 5:
                break
        valid = bool(np.isfinite(pixels).all() and pixels.std() >= 5)
        if not np.isfinite(pixels).all():
            raise RuntimeError(f"Non-finite rendered pixels: {view['id']}")
        name = f"{phase}-{view['id']}.png"
        Image.fromarray(pixels.astype(np.uint8)).save(output / name)
        frames.append({"id": view["id"], "phase": phase, "file": name, "source": "actual-RTX-camera",
                       "sha256": hashlib.sha256((output / name).read_bytes()).hexdigest(),
                       "shape": list(pixels.shape), "rgbStd": float(pixels.std()), "view": view,
                       "pose": {"positionWorld": finite_list(observer.data.pos_w[0]),
                                "quaternionWorldWxyz": finite_list(observer.data.quat_w_world[0])},
                       "renderWarmupAttempts": attempt, "validForVisualReview": valid,
                       "viewWarning": None if valid else "Low-contrast/occluded/empty view: inspect saved diagnostic, do not ground a task from this view."})
    camera = base.scene["robot_head_cam"]
    for _ in range(4):
        base.sim.render()
        camera.update(0.0, force_recompute=True)
    pixels = camera.data.output["rgb"][0].detach().cpu().numpy()[..., :3]
    if not np.isfinite(pixels).all():
        raise RuntimeError("Non-finite actual robot head camera")
    head_valid = bool(pixels.std() >= 5)
    name = f"{phase}-robot-head.png"
    Image.fromarray(pixels.astype(np.uint8)).save(output / name)
    frames.append({"id": "robot-head", "phase": phase, "file": name, "source": "actual-RTX-robot-head-camera",
                   "validForVisualReview": head_valid,
                   "viewWarning": None if head_valid else "Low-contrast/occluded initial head view; do not infer scene visibility.",
                   "sha256": hashlib.sha256((output / name).read_bytes()).hexdigest(),
                   "shape": list(pixels.shape), "rgbStd": float(pixels.std()),
                   "pose": {"positionWorld": finite_list(camera.data.pos_w[0]),
                            "quaternionWorldWxyz": finite_list(camera.data.quat_w_world[0])}})
    if not any(frame["validForVisualReview"] for frame in frames if frame["id"] != "robot-head"):
        raise RuntimeError("No valid observer view; diagnostics saved but authoring incomplete")
    return frames


def spatial_evidence(base, request):
    """Actual PhysX queries, explicitly bounded and weaker than navigation/IK."""
    import omni.physx

    interface = omni.physx.get_physx_scene_query_interface()
    robot_path = concrete_path(base.scene["robot"].cfg.prim_path)

    def hits_for_ray(origin, target):
        length = math.dist(origin, target)
        direction = [(target[i] - origin[i]) / length for i in range(3)]
        hits = []

        def report(hit):
            body, collider = str(hit.rigid_body), str(hit.collision)
            if not body.startswith(robot_path + "/") and not collider.startswith(robot_path + "/"):
                hits.append({"bodyPath": body, "colliderPath": collider, "distanceM": float(hit.distance),
                             "positionWorld": list(hit.position), "normalWorld": list(hit.normal)})
            return True

        interface.raycast_all(tuple(origin), tuple(direction), length, report)
        return sorted(hits, key=lambda hit: hit["distanceM"])

    queries = []
    for query in request.get("spatialQueries", []):
        hits = hits_for_ray(query["from"], query["to"])
        queries.append({**query, "straightLineDistanceM": math.dist(query["from"], query["to"]),
                        "rayHits": hits, "centerlineClear": not hits,
                        "robotBodySweptVolumeTested": False, "navigationExecutable": None,
                        "note": "A ray has zero width; clear does not certify a robot path or arm reachability."})
    # Explicit local sampling region, never inferred from giant scene/world bounds.
    # A cylinder-like body proxy is conservatively overapproximated by a box.
    grid = []
    for row in range(9):
        for column in range(9):
            x, y = -2 + column * .5, -3 + row * .5
            hits = hits_for_ray([x, y, 1], [x, y, -2])
            floors = [hit for hit in hits if hit["normalWorld"][2] >= .9
                      and any(word in hit["colliderPath"].lower() for word in ("floor", "groundplane"))]
            floor = floors[0] if floors else None
            blockers = []
            if floor:
                def report_overlap(hit):
                    body, collider = str(hit.rigid_body), str(hit.collision)
                    if (not body.startswith(robot_path + "/") and not collider.startswith(robot_path + "/")
                            and collider != floor["colliderPath"]):
                        blockers.append({"bodyPath": body, "colliderPath": collider})
                    return True

                interface.overlap_box((.30, .30, .65), (x, y, floor["positionWorld"][2] + .76),
                                      (0.0, 0.0, 0.0, 1.0), report_overlap)
            grid.append({"id": f"grid-r{row:02d}-c{column:02d}", "xy": [x, y],
                         "groundRayHits": hits, "floorCandidate": floor,
                         "bodyBoxBlockers": blockers, "candidateClear": floor is not None and not blockers,
                         "navigationExecutable": None})
    return {"schema": "clawspine.scene-spatial-proxies.v1", "status": "measured",
            "queries": queries, "grid": grid,
            "gridDefinition": {"xRangeM": [-2, 2], "yRangeM": [-3, 1], "spacingM": .5,
                               "bodyProxyHalfExtentsM": [.30, .30, .65],
                               "bodyProxyCenterHeightAboveFloorM": .76,
                               "floorPredicate": "actual hit, upward normal>=0.9, collider name contains Floor/GroundPlane"},
            "limits": ["Floor-name semantic is a candidate, not a traversability label.",
                       "GroundPlane may extend beyond the room; inspect actual views and boundaries.",
                       "Body AABB is only a broad standing-space proxy, not an articulated swept collision test.",
                       "No connected-path planner, shortest-path proof, contact grasp, IK or policy feasibility was run."],
            "walkableMapVerified": False, "policyFeasibility": "unverified"}


def run(request, output, result):
    import gymnasium as gym
    import torch
    import omni.usd
    from isaaclab.sensors import CameraCfg
    from isaaclab.sim import PinholeCameraCfg
    from isaaclab_arena.assets.asset_registry import AssetRegistry
    from isaaclab_arena.assets.object_base import ObjectType
    from isaaclab_arena.utils.pose import Pose
    from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
    from isaaclab_arena_environments.cli import get_arena_builder_from_cli, get_isaaclab_arena_environments_cli_parser

    parser = get_isaaclab_arena_environments_cli_parser(get_isaaclab_arena_cli_parser())
    args = parser.parse_args(public_arguments(request["seed"]))
    builder = get_arena_builder_from_cli(args)
    additions = []
    for entry in request.get("addObjects", []):
        half = math.radians(entry["yawDegrees"]) / 2
        asset = AssetRegistry().get_asset_by_name(entry["registryName"])(
            instance_name=entry["assetId"], initial_pose=Pose(position_xyz=tuple(entry["position"]),
                rotation_wxyz=(math.cos(half), 0., 0., math.sin(half))))
        if asset.object_type != ObjectType.RIGID:
            raise ValueError("Authoring allowlist object did not resolve to a dynamic rigid object")
        if asset.name in builder.arena_env.scene.assets:
            raise ValueError("Registry addition would replace an existing fixture")
        builder.arena_env.scene.add_asset(asset)
        additions.append({**entry, "sourceUsd": asset.usd_path, "objectType": asset.object_type.value,
                          "physicsPropertiesChanged": False})
    name, cfg = builder.build_registered()
    cfg.seed = request["seed"]
    cfg.wait_for_textures = True
    cfg.sim.enable_scene_query_support = True
    if cfg.sim.device != "cpu":
        raise RuntimeError("Authoring requires the pinned CPU PhysX baseline")
    first = request["views"][0]
    cfg.scene.authoring_camera = CameraCfg(prim_path="{ENV_REGEX_NS}/AuthoringCamera", update_period=0.0,
        height=540, width=960, data_types=["rgb"],
        spawn=PinholeCameraCfg(focal_length=20., horizontal_aperture=24., clipping_range=(.05, 100.)),
        offset=CameraCfg.OffsetCfg(pos=tuple(first["eye"]), rot=(1., 0., 0., 0.), convention="world"))
    env = None
    try:
        with torch.inference_mode():
            env = gym.make(name, cfg=cfg)
            base = env.unwrapped
            env.reset(seed=request["seed"])
            stage = omni.usd.get_context().get_stage()
            asset_names = ["robot", "brown_box", "blue_sorting_bin"] + [item["assetId"] for item in additions]
            result["registeredAssets"] = [{"id": key, "primPath": concrete_path(base.scene[key].cfg.prim_path),
                                           "mutableInIsolatedFixture": True} for key in asset_names]
            result["registryAdditions"] = additions
            result["officialResetPoses"] = {key: measured_pose(base.scene[key]) for key in asset_names}
            result["cameraFrames"] = capture(base, output, request["views"], "before", torch)
            changes = []
            requested = list(request.get("placements", []))
            if "robotStart" in request:
                requested.insert(0, {"assetId": "robot", "xy": request["robotStart"]["xy"],
                                     "yawDegrees": request["robotStart"]["yawDegrees"]})
            for entry in requested:
                asset = base.scene[entry["assetId"]]
                pose = asset.data.root_state_w[:, :7].clone()
                if "xy" in entry:
                    pose[0, :2] = torch.tensor(entry["xy"], dtype=pose.dtype, device=pose.device)
                else:
                    pose[0, :3] = torch.tensor(entry["position"], dtype=pose.dtype, device=pose.device)
                pose[0, 3:7] = torch.tensor(quaternion_with_absolute_yaw(finite_list(pose[0, 3:7]),
                    entry["yawDegrees"]), dtype=pose.dtype, device=pose.device)
                asset.write_root_pose_to_sim(pose)
                asset.write_root_velocity_to_sim(torch.zeros_like(asset.data.root_state_w[:, 7:13]))
                changes.append({"request": entry, "actualAppliedPose": measured_pose(asset)})
            result["fixturePoseChanges"] = changes
            result["preparedPoses"] = {key: measured_pose(base.scene[key]) for key in asset_names}
            robot = base.scene["robot"]
            initial = robot.data.root_pos_w[0].clone()
            action = hold_action(robot, base.action_manager.get_term("g1_action"), torch)
            samples, failure = [], None
            for step in range(request["probeSteps"]):
                _, _, terminated, truncated, _ = env.step(action)
                root = robot.data.root_pos_w[0]
                drift = float(torch.linalg.vector_norm(root[:2] - initial[:2]).cpu())
                drop = float((initial[2] - root[2]).cpu())
                tilt = math.acos(max(-1., min(1., -float(robot.data.projected_gravity_b[0, 2].cpu()))))
                sample = {"step": step + 1, "simTimeS": (step + 1) * base.step_dt,
                          "robot": measured_pose(robot), "horizontalDriftM": drift,
                          "rootDropM": drop, "tiltRad": tilt}
                samples.append(sample)
                if bool(terminated.any()) or bool(truncated.any()):
                    failure = "upstream-termination-or-reset-during-standing"
                    break
                if drift > .30 or drop > .20 or tilt > .60:
                    failure = "bounded-standing-proxy-failed"
                    break
            result["standingProbe"] = {"status": "failed" if failure else "passed", "failure": failure,
                                       "samples": samples, "controlAction": "measured-joints-native-WBC-standing-only",
                                       "physicsDtS": float(cfg.sim.dt), "controlDtS": float(base.step_dt),
                                       "limits": {"horizontalDriftM": .30, "rootDropM": .20, "tiltRad": .60},
                                       "navigationOrManipulationVerified": False}
            result["finalPoses"] = {key: measured_pose(base.scene[key]) for key in asset_names}
            result["cameraFrames"] += capture(base, output, request["views"], "after", torch)
            inventory = scene_inventory(stage, {item["primPath"] for item in result["registeredAssets"]})
            save_json(output / "scene-inventory.json", inventory)
            result["inventory"] = {"file": "scene-inventory.json", "primCount": inventory["primCount"],
                                   "sha256": hashlib.sha256((output / "scene-inventory.json").read_bytes()).hexdigest()}
            supports = support_surfaces(stage, inventory)
            save_json(output / "support-candidates.json", supports)
            result["supportCandidates"] = {"file": "support-candidates.json", "count": len(supports["surfaces"]),
                                           "sha256": hashlib.sha256((output / "support-candidates.json").read_bytes()).hexdigest()}
            bounds = {entry["primPath"]: entry["usdWorldBounds"] for entry in inventory["entries"]
                      if entry["usdWorldBounds"] is not None}
            pairs = []
            for i, left in enumerate(result["registeredAssets"]):
                for right in result["registeredAssets"][i + 1:]:
                    if left["primPath"] in bounds and right["primPath"] in bounds:
                        pairs.append({"leftId": left["id"], "rightId": right["id"],
                                      **aabb_overlap(bounds[left["primPath"]], bounds[right["primPath"]])})
            result["registeredAssetAabbPairs"] = pairs
            spatial = spatial_evidence(base, request)
            save_json(output / "spatial-proxies.json", spatial)
            result["spatialProxies"] = {"file": "spatial-proxies.json", "gridSamples": len(spatial["grid"]),
                                        "candidateClearSamples": sum(item["candidateClear"] for item in spatial["grid"]),
                                        "sha256": hashlib.sha256((output / "spatial-proxies.json").read_bytes()).hexdigest(),
                                        "walkableMapVerified": False}
            result["sourceUsdLayers"] = sorted(str(layer.identifier) for layer in stage.GetUsedLayers())
            result["gpu"] = torch.cuda.get_device_name(0)
            result["status"] = "completed"
            result["feasibility"] = {"sceneComposed": True, "fixtureStanding": failure is None,
                                     "taskExecutable": None, "policyExecutable": None,
                                     "reason": "Only scene composition, rendered observations and bounded geometric/standing proxies were tested."}
    finally:
        if env is not None:
            env.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--request", required=True)
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    if not Path("/.dockerenv").exists() or os.environ.get("CLAWSPINE_SCENE_AUTHORING_ISOLATED") != "1":
        raise RuntimeError("Use the isolated author_scene.mjs launcher; host/live runtime invocation is forbidden")
    output = Path(args.output_dir)
    if not output.is_dir() or any(output.iterdir()):
        raise ValueError("Authoring output must be an empty isolated directory")
    raw = Path(args.request).read_bytes()
    request = validate_request(json.loads(raw))
    save_json(output / "request.json", request)
    result = {"schema": RESULT_SCHEMA, "status": "running", "scene": SCENE,
              "requestSha256": hashlib.sha256(raw).hexdigest(), "seed": request["seed"],
              "scope": "isolated-development-fixture-not-evaluated-harness",
              "designerRole": "external-GPT-Codex", "vlaPolicyCalled": False,
              "llmCalled": False, "harnessAccepted": False, "physicsDevice": "cpu",
              "modelOrActiveRuntimeMounted": False, "resetCount": 1,
              "poseWritesOnlyBeforeProbe": True,
              "eligibleRegistryObjects": list(REGISTRY_OBJECTS)}
    app = None
    try:
        from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
        from isaaclab_arena.utils.isaaclab_utils.simulation_app import get_app_launcher
        arena_args, _ = get_isaaclab_arena_cli_parser().parse_known_args(public_arguments(request["seed"]))
        app = get_app_launcher(arena_args).app
        run(request, output, result)
    except Exception as error:
        result.update({"status": "failed", "errorType": type(error).__name__, "error": str(error)})
        traceback.print_exc()
    finally:
        save_json(output / "scene-authoring-result.json", result)
        print(json.dumps({"status": result["status"], "harnessAccepted": False,
                          "result": "scene-authoring-result.json"}), flush=True)
        if app is not None:
            app.close()
    if result["status"] != "completed":
        raise SystemExit(1)


if __name__ == "__main__":
    main()
