"""Read-only Lightwheel asset inspection; not a robot controller or benchmark."""
import argparse
import hashlib
import json
import math
import os
from pathlib import Path
import traceback


def dump(path, value):
    with path.open("x") as stream:
        json.dump(value, stream, indent=2, allow_nan=False)
        stream.write("\n")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def safe_value(value):
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        return value if math.isfinite(value) else str(value)
    try:
        return [safe_value(item) for item in value]
    except TypeError:
        return str(value)


def inspect(stage):
    from pxr import Sdf, Usd, UsdGeom, UsdPhysics
    cache = UsdGeom.BBoxCache(Usd.TimeCode.Default(), ["default", "render", "proxy"])
    entries, assets = [], []
    for prim in Usd.PrimRange(stage.GetPseudoRoot(), Usd.TraverseInstanceProxies()):
        if len(entries) >= 100000:
            raise RuntimeError("Scene exceeds bounded 100000-prim inventory")
        rigid, joint = prim.HasAPI(UsdPhysics.RigidBodyAPI), prim.IsA(UsdPhysics.Joint)
        bound = cache.ComputeWorldBound(prim).ComputeAlignedRange() if prim.IsA(UsdGeom.Imageable) else None
        box = None if bound is None or bound.IsEmpty() else {"min": list(bound.GetMin()), "max": list(bound.GetMax())}
        physics = {attr.GetName(): safe_value(attr.Get()) for attr in prim.GetAttributes()
                   if attr.GetName().startswith(("physics:", "physx", "drive:"))}
        relations = {rel.GetName(): [str(path) for path in rel.GetTargets()] for rel in prim.GetRelationships()
                     if rel.GetName().startswith(("physics:", "physx"))}
        for attr in prim.GetAttributes():
            value = attr.Get()
            if isinstance(value, Sdf.AssetPath) and value.path:
                path = value.resolvedPath
                assets.append({"primPath": str(prim.GetPath()), "attribute": attr.GetName(),
                               "authoredPath": value.path, "resolvedPath": path,
                               "exists": bool(path and Path(path).is_file()),
                               "sha256": digest(Path(path)) if path and Path(path).is_file() else None})
        entries.append({"primPath": str(prim.GetPath()), "type": prim.GetTypeName(),
                        "name": prim.GetName(), "active": prim.IsActive(),
                        "instanceProxy": prim.IsInstanceProxy(), "appliedSchemas": list(prim.GetAppliedSchemas()),
                        "rigidBody": rigid, "joint": joint,
                        "collision": prim.HasAPI(UsdPhysics.CollisionAPI),
                        "articulation": prim.HasAPI(UsdPhysics.ArticulationRootAPI),
                        "physicsAttributes": physics, "physicsRelations": relations,
                        "worldBounds": box})
    layers = [{"identifier": layer.identifier, "realPath": layer.realPath,
               "sha256": digest(Path(layer.realPath)) if layer.realPath and Path(layer.realPath).is_file() else None}
              for layer in stage.GetUsedLayers()]
    return {"schema": "clawspine.kitchen-asset-inventory.v1", "entries": entries,
            "primCount": len(entries), "metersPerUnit": UsdGeom.GetStageMetersPerUnit(stage),
            "upAxis": UsdGeom.GetStageUpAxis(stage), "defaultPrim": str(stage.GetDefaultPrim().GetPath()),
            "summary": {name: sum(bool(row[name]) for row in entries)
                        for name in ("rigidBody", "joint", "collision", "articulation")},
            "assetAttributes": assets, "usedLayers": layers,
            "boundsAreTraversabilityProof": False, "manipulationOrG1SupportVerified": False}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--views", default=None)
    args = parser.parse_args()
    if not Path("/.dockerenv").exists() or os.environ.get("CLAWSPINE_SCENE_AUTHORING_ISOLATED") != "1":
        raise RuntimeError("Requires the isolated container authoring launcher")
    out = Path(args.output_dir)
    app = None
    result = {"schema": "clawspine.kitchen-asset-inspection.v1", "status": "running",
              "source": "/scene/scene.usd", "assetSha256": digest(Path("/scene/scene.usd")),
              "formalBenchmark": False, "robotSpawned": False, "policyCalled": False,
              "physicalTasksExecuted": 0, "physicsSteps": 0, "renderedViews": []}
    try:
        from isaacsim import SimulationApp
        app = SimulationApp({"headless": True, "width": 960, "height": 720,
                             "renderer": "RayTracedLighting", "active_gpu": 0,
                             "physics_gpu": 0, "multi_gpu": False})
        import omni.usd
        from pxr import UsdGeom, UsdLux
        context = omni.usd.get_context()
        if not context.open_stage("/scene/scene.usd"):
            raise RuntimeError("Could not open downloaded kitchen stage")
        for _ in range(20):
            app.update()
        stage = context.get_stage()
        inventory = inspect(stage)
        dump(out / "scene-inventory.json", inventory)
        package = [{"relativePath": str(path.relative_to("/scene")), "bytes": path.stat().st_size,
                    "sha256": digest(path)} for path in sorted(Path("/scene").rglob("*")) if path.is_file()]
        dump(out / "asset-package-manifest.json", package)
        result["inventory"] = {"file": "scene-inventory.json", "sha256": digest(out / "scene-inventory.json"),
                               "summary": inventory["summary"], "primCount": inventory["primCount"]}
        print(json.dumps({"inventoryReady": result["inventory"], "bounds": [row for row in inventory["entries"]
              if row["primPath"].count("/") <= 2]}), flush=True)
        if args.views:
            import numpy as np
            from PIL import Image
            import omni.replicator.core as rep
            views = json.loads(Path(args.views).read_text())
            # Authoring light/camera only: no source asset edits, physics or actor operations.
            stage.SetEditTarget(stage.GetSessionLayer())
            dome = UsdLux.DomeLight.Define(stage, "/ClawSpineInspectionLight")
            dome.CreateIntensityAttr(650)
            for view in views:
                camera = rep.create.camera(position=tuple(view["eye"]), look_at=tuple(view["target"]),
                                           clipping_range=(0.03, 100), focal_length=18)
                product = rep.create.render_product(camera, (960, 720))
                rgb = rep.AnnotatorRegistry.get_annotator("rgb")
                rgb.attach([product])
                for _ in range(4):
                    rep.orchestrator.step(rt_subframes=8, delta_time=0.0, pause_timeline=True)
                pixels = np.asarray(rgb.get_data())[..., :3]
                if pixels.shape != (720, 960, 3) or not np.isfinite(pixels).all():
                    raise RuntimeError(f"Invalid rendered view {view['id']}")
                file = view["id"] + ".png"
                Image.fromarray(pixels.astype(np.uint8)).save(out / file)
                result["renderedViews"].append({**view, "file": file, "sha256": digest(out / file),
                                                "shape": list(pixels.shape), "rgbStd": float(pixels.std()),
                                                "source": "actual-RTX-render-of-downloaded-USD"})
                rgb.detach([product.path])
                product.destroy()
                print(json.dumps({"viewSaved": file}), flush=True)
            rep.orchestrator.stop()
        result["status"] = "completed"
    except BaseException as error:
        result.update(status="failed", errorType=type(error).__name__, error=str(error), traceback=traceback.format_exc())
        raise
    finally:
        dump(out / "inspection-result.json", result)
        if app is not None:
            app.close()


if __name__ == "__main__":
    main()
