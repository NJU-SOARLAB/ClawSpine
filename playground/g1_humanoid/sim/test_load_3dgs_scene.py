#!/usr/bin/env python3
"""Tests for 3DGS + Mesh scene assembly (no IsaacSim / SimulationApp needed).

Run:
    cd ClawSpinePlayground/g1_humanoid
    python -m pytest sim/test_load_3dgs_scene.py -v

    # Or standalone:
    python sim/test_load_3dgs_scene.py
"""
from __future__ import annotations

import shutil
import tempfile
import zipfile
from pathlib import Path

import pytest

# --- pxr must be importable (conda env 'claw') ---
pxr = pytest.importorskip("pxr", reason="pxr (USD Python) required")

from pxr import Gf, Usd, UsdGeom, UsdPhysics  # noqa: E402

from sim.load_3dgs_scene import (  # noqa: E402
    _SCENE_SCALE,
    assemble_scene_usd,
    load_3dgs_scene,
    unpack_usdz,
)

# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------
_DATA_DIR = Path("/home/user/Downloads/3dgs_mesh")
_USDZ = _DATA_DIR / "point_cloud_yup.usdz"
_GLB = _DATA_DIR / "task_4386d47a7d534a87bdbb41a4fd4a41c4_output_glb_origin.glb"


@pytest.fixture
def tmp_output(tmp_path):
    """Provide a temporary output directory."""
    return tmp_path / "test_scene" / "assembled.usda"


@pytest.fixture
def extracted_usdz(tmp_path):
    """Unpack USDZ to a temp dir and return the path."""
    if not _USDZ.exists():
        pytest.skip("USDZ data file not found (run on data host)")
    dest = tmp_path / "nurec"
    unpack_usdz(_USDZ, dest)
    return dest


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------

class TestUnpackUsdz:
    def test_extracts_all_files(self, extracted_usdz):
        assert (extracted_usdz / "default.usda").exists()
        assert (extracted_usdz / "gauss.usda").exists()
        assert (extracted_usdz / "point_cloud_yup.nurec").exists()

    def test_default_usda_valid(self, extracted_usdz):
        stage = Usd.Stage.Open(str(extracted_usdz / "default.usda"))
        assert stage is not None
        assert UsdGeom.GetStageUpAxis(stage) == UsdGeom.Tokens.z
        # Check defaultPrim
        default_prim = stage.GetDefaultPrim()
        assert default_prim.IsValid()
        assert default_prim.GetName() == "World"


class TestAssembleScene:
    def test_scene_creates_valid_stage(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
        )
        assert Path(result).exists()
        stage = Usd.Stage.Open(result)
        assert stage is not None

    def test_stage_metadata(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        assert UsdGeom.GetStageUpAxis(stage) == UsdGeom.Tokens.z
        assert UsdGeom.GetStageMetersPerUnit(stage) == 1.0

    def test_physics_scene_exists(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        physics = stage.GetPrimAtPath("/World/PhysicsScene")
        assert physics.IsValid()
        schema = UsdPhysics.Scene(physics)
        assert schema.GetGravityMagnitudeAttr().Get() == pytest.approx(9.81)

    def test_gaussian_splat_layer_present(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        gs = stage.GetPrimAtPath("/World/GaussianSplat")
        assert gs.IsValid()

    def test_ground_plane_with_collision(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        mesh = stage.GetPrimAtPath("/World/GroundPlane/Mesh")
        assert mesh.IsValid()
        assert mesh.HasAPI(UsdPhysics.CollisionAPI)

    def test_lights_present(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        dome = stage.GetPrimAtPath("/World/Lights/DomeLight")
        sun = stage.GetPrimAtPath("/World/Lights/SunLight")
        assert dome.IsValid()
        assert sun.IsValid()

    def test_no_ground_plane_option(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=None,
            output_path=tmp_output,
            add_ground_plane=False,
        )
        stage = Usd.Stage.Open(result)
        gp = stage.GetPrimAtPath("/World/GroundPlane")
        assert not gp.IsValid()


class TestColliderMesh:
    @pytest.mark.skipif(not _GLB.exists(), reason="GLB file not available")
    def test_glb_collider_placeholder(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=_GLB,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        collider = stage.GetPrimAtPath("/World/ColliderMesh")
        assert collider.IsValid()
        assert collider.HasAPI(UsdPhysics.CollisionAPI)

        # GLB placeholder should have the source asset attribute
        mesh_prim = stage.GetPrimAtPath("/World/ColliderMesh/Mesh")
        assert mesh_prim.IsValid()
        attr = mesh_prim.GetAttribute("clawspine:sourceAsset")
        assert attr.IsValid()
        assert str(attr.Get().path).endswith(".glb")

    @pytest.mark.skipif(not _GLB.exists(), reason="GLB file not available")
    def test_collider_invisible_by_default(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=_GLB,
            output_path=tmp_output,
            collider_visible=False,
        )
        stage = Usd.Stage.Open(result)
        collider = stage.GetPrimAtPath("/World/ColliderMesh")
        imageable = UsdGeom.Imageable(collider)
        assert imageable.ComputeVisibility() == UsdGeom.Tokens.invisible

    @pytest.mark.skipif(not _GLB.exists(), reason="GLB file not available")
    def test_mesh_collision_api(self, extracted_usdz, tmp_output):
        result = assemble_scene_usd(
            usdz_extract_dir=extracted_usdz,
            collider_path=_GLB,
            output_path=tmp_output,
        )
        stage = Usd.Stage.Open(result)
        collider = stage.GetPrimAtPath("/World/ColliderMesh")
        assert collider.HasAPI(UsdPhysics.MeshCollisionAPI)
        mc = UsdPhysics.MeshCollisionAPI(collider)
        assert mc.GetApproximationAttr().Get() == "meshSimplification"


class TestLoadIntegration:
    """Integration test using load_3dgs_scene (the public API)."""

    @pytest.mark.skipif(not _USDZ.exists(), reason="Data files not available")
    def test_full_assembly(self, tmp_path):
        output = tmp_path / "scene" / "test.usda"
        result = load_3dgs_scene(
            data_dir=_DATA_DIR,
            output=output,
            run_isaacsim=False,
        )
        assert Path(result).exists()

        stage = Usd.Stage.Open(result)
        assert stage is not None

        # Verify all expected prims exist
        for path in [
            "/World",
            "/World/PhysicsScene",
            "/World/GaussianSplat",
            "/World/GroundPlane",
            "/World/Lights/DomeLight",
            "/World/Lights/SunLight",
        ]:
            prim = stage.GetPrimAtPath(path)
            assert prim.IsValid(), f"Missing prim: {path}"


# ---------------------------------------------------------------------------
# Standalone runner
# ---------------------------------------------------------------------------
if __name__ == "__main__":
    pytest.main([__file__, "-v"])
