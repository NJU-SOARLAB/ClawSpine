#!/usr/bin/env python3
"""Assemble a 3DGS + Mesh scene for IsaacSim.

Loads a NuRec Gaussian splat USDZ as the visual layer and a GLB/OBJ mesh
as the physics collider, then saves the combined scene as a USD stage.

Usage (standalone — requires conda env 'claw'):
    # GUI mode
    python load_3dgs_scene.py --data-dir /home/user/Downloads/3dgs_mesh

    # Headless mode
    python load_3dgs_scene.py --data-dir /home/user/Downloads/3dgs_mesh --headless

    # Custom output
    python load_3dgs_scene.py --data-dir /path/to/data --output /tmp/my_scene.usda

Reference:
    https://developer.nvidia.com/blog/simulate-robotic-environments-faster-
    with-nvidia-isaac-sim-and-world-labs-marble/
"""
from __future__ import annotations

import argparse
import logging
import os
import shutil
import sys
import tempfile
import zipfile
from pathlib import Path

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
_DEFAULT_DATA_DIR = Path("/home/user/Downloads/3dgs_mesh")
_USDZ_NAME = "point_cloud_yup.usdz"
_GLB_NAME = "task_4386d47a7d534a87bdbb41a4fd4a41c4_output_glb_origin.glb"
_OBJ_ZIP_NAME = "task_4386d47a7d534a87bdbb41a4fd4a41c4_output_mesh_model.zip"
_DEFAULT_OUTPUT = "/tmp/3dgs_scene/assembled_scene.usda"

# The USDZ extent is ±1000 with metersPerUnit=1.  The actual scene is ~2 m
# across, so the source data was captured in millimetres.
_SCENE_SCALE = 0.001

# NuRec USDZ already contains a Y-up → Z-up rotation matrix.  The collider
# mesh (GLB) is Y-up and needs an explicit axis swap on import.
_NUREC_XFORM = (
    (-1, 0, 0, 0),
    (0, 0, -1, 0),
    (0, -1, 0, 0),
    (0, 0, 0, 1),
)


# ---------------------------------------------------------------------------
# Helpers (pure USD / filesystem — no SimulationApp needed)
# ---------------------------------------------------------------------------

def unpack_usdz(usdz_path: Path, dest: Path) -> Path:
    """Extract a USDZ (zip) archive and return *dest*."""
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(usdz_path, "r") as zf:
        zf.extractall(dest)
    logger.info("Extracted USDZ to %s  (%s)", dest, [p.name for p in dest.iterdir()])
    return dest


def unpack_obj_zip(zip_path: Path, dest: Path) -> Path | None:
    """Extract the OBJ mesh zip and return path to the .obj file, or None."""
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path, "r") as zf:
        zf.extractall(dest)
    obj_files = list(dest.glob("*.obj"))
    if obj_files:
        logger.info("Extracted OBJ mesh: %s", obj_files[0])
        return obj_files[0]
    return None


# ---------------------------------------------------------------------------
# Scene assembly (requires pxr — works without SimulationApp)
# ---------------------------------------------------------------------------

def _check_nurec_available() -> bool:
    """Return True if the NuRec schema extension is loadable."""
    try:
        from pxr import Plug  # noqa: F401
        reg = Plug.Registry()
        plugin = reg.GetPluginWithName("omniNuRecTypes")
        if plugin:
            logger.info("NuRec plugin found: %s", plugin.path)
            return True
    except Exception:
        pass
    # Also check the common extension path
    nurec_ext = Path.home() / ".local/share/ov/data/exts/v2/index"
    if nurec_ext.exists():
        nurec_jsons = list(nurec_ext.rglob("*nurec*"))
        if nurec_jsons:
            logger.info("NuRec extension metadata found at: %s", nurec_jsons[0])
            return True
    logger.warning(
        "NuRec extension not detected offline.  "
        "The Gaussian splat layer will still be referenced but may only "
        "render inside IsaacSim / Omniverse with the NuRec extension enabled."
    )
    return False


def assemble_scene_usd(
    usdz_extract_dir: Path,
    collider_path: Path | None,
    output_path: Path,
    *,
    scene_scale: float = _SCENE_SCALE,
    add_ground_plane: bool = True,
    add_lights: bool = True,
    collider_visible: bool = False,
) -> str:
    """Build the assembled USD stage using raw pxr API.

    Returns the output file path as a string.
    """
    from pxr import Gf, Sdf, Usd, UsdGeom, UsdLux, UsdPhysics

    output_path = Path(output_path)
    output_path.parent.mkdir(parents=True, exist_ok=True)

    stage = Usd.Stage.CreateNew(str(output_path))
    UsdGeom.SetStageUpAxis(stage, UsdGeom.Tokens.z)
    UsdGeom.SetStageMetersPerUnit(stage, 1.0)

    root = UsdGeom.Xform.Define(stage, "/World")
    stage.SetDefaultPrim(root.GetPrim())

    # --- Physics scene ---
    physics_scene = UsdPhysics.Scene.Define(stage, "/World/PhysicsScene")
    physics_scene.CreateGravityDirectionAttr(Gf.Vec3f(0, 0, -1))
    physics_scene.CreateGravityMagnitudeAttr(9.81)

    # --- NuRec Gaussian Splat visual layer ---
    _add_nurec_layer(stage, usdz_extract_dir, scene_scale)

    # --- Collision mesh ---
    if collider_path and collider_path.exists():
        _add_collider_mesh(stage, collider_path, scene_scale, collider_visible)
    else:
        logger.warning("No collider mesh provided — physics collisions only via ground plane.")

    # --- Ground plane (safety net) ---
    if add_ground_plane:
        _add_ground_plane(stage)

    # --- Lighting ---
    if add_lights:
        _add_lights(stage)

    stage.GetRootLayer().Save()
    logger.info("Scene saved → %s", output_path)
    return str(output_path)


def _add_nurec_layer(stage, extract_dir: Path, scale: float):
    """Reference the extracted USDZ as a NuRec volume."""
    from pxr import Gf, Sdf, Usd, UsdGeom

    default_usda = extract_dir / "default.usda"
    if not default_usda.exists():
        logger.error("default.usda not found in %s — skipping NuRec layer", extract_dir)
        return

    xform = UsdGeom.Xform.Define(stage, "/World/GaussianSplat")
    # Scale mm → m
    xform.AddScaleOp().Set(Gf.Vec3f(scale, scale, scale))

    # Reference the extracted USDZ default.usda (which internally refs gauss.usda)
    ref = Sdf.Reference(str(default_usda))
    xform.GetPrim().GetReferences().AddReference(ref)

    logger.info("Added NuRec Gaussian Splat layer at /World/GaussianSplat (scale=%.4f)", scale)


def _add_collider_mesh(stage, mesh_path: Path, scale: float, visible: bool):
    """Add a mesh file as a physics collider.

    For GLB files we create a reference USD from the mesh.  The collider is
    made invisible by default (only used for physics).
    """
    from pxr import Gf, Sdf, Usd, UsdGeom, UsdPhysics

    xform = UsdGeom.Xform.Define(stage, "/World/ColliderMesh")

    # Scale mm → m  (same as the Gaussian splat)
    xform.AddScaleOp().Set(Gf.Vec3f(scale, scale, scale))

    suffix = mesh_path.suffix.lower()

    if suffix == ".glb" or suffix == ".gltf":
        # GLB/glTF: reference as-is — IsaacSim's asset importer handles GLB
        # at runtime.  For offline USD assembly we store the path and rely on
        # the IsaacSim converter extension (omni.kit.asset_converter).
        #
        # Strategy: create a placeholder Xform with a custom asset path attr
        # so the runtime loader script can convert it.
        placeholder = UsdGeom.Xform.Define(stage, "/World/ColliderMesh/Mesh")
        prim = placeholder.GetPrim()
        prim.CreateAttribute("clawspine:sourceAsset", Sdf.ValueTypeNames.Asset).Set(
            Sdf.AssetPath(str(mesh_path))
        )
        logger.info(
            "GLB collider referenced at /World/ColliderMesh/Mesh "
            "(will be converted at IsaacSim runtime via asset_converter)"
        )

    elif suffix == ".obj":
        # OBJ can be referenced directly by USD
        mesh_ref = Sdf.Reference(str(mesh_path))
        xform.GetPrim().GetReferences().AddReference(mesh_ref)
        logger.info("OBJ collider referenced at /World/ColliderMesh")

    elif suffix in (".usd", ".usda", ".usdc"):
        mesh_ref = Sdf.Reference(str(mesh_path))
        xform.GetPrim().GetReferences().AddReference(mesh_ref)
        logger.info("USD collider referenced at /World/ColliderMesh")

    # Apply collision API to the xform (propagates to children)
    UsdPhysics.CollisionAPI.Apply(xform.GetPrim())
    mesh_collision = UsdPhysics.MeshCollisionAPI.Apply(xform.GetPrim())
    mesh_collision.CreateApproximationAttr("meshSimplification")

    if not visible:
        UsdGeom.Imageable(xform.GetPrim()).MakeInvisible()
        logger.info("Collider mesh set to invisible (physics-only)")


def _add_ground_plane(stage):
    """Add an infinite ground plane at z=0 as a fallback collider."""
    from pxr import Gf, UsdGeom, UsdPhysics

    plane_path = "/World/GroundPlane"
    xform = UsdGeom.Xform.Define(stage, plane_path)

    # Visible mesh for the ground (10m × 10m quad)
    mesh = UsdGeom.Mesh.Define(stage, f"{plane_path}/Mesh")
    half = 5.0
    mesh.CreatePointsAttr([
        (-half, -half, 0), (half, -half, 0),
        (half, half, 0), (-half, half, 0),
    ])
    mesh.CreateFaceVertexCountsAttr([4])
    mesh.CreateFaceVertexIndicesAttr([0, 1, 2, 3])
    mesh.CreateNormalsAttr([(0, 0, 1)] * 4)

    # Physics collision on the plane
    UsdPhysics.CollisionAPI.Apply(mesh.GetPrim())

    logger.info("Added ground plane at z=0")


def _add_lights(stage):
    """Add basic scene lighting."""
    from pxr import Gf, UsdLux

    # Dome light for ambient
    dome = UsdLux.DomeLight.Define(stage, "/World/Lights/DomeLight")
    dome.CreateIntensityAttr(500)

    # Distant light (sun-like)
    distant = UsdLux.DistantLight.Define(stage, "/World/Lights/SunLight")
    distant.CreateIntensityAttr(3000)
    distant.CreateAngleAttr(0.53)  # sun angular diameter
    xform = distant.GetPrim()
    from pxr import UsdGeom
    UsdGeom.Xformable(xform).AddRotateXYZOp().Set((45, 30, 0))

    logger.info("Added dome + distant lights")


# ---------------------------------------------------------------------------
# IsaacSim runtime loader (requires SimulationApp)
# ---------------------------------------------------------------------------

def load_in_isaacsim(
    assembled_usd: str,
    *,
    headless: bool = True,
    convert_glb: bool = True,
) -> None:
    """Open the assembled scene in IsaacSim and optionally convert GLB.

    This function bootstraps SimulationApp, opens the stage, and if a GLB
    source asset placeholder exists, converts it in-place using the
    omni.kit.asset_converter extension.
    """
    from isaacsim import SimulationApp

    config = {"headless": headless, "width": 1280, "height": 720}
    sim_app = SimulationApp(config)

    import omni.usd
    from pxr import Sdf, Usd, UsdGeom, UsdPhysics

    # Open the pre-assembled stage
    omni.usd.get_context().open_stage(assembled_usd)
    stage = omni.usd.get_context().get_stage()

    if stage is None:
        logger.error("Failed to open stage: %s", assembled_usd)
        sim_app.close()
        return

    logger.info("Opened stage: %s", assembled_usd)

    # Convert GLB placeholder if present
    if convert_glb:
        _convert_glb_placeholder(stage)

    # Enable NuRec extension if available
    _enable_nurec_extension()

    if not headless:
        logger.info("Running in GUI mode — close the window to exit.")
        while sim_app.is_running():
            sim_app.update()
    else:
        # Run a few frames to validate
        for _ in range(10):
            sim_app.update()
        logger.info("Headless validation complete (10 frames).")

    stage.GetRootLayer().Save()
    sim_app.close()


def _convert_glb_placeholder(stage):
    """Find GLB placeholder prims and convert them using asset_converter."""
    from pxr import Sdf, Usd, UsdGeom, UsdPhysics

    try:
        import omni.kit.asset_converter as converter
    except ImportError:
        logger.warning(
            "omni.kit.asset_converter not available — "
            "GLB collider will not be converted.  Load the GLB manually."
        )
        return

    placeholder = stage.GetPrimAtPath("/World/ColliderMesh/Mesh")
    if not placeholder.IsValid():
        return

    attr = placeholder.GetAttribute("clawspine:sourceAsset")
    if not attr or not attr.Get():
        return

    source = str(attr.Get().resolvedPath or attr.Get().path)
    if not source or not Path(source).exists():
        logger.warning("GLB source not found: %s", source)
        return

    # Convert GLB → USD next to the assembled scene
    output_dir = Path(stage.GetRootLayer().realPath).parent
    usd_out = str(output_dir / "collider_mesh.usd")

    logger.info("Converting GLB → USD: %s → %s", source, usd_out)

    import asyncio

    async def _convert():
        task_manager = converter.get_instance()
        task = task_manager.create_converter_task(
            source, usd_out, progress_callback=None
        )
        success = await task.wait_until_finished()
        if not success:
            logger.error("GLB conversion failed: %s", task.get_status())
            return False
        return True

    loop = asyncio.get_event_loop()
    success = loop.run_until_complete(_convert())

    if success:
        # Replace placeholder with converted USD reference
        parent = stage.GetPrimAtPath("/World/ColliderMesh")
        stage.RemovePrim("/World/ColliderMesh/Mesh")
        ref = Sdf.Reference(usd_out)
        parent.GetReferences().AddReference(ref)

        # Re-apply collision API
        UsdPhysics.CollisionAPI.Apply(parent)
        mesh_col = UsdPhysics.MeshCollisionAPI.Apply(parent)
        mesh_col.CreateApproximationAttr("meshSimplification")

        logger.info("GLB converted and referenced as collider mesh.")


def _enable_nurec_extension():
    """Try to enable the NuRec rendering extension."""
    try:
        import omni.kit.app
        ext_manager = omni.kit.app.get_app().get_extension_manager()
        # Try common NuRec extension names
        for ext_name in [
            "omni.nurec",
            "omni.rtx.nurec",
            "omni.usd.schema.omni_nurec_types",
        ]:
            if ext_manager.set_extension_enabled_immediate(ext_name, True):
                logger.info("Enabled NuRec extension: %s", ext_name)
                return
        logger.warning("No NuRec extension could be enabled — Gaussian splats may not render.")
    except Exception as e:
        logger.warning("Could not enable NuRec extension: %s", e)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def load_3dgs_scene(
    data_dir: str | Path = _DEFAULT_DATA_DIR,
    output: str | Path = _DEFAULT_OUTPUT,
    *,
    headless: bool = True,
    run_isaacsim: bool = False,
    scene_scale: float = _SCENE_SCALE,
) -> str:
    """High-level entry point: unpack data, assemble USD, optionally launch IsaacSim.

    Args:
        data_dir: Directory containing point_cloud_yup.usdz and GLB/OBJ files.
        output: Path for the assembled .usda file.
        headless: If True, run IsaacSim in headless mode.
        run_isaacsim: If True, open the scene in IsaacSim after assembly.
        scene_scale: Scale factor (default 0.001 to convert mm→m).

    Returns:
        Path to the assembled scene file.
    """
    data_dir = Path(data_dir)
    output = Path(output)

    # 1. Unpack USDZ
    usdz_path = data_dir / _USDZ_NAME
    if not usdz_path.exists():
        raise FileNotFoundError(f"USDZ not found: {usdz_path}")

    extract_dir = output.parent / "nurec_extracted"
    unpack_usdz(usdz_path, extract_dir)

    # 2. Locate collider mesh (prefer GLB, fallback OBJ)
    collider_path = _find_collider(data_dir, output.parent)

    # 3. Check NuRec availability
    _check_nurec_available()

    # 4. Assemble scene
    result = assemble_scene_usd(
        usdz_extract_dir=extract_dir,
        collider_path=collider_path,
        output_path=output,
        scene_scale=scene_scale,
    )

    # 5. Optionally load in IsaacSim
    if run_isaacsim:
        load_in_isaacsim(result, headless=headless)

    return result


def _find_collider(data_dir: Path, output_parent: Path) -> Path | None:
    """Find the best available collider mesh file."""
    # Try GLB first
    glb_path = data_dir / _GLB_NAME
    if glb_path.exists():
        logger.info("Using GLB collider: %s", glb_path)
        return glb_path

    # Fallback: extract OBJ from zip
    obj_zip = data_dir / _OBJ_ZIP_NAME
    if obj_zip.exists():
        logger.info("GLB not found, extracting OBJ from zip...")
        obj_extract = output_parent / "obj_extracted"
        obj_path = unpack_obj_zip(obj_zip, obj_extract)
        if obj_path:
            return obj_path

    logger.warning("No collider mesh found in %s", data_dir)
    return None


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    parser = argparse.ArgumentParser(
        description="Assemble 3DGS + Mesh scene for IsaacSim",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    parser.add_argument(
        "--data-dir", type=Path, default=_DEFAULT_DATA_DIR,
        help="Directory with point_cloud_yup.usdz and collider mesh files",
    )
    parser.add_argument(
        "--output", type=Path, default=_DEFAULT_OUTPUT,
        help="Output path for the assembled .usda scene",
    )
    parser.add_argument(
        "--headless", action="store_true",
        help="Run IsaacSim in headless mode (no GUI window)",
    )
    parser.add_argument(
        "--no-isaacsim", action="store_true",
        help="Only assemble the USD stage; do not launch IsaacSim",
    )
    parser.add_argument(
        "--scale", type=float, default=_SCENE_SCALE,
        help=f"Scene scale factor (default: {_SCENE_SCALE})",
    )
    parser.add_argument(
        "--collider-visible", action="store_true",
        help="Make the collider mesh visible (for debugging alignment)",
    )
    args = parser.parse_args()

    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    )

    result = load_3dgs_scene(
        data_dir=args.data_dir,
        output=args.output,
        headless=args.headless,
        run_isaacsim=not args.no_isaacsim,
        scene_scale=args.scale,
    )
    print(f"\nAssembled scene: {result}")


if __name__ == "__main__":
    main()
