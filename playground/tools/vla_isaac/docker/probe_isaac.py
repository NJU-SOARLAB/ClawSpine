"""Container-only Isaac physics + RTX camera probe, without robot actuation."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output-dir", required=True)
    args = parser.parse_args()
    if not Path("/.dockerenv").exists():
        raise RuntimeError("This probe must execute inside the Isaac Docker image")
    output = Path(args.output_dir)
    output.mkdir(parents=True, exist_ok=True)
    app = None
    try:
        from isaacsim import SimulationApp

        app = SimulationApp({"headless": True, "width": 320, "height": 240,
                             "renderer": "RayTracedLighting", "active_gpu": 0, "physics_gpu": 0})
        import numpy as np
        import torch
        from PIL import Image
        import omni.replicator.core as rep
        from isaacsim.core.api import World
        from isaacsim.core.api.objects import DynamicCuboid

        assert torch.cuda.is_available()
        value = torch.arange(256, device="cuda", dtype=torch.float32)
        assert float(value.sum().cpu()) == 32640.0
        world = World(physics_dt=1 / 120, rendering_dt=1 / 60, stage_units_in_meters=1.0,
                      backend="torch", device="cuda:0")
        world.get_physics_context().enable_gpu_dynamics(True)
        world.get_physics_context().set_broadphase_type("GPU")
        world.scene.add_default_ground_plane()
        cube = world.scene.add(DynamicCuboid(prim_path="/World/ProbeCube", name="probe_cube",
                                             position=np.array([0.0, 0.0, 1.0]), size=0.4,
                                             color=np.array([0.9, 0.2, 0.1]), mass=0.2))
        rep.create.light(light_type="Dome", intensity=1000)
        camera = rep.create.camera(position=(2.5, 2.5, 2.0), look_at=(0, 0, 0.25))
        product = rep.create.render_product(camera, (320, 240))
        rgb = rep.AnnotatorRegistry.get_annotator("rgb")
        rgb.attach([product])
        world.reset()
        initial, _ = cube.get_world_pose()
        initial = np.asarray(initial.cpu() if hasattr(initial, "cpu") else initial).tolist()
        for _ in range(180):
            world.step(render=True)
        rep.orchestrator.step(rt_subframes=4)
        pixels = np.asarray(rgb.get_data())
        final, _ = cube.get_world_pose()
        final = np.asarray(final.cpu() if hasattr(final, "cpu") else final).tolist()
        assert pixels.shape[:2] == (240, 320) and pixels.shape[2] in (3, 4), pixels.shape
        assert np.isfinite(pixels).all() and float(pixels[..., :3].std()) > 5
        assert initial[2] > 0.9 and 0.15 < final[2] < 0.3, (initial, final)
        Image.fromarray(pixels.astype(np.uint8)).save(output / "isaac-container-camera.png")
        result = {"schema": "clawspine.isaac-container-probe.v1", "status": "passed",
                  "physicalDemoAccepted": False, "gpu": torch.cuda.get_device_name(),
                  "torch": torch.__version__, "cuda": torch.version.cuda,
                  "requestedGpuDynamics": True, "cubeInitial": initial, "cubeFinal": final,
                  "cameraShape": list(pixels.shape), "cameraStd": float(pixels[..., :3].std())}
        rgb.detach([product.path])
        rep.orchestrator.stop()
        world.clear()
        # Kit may terminate the interpreter from app.close(); persist first.
        (output / "isaac-container-probe.json").write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps(result), flush=True)
    except Exception as error:
        result = {"schema": "clawspine.isaac-container-probe.v1", "status": "failed",
                  "physicalDemoAccepted": False, "errorType": type(error).__name__, "error": str(error)}
        (output / "isaac-container-probe.json").write_text(json.dumps(result, indent=2) + "\n")
        raise
    finally:
        if app is not None:
            app.close()


if __name__ == "__main__":
    main()
