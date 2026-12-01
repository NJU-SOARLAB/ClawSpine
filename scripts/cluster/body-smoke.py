"""Isolated RTX/stereo/standing smoke. No model calls or robot action admission."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import signal
import struct
import subprocess
import tempfile
import shutil
import time
import urllib.request


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    parser.add_argument("--python", required=True)
    parser.add_argument("--port", type=int, default=28661)
    args = parser.parse_args()
    output = Path(args.output).resolve()
    output.mkdir(mode=0o700, parents=True, exist_ok=False)
    repository = Path(__file__).resolve().parents[2]
    playground = repository / "playground"
    body_root = playground / "tools/vla_isaac"
    cache = Path(tempfile.mkdtemp(prefix="clawspine-stereo-cache-"))
    seed = os.environ.get("CLAWSPINE_ASSET_CACHE_SEED")
    if seed:
        target = cache / "ov/client"
        target.mkdir(parents=True)
        shutil.copytree(Path(seed) / "https", target / "https")
        shutil.copy2(Path(seed) / "_cache.json", target / "_cache.json")
    actor, admin = secrets.token_hex(32), secrets.token_hex(32)
    for name, value in (("actor.token", actor), ("admin.token", admin), ("settings.json", "{}")):
        path = output / name
        path.write_text(value)
        path.chmod(0o600)
    command = [args.python, str(body_root / "docker/serve_unified_scene.py"),
               "--scene-config", str(body_root / "scenes/galileo-single-box.json"),
               "--scene-id", "galileo-single-box", "--spawn=0,0.18,-0.78,0",
               "--observer-eye=-0.5,-4,1.5", "--observer-target=0.2,-0.7,0",
               "--run-id", "cluster-stereo-smoke", "--robot-id", "g1-sim", "--port", str(args.port),
               "--token-file", str(output / "actor.token"), "--admin-token-file", str(output / "admin.token"),
               "--output-dir", str(output / "physical"), "--control-mode", "whole_body",
               "--whole-body-config", str(repository / "scripts/rsi/context/controller-defaults.json"),
               "--settings-file", str(output / "settings.json"), "--render-gpu", "0",
               "--runtime-cache", str(cache)]
    env = {key: value for key, value in os.environ.items() if not any(word in key.upper() for word in ("TOKEN", "KEY", "SECRET", "PASSWORD", "CREDENTIAL"))}
    env["PYTHONPATH"] = str(body_root) + os.pathsep + env.get("PYTHONPATH", "")
    env["XDG_CACHE_HOME"] = str(cache)
    env["PYTHONUNBUFFERED"] = "1"
    env["CLAWSPINE_DIAGNOSTIC_STACKS"] = "1"
    env.pop("DISPLAY", None)
    result = {"schema": "clawspine.cluster-stereo-smoke.v1", "status": "starting", "robotSkillAdmissions": 0, "modelQueries": 0, "taskSuccessClaimed": False}
    log = (output / "body.log").open("wb")
    process = subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
    began = time.monotonic()

    def request(path):
        return urllib.request.urlopen(urllib.request.Request(f"http://127.0.0.1:{args.port}/v1/{path}", headers={"Authorization": "Bearer " + actor}), timeout=5)

    try:
        while time.monotonic() - began < 600:
            if process.poll() is not None:
                raise RuntimeError("body exited before readiness")
            if (output / "physical/failure.json").exists():
                raise RuntimeError("body initialization failed; see physical/failure.json")
            if not (output / "physical/ready.json").exists():
                time.sleep(1)
                continue
            try:
                with request("describe") as response:
                    description = json.load(response)
                if description.get("jointNames") and description.get("wholeBody"):
                    break
            except Exception:
                time.sleep(1)
        else:
            raise RuntimeError("body readiness timeout")
        result["description"] = description
        with request("observe") as response:
            result["observation"] = json.load(response)
        frames = {}
        for eye in ("left", "right"):
            with request(f"frame?kind=rgb&eye={eye}&resolution=full") as response:
                data, headers = response.read(), response.headers
            shape = struct.unpack(">II", data[16:24])
            if shape != (1920, 1080):
                raise RuntimeError("native RGB dimensions mismatch")
            intrinsic = json.loads(headers["x-frame-intrinsics"])
            import math
            angles = [math.degrees(2 * math.atan(intrinsic[size] / (2 * intrinsic[focal]))) for size, focal in (("width", "fx"), ("height", "fy"))]
            if any(abs(a - b) > 0.1 for a, b in zip(angles, (120, 88.50715548))):
                raise RuntimeError("actual rendered FOV mismatch")
            frames[eye] = {"width": shape[0], "height": shape[1], "sha256": hashlib.sha256(data).hexdigest(),
                           "intrinsics": intrinsic, "pose": json.loads(headers["x-frame-camera-pose"]), "fovDeg": angles}
            (output / f"{eye}.png").write_bytes(data)
        if frames["left"]["sha256"] == frames["right"]["sha256"]:
            raise RuntimeError("stereo frames unexpectedly identical")
        result["frames"] = frames
        with request("pointcloud") as response:
            result["pointcloud"] = json.load(response)
        result["status"] = "passed"
    except Exception as error:
        result["status"] = "failed"
        result["error"] = str(error)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGTERM)
            try:
                process.wait(30)
            except subprocess.TimeoutExpired:
                os.killpg(process.pid, signal.SIGKILL)
                process.wait(10)
        log.close()
        shutil.rmtree(cache)
        result["elapsedSeconds"] = time.monotonic() - began
        result["bodyExited"] = process.poll() is not None
        (output / "result.json").write_text(json.dumps(result, indent=2) + "\n")
        print(json.dumps({key: result[key] for key in ("status", "elapsedSeconds", "bodyExited")}), flush=True)
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
