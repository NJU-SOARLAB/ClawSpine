"""Native Evidence Atlas memory sidecar; JSONL over private subprocess stdio."""
from __future__ import annotations

import argparse
import contextlib
import io
import json
import os
from pathlib import Path
import shutil
import sys
import time

import jsonschema
import numpy as np
from PIL import Image

HERE = Path(__file__).resolve().parent
SEED = HERE / "vendor/evidence_atlas_r54"
sys.path[:0] = [str(SEED), str(SEED / "query_layer/tools")]
# The upstream package can be installed normally or supplied as a pinned checkout.
# Do not depend on the historical run directory layout.
if os.environ.get("SPATIAL_MEMORY_SOURCE"):
    sys.path.insert(0, str(Path(os.environ["SPATIAL_MEMORY_SOURCE"]).resolve()))
from providers import CloudBindings, EMBED_MODEL, bind


def evidence_image_delivery(source, relative_path, delivery_root):
    """Pad tiny delivery copies; preserve snapshot bytes and all original pixels.

    The observed provider failure requires both dimensions strictly above 10.
    This model-independent delivery rule does not resize evidence or change the
    memory's original crop coordinates, associations, geometry or embeddings.
    """
    source = Path(source)
    with Image.open(source) as image:
        width, height = image.size
        output_width, output_height = max(11, width), max(11, height)
        left, top = (output_width - width) // 2, (output_height - height) // 2
        padded = (output_width, output_height) != (width, height)
        delivery = {"policy": "minimum-11-constant-padding-v1", "padded": padded,
                    "source_width": width, "source_height": height,
                    "width": output_width, "height": output_height,
                    "content_box_xyxy": [left, top, left + width, top + height],
                    "scale": 1, "padding_rgb": [127, 127, 127] if padded else None}
        target = source
        mime_type = Image.MIME[image.format]
        if padded:
            # Lossless PNG retains the source's decoded crop pixels exactly,
            # including alpha. Never overwrite the immutable memory snapshot.
            mode = "RGBA" if "A" in image.getbands() or "transparency" in image.info else "RGB"
            canvas = Image.new(mode, (output_width, output_height),
                               (127, 127, 127, 255) if mode == "RGBA" else (127, 127, 127))
            canvas.paste(image.convert(mode), (left, top))
            target = Path(delivery_root) / (relative_path + ".png")
            if not target.resolve().is_relative_to(Path(delivery_root).resolve()):
                raise ValueError("InvalidEvidenceDeliveryPath")
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists():
                canvas.save(target, format="PNG")
            mime_type = "image/png"
    return {"path": str(target), "relative_path": relative_path,
            "mime_type": mime_type, "delivery": delivery}


class MemorySidecar:
    def __init__(self):
        self.provider = None
        self.snapshots = []
        self.observations = []

    def init(self, *, instance_id, episode_id, instance_model, state_dir,
             dataset_id="navigation", split="dev", max_observations=1024,
             enable_thinking=False, provider=None):
        if self.provider is not None:
            raise ValueError("InstanceAlreadyInitialized; use a new process for another episode/model")
        self.root = Path(state_dir).resolve()
        if (self.root / "instance.json").exists():
            raise ValueError("StateDirectoryAlreadyUsed; episode caches must not be reused")
        self.root.mkdir(parents=True, exist_ok=True)
        self.layout = self.root / "observed"
        for directory in ("rgb", "depth", "pose"):
            (self.layout / directory).mkdir(parents=True, exist_ok=True)
        self.identity = {"instance_id": instance_id, "episode_id": episode_id,
                         "instance_model": instance_model, "dataset_id": dataset_id,
                         "split": split, "max_observations": max_observations,
                         "language_options": {"temperature": 0, "enable_thinking": bool(enable_thinking)},
                         "memory_source": "Evidence Atlas r54 gpt6-astra-high-3",
                         "embedding_model": EMBED_MODEL, "embedding_dimension": 768}
        self.provider = provider or CloudBindings(instance_model, self.root, enable_thinking=enable_thinking)
        if self.provider.model != instance_model:
            raise ValueError("ProviderModelMismatch")
        if self.provider.enable_thinking != bool(enable_thinking):
            raise ValueError("ProviderThinkingModeMismatch")
        bind(self.provider)
        (self.root / "instance.json").write_text(json.dumps(self.identity, indent=2) + "\n")
        caps = json.loads((SEED / "query_layer/capabilities.json").read_text())
        self.tools = {}
        for tool in caps["answering_tools"]:
            self.tools[tool["name"]] = {**tool,
                "input_schema": json.loads((SEED / "query_layer" / tool["input_schema"]).read_text())}
        return {**self.status(), "tools": list(self.tools.values()),
                "pose_convention": "camera-to-world, optical +x right +y down +z forward; world meters"}

    def observe(self, *, rgb_path, depth_path, camera_to_world, intrinsics,
                timestamp_seconds, observation_id, depth_unit="millimeters",
                camera_convention="optical", depth_intrinsics=None,
                rgb_depth_registered=True, pose_source="provided_camera_to_world",
                pose_quality=None):
        self.provider.check()
        if camera_convention != "optical":
            raise ValueError("Convert camera pose to optical +x right +y down +z forward")
        t = float(timestamp_seconds)
        if not np.isfinite(t) or (self.observations and t <= self.observations[-1]["source_timestamp_seconds"]):
            raise ValueError("Observation timestamps must be finite and strictly increasing")
        if any(row["observation_id"] == observation_id for row in self.observations):
            raise ValueError("DuplicateObservationId")
        if len(self.observations) >= self.identity["max_observations"]:
            raise ValueError("KeyframeBudgetExceeded; no observation was silently discarded")
        pose, k = np.asarray(camera_to_world, dtype=float), np.asarray(intrinsics, dtype=float)
        if pose.shape != (4, 4) or k.shape != (3, 3) or not np.isfinite(pose).all() or not np.isfinite(k).all():
            raise ValueError("InvalidPoseOrIntrinsics")
        if not np.allclose(pose[3], [0, 0, 0, 1]) or k[0, 0] <= 0 or k[1, 1] <= 0:
            raise ValueError("InvalidPoseOrIntrinsics")
        if not np.allclose(pose[:3, :3].T @ pose[:3, :3], np.eye(3), atol=1e-5) or not np.isclose(np.linalg.det(pose[:3, :3]), 1, atol=1e-5):
            raise ValueError("PoseMustBeRigidCameraToWorld")
        if not rgb_depth_registered:
            raise ValueError("MemoryRequiresCoincidentRGBDepthCameras")
        if self.observations and not np.allclose(k, self.intrinsics):
            raise ValueError("IntrinsicsChangedWithinEpisode")
        rgb = Image.open(rgb_path).convert("RGB")
        depth = np.load(depth_path) if str(depth_path).endswith(".npy") else np.asarray(Image.open(depth_path))
        if depth.ndim != 2:
            raise ValueError("DepthMustBeSingleChannel")
        if depth_unit == "meters":
            depth = np.rint(np.nan_to_num(depth, nan=0, posinf=0, neginf=0) * 1000)
        elif depth_unit != "millimeters":
            raise ValueError("UnknownDepthUnit")
        depth = np.clip(depth, 0, 65535).astype(np.uint16)
        if depth_intrinsics is not None:
            kd = np.asarray(depth_intrinsics, dtype=float)
            if kd.shape != (3, 3) or not np.isfinite(kd).all() or kd[0, 0] <= 0 or kd[1, 1] <= 0 or not np.allclose(kd[2], [0, 0, 1]):
                raise ValueError("InvalidDepthIntrinsics")
            # Canonical r54 geometry expects depth rays aligned with RGB pixels.
            # Resample coincident camera rays by BOTH calibrations, not image size.
            yy, xx = np.indices((rgb.height, rgb.width), dtype=float)
            dx = np.rint((xx - k[0, 2]) / k[0, 0] * kd[0, 0] + kd[0, 2]).astype(int)
            dy = np.rint((yy - k[1, 2]) / k[1, 1] * kd[1, 1] + kd[1, 2]).astype(int)
            valid = (dx >= 0) & (dx < depth.shape[1]) & (dy >= 0) & (dy < depth.shape[0])
            aligned = np.zeros((rgb.height, rgb.width), dtype=np.uint16)
            aligned[valid] = depth[dy[valid], dx[valid]]
            depth = aligned
        elif depth.shape != (rgb.height, rgb.width):
            raise ValueError("DepthIntrinsicsRequiredForDifferentResolution")
        if not self.observations:
            self.origin = t
            self.intrinsics = k
            (self.layout / "camera_info.json").write_text(json.dumps({"intrinsics": k.tolist()}))
        fid = f"{len(self.observations):06d}"
        rgb.save(self.layout / "rgb" / (fid + ".png"))
        Image.fromarray(depth).save(self.layout / "depth" / (fid + ".png"))
        np.savetxt(self.layout / "pose" / (fid + ".txt"), pose)
        row = {"frame_stem": fid, "observation_id": observation_id,
               "source_timestamp_seconds": t, "time_seconds": t - self.origin,
               "pose_source": pose_source, "pose_quality": pose_quality,
               "coordinate_frame": "camera-to-world optical meters"}
        self.observations.append(row)
        with (self.layout / "timestamps.txt").open("a") as stream:
            stream.write(f"{fid} {t - self.origin:.9f}\n")
        with (self.root / "observations.jsonl").open("a") as stream:
            stream.write(json.dumps(row) + "\n")
        return self.status()

    def flush(self):
        self.provider.check()
        if not self.observations:
            return self.status()
        if self.snapshots and self.snapshots[-1]["observation_count"] == len(self.observations):
            return self.status()
        version = len(self.snapshots) + 1
        output = self.root / "snapshots" / f"snapshot-{version:06d}"
        if output.exists():
            raise ValueError("FailedSnapshotExists; preserve it and restart a separately identified instance")
        os.environ.update(MEMFORGE_BUILD_METHOD_ID="evidence-atlas-r54-cloud-prefix",
                          MEMFORGE_BUILD_DATASET_ID=self.identity["dataset_id"],
                          MEMFORGE_BUILD_SPLIT=self.identity["split"],
                          MEMFORGE_BUILD_EPISODE_ID=self.identity["episode_id"])
        from build_memory import build_memory
        started = time.monotonic()
        # Build reads only copied admitted frames. Later observations cannot arrive during this call.
        with contextlib.redirect_stdout(io.StringIO()):
            build_memory(self.layout, output, self.identity["episode_id"])
        self.provider.check()
        shutil.copytree(SEED / "query_layer", output, dirs_exist_ok=True)
        snapshot = {"snapshot_version": version, "observation_count": len(self.observations),
                    "observation_horizon_seconds": self.observations[-1]["time_seconds"],
                    "last_observation_id": self.observations[-1]["observation_id"],
                    "pose_sources": sorted({row["pose_source"] for row in self.observations}),
                    "pose_uncertainty": "Unquantified; estimated camera poses can drift. Object positions are hypotheses.",
                    "build_seconds": round(time.monotonic() - started, 4), "package_dir": str(output)}
        (output / "snapshot.json").write_text(json.dumps(snapshot, indent=2) + "\n")
        self.snapshots.append(snapshot)
        return self.status()

    def query(self, *, tool, arguments, snapshot_version=None, current_position=None):
        self.provider.check()
        if tool not in self.tools:
            raise ValueError("UnknownMemoryTool")
        jsonschema.validate(arguments, self.tools[tool]["input_schema"])
        snapshots = self.snapshots
        if snapshot_version is not None:
            snapshots = [s for s in snapshots if s["snapshot_version"] == snapshot_version]
        if "before_seconds" in arguments:
            # Never query a representation built using observations after the requested horizon.
            snapshots = [s for s in snapshots if s["observation_horizon_seconds"] <= arguments["before_seconds"]]
        if not snapshots:
            return {"packet": {"results": []}, "images": [], "snapshot_version": None,
                    "observation_horizon_seconds": None, "status": "no_causal_snapshot"}
        snapshot = snapshots[-1]
        args = dict(arguments)
        args["_memforge_current_time_seconds"] = snapshot["observation_horizon_seconds"]
        if current_position is not None:
            if len(current_position) != 3 or not np.isfinite(current_position).all():
                raise ValueError("InvalidCurrentPosition")
            args["_memforge_current_position"] = current_position
        bindings = {}
        for dep in self.tools[tool].get("runtime_models", []):
            value = {key: dep[key] for key in ("resource", "operation", "execution") if key in dep}
            if dep.get("execution") != "tool":
                value["value"] = self.provider.encode([args[dep["input_field"]]])[0].tolist()
            bindings[dep["role"]] = value
        args["_memforge_runtime_models"] = bindings
        import atlas
        packet = getattr(atlas, tool)(Path(snapshot["package_dir"]), args)
        images = []
        def collect(value):
            if isinstance(value, dict):
                if "image_path" in value:
                    rel = value["image_path"]
                    path = (Path(snapshot["package_dir"]) / rel).resolve()
                    if not path.is_relative_to(Path(snapshot["package_dir"]).resolve()) or not path.is_file():
                        raise ValueError("InvalidEvidenceImagePath")
                    if all(item["relative_path"] != rel for item in images):
                        delivery_root = self.root / "delivery-images" / f"snapshot-{snapshot['snapshot_version']:06d}"
                        images.append(evidence_image_delivery(path, rel, delivery_root))
                for item in value.values():
                    collect(item)
            elif isinstance(value, list):
                for item in value:
                    collect(item)
        collect(packet)
        return {"packet": packet, "images": images, "snapshot_version": snapshot["snapshot_version"],
                "image_delivery": [{"relative_path": image["relative_path"],
                                    "snapshot_version": snapshot["snapshot_version"],
                                    **image["delivery"]} for image in images],
                "observation_horizon_seconds": snapshot["observation_horizon_seconds"],
                "instance_model": self.identity["instance_model"],
                "position_source": {"depth": "observed RGB-D", "pose_sources": snapshot["pose_sources"],
                                    "uncertainty": snapshot["pose_uncertainty"]}}

    def status(self):
        return {"identity": self.identity, "observation_count": len(self.observations),
                "pending_observations": len(self.observations) - (self.snapshots[-1]["observation_count"] if self.snapshots else 0),
                "snapshot": self.snapshots[-1] if self.snapshots else None,
                "provider_request_count": self.provider.call_count, "cache_hits": self.provider.cache_hits,
                "usage_ledger": str(self.provider.ledger)}

    def close(self):
        if self.provider:
            self.provider.close()
        return {"status": "closed"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--stdio", action="store_true", required=True)
    parser.parse_args()
    sidecar = MemorySidecar()
    for line in sys.stdin:
        request = {}
        try:
            request = json.loads(line)
            method = request["method"]
            if method not in {"init", "observe", "flush", "query", "status", "close"}:
                raise ValueError("UnknownSidecarMethod")
            if method != "init" and sidecar.provider is None:
                raise ValueError("InstanceNotInitialized")
            timeout = request.get("timeout_seconds", 120)
            if sidecar.provider:
                sidecar.provider.deadline = time.monotonic() + max(.01, float(timeout))
            result = getattr(sidecar, method)(**request.get("params", {}))
            response = {"id": request.get("id"), "ok": True, "result": result}
        except Exception as exc:
            # Details contain no HTTP bodies, request headers, or credential values.
            response = {"id": request.get("id"), "ok": False,
                        "error": {"type": type(exc).__name__, "message": str(exc)[:400]}}
        print(json.dumps(response, separators=(",", ":"), allow_nan=False), flush=True)
        if request.get("method") == "close":
            break


if __name__ == "__main__":
    main()
