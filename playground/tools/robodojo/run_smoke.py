#!/usr/bin/env python3
"""Own one bounded simulator container and one isolated upstream policy server."""
import argparse
import hashlib
import json
from pathlib import Path
import select
import subprocess
import time
from uuid import uuid4

from robodojo import DEFAULT_CACHE, HERE, PIN, doctor, save, source_path, safe_relative
from smoke_recording import encode_recording, recording_tools


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=DEFAULT_CACHE)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--policy-python", default=str(Path.home() / ".cache/clawspine/robodojo-protocol-venv/bin/python"))
    parser.add_argument("--image", default="clawspine/robodojo:isaac5.1-ee67a1468510")
    parser.add_argument("--gpu", type=int, default=0)
    parser.add_argument("--steps", type=int, default=10)
    parser.add_argument("--record-video", action="store_true", help="Record every real camera frame and encode a three-view MP4")
    parser.add_argument("--timeout", type=int, default=600)
    parser.add_argument("--sudo", action="store_true", help="Use existing passwordless sudo for Docker")
    args = parser.parse_args()
    if args.gpu < 0 or not 1 <= args.steps <= 100 or not 1 <= args.timeout <= 3600:
        parser.error("Require GPU >= 0, steps 1–100 and timeout 1–3600 seconds")
    output = args.output.resolve()
    output.mkdir(parents=True, exist_ok=False)
    docker = ["sudo", "-n", "docker"] if args.sudo else ["docker"]
    root = source_path(args.cache).resolve()
    name = "cs-robodojo-" + uuid4().hex[:12]
    report = {"schema": "clawspine.robodojo.smoke-run.v1", "passed": False,
              "container": name, "sourceRevision": PIN["revision"], "assetRevision": PIN["assets"]["revision"],
              "nativeDshTested": False, "g1Tested": False, "taskSuccess": None,
              "video": {"requested": args.record_video, "passed": False}}
    policy = container = None
    began = time.monotonic()
    try:
        video_tools = recording_tools() if args.record_video else None
        preflight = doctor(root)
        save(output / "preflight.json", preflight)
        if not preflight["passed"]:
            raise RuntimeError("Source/assets preflight failed; inspect preflight.json")
        for folder, spec in (("IsaacLab", PIN["isaaclab"]), ("curobo", PIN["curobo"])):
            directory = root / "third_party" / folder
            manifest = json.loads((directory / ".clawspine-source.json").read_text())
            if manifest["revision"] != spec["revision"]:
                raise RuntimeError(f"Wrong runtime source: {folder}")
            for row in manifest["files"]:
                if hashlib.sha256((directory / safe_relative(row["path"])).read_bytes()).hexdigest() != row["sha256"]:
                    raise RuntimeError(f"Changed runtime source: {folder}/{row['path']}")
        report["imageId"] = subprocess.check_output(docker + ["image", "inspect", "--format", "{{.Id}}", args.image], text=True).strip()
        report["gpu"] = args.gpu
        report["integrationSources"] = {name: hashlib.sha256((HERE / name).read_bytes()).hexdigest()
                                        for name in ("run_smoke.py", "sim_smoke.py", "smoke_recording.py", "policy_smoke.py", "upstream.json")}
        with (output / "policy.log").open("w") as policy_log:
            policy = subprocess.Popen([args.policy_python, "-u", str(HERE / "policy_smoke.py"), "--cache", str(args.cache),
                                       "--serve", "--port", "0", "--output", str(output / "policy-summary.json")],
                                      stdout=subprocess.PIPE, stderr=policy_log, text=True)
            if not select.select([policy.stdout], [], [], 30)[0]:
                raise RuntimeError("Policy server startup timed out")
            first = policy.stdout.readline()
            policy_log.write(first)
            policy_log.flush()
            url = json.loads(first)["url"]
            port = int(url.rsplit(":", 1)[1])
            command = docker + ["run", "--rm", "--name", name, "--label", "clawspine.purpose=robodojo-smoke",
                       "--device", f"nvidia.com/gpu={args.gpu}", "--network", "host", "--shm-size", "2g",
                       "-e", "ACCEPT_EULA=Y", "-e", "OMNI_KIT_ACCEPT_EULA=YES", "-e", "CUDA_VISIBLE_DEVICES=0",
                       "-e", "PYTHONDONTWRITEBYTECODE=1", "-v", f"{root}:/robodojo:ro",
                       "-v", f"{HERE}:/integration:ro", "-v", f"{output}:/output", report["imageId"],
                       "/integration/sim_smoke.py", "--headless", "--enable_cameras", "--device", "cpu",
                       "--policy-port", str(port), "--steps", str(args.steps),
                       "--kit_args", "--/renderer/multiGpu/enabled=false --/renderer/activeGpu=0"]
            if args.record_video:
                command.append("--record-video")
            report["command"] = command
            save(output / "run.json", report)
            with (output / "simulator.log").open("w") as log:
                container = subprocess.Popen(command, stdout=log, stderr=subprocess.STDOUT)
                try:
                    report["exitCode"] = container.wait(timeout=args.timeout)
                except subprocess.TimeoutExpired:
                    report["timedOut"] = True
                    raise RuntimeError(f"Simulator exceeded {args.timeout}s wall budget")
            result_path = output / "sim-smoke.json"
            if result_path.exists():
                result = json.loads(result_path.read_text())
                report["passed"] = report["exitCode"] == 0 and result.get("passed") is True
                report["sceneReady"] = result.get("sceneReady", False)
                report["controlCalls"] = result.get("controlCalls", 0)
                report["simulatedSeconds"] = result.get("simulatedSeconds")
                report["error"] = result.get("error")
                if args.record_video:
                    report["video"] = {**result.get("video", {}), "requested": True, "passed": False}
                    try:
                        report["video"] = encode_recording(output, report["video"], report["controlCalls"], video_tools)
                    except Exception as error:
                        report["passed"] = False
                        report["video"]["error"] = f"{type(error).__name__}: {error}"
                        if not report["error"]:
                            report["error"] = "Video encoding failed: " + report["video"]["error"]
            else:
                raise RuntimeError("Simulator produced no structured result; inspect simulator.log")
    except Exception as error:
        report["passed"] = False
        report["error"] = f"{type(error).__name__}: {error}"
    finally:
        if container is not None and container.poll() is None:
            try:
                subprocess.run(docker + ["stop", "--time", "30", name], capture_output=True, timeout=45, check=True)
                container.wait(timeout=15)
            except Exception as error:
                report["cleanupError"] = str(error)
        if policy is not None and policy.poll() is None:
            policy.terminate()
            try:
                policy.wait(timeout=15)
            except subprocess.TimeoutExpired:
                policy.kill()
                policy.wait(timeout=5)
        try:
            remaining = subprocess.run(docker + ["ps", "-aq", "--filter", "name=^/" + name + "$"], capture_output=True, text=True, timeout=15)
            report["containerRemoved"] = remaining.returncode == 0 and not remaining.stdout.strip()
        except Exception as error:
            report["containerRemoved"] = False
            report["cleanupError"] = str(error)
        report["policyStopped"] = policy is None or policy.poll() is not None
        report["wallSeconds"] = time.monotonic() - began
        report["passed"] = report["passed"] and report["containerRemoved"] and report["policyStopped"] and not report.get("cleanupError")
        if args.record_video:
            report["passed"] = report["passed"] and report["video"].get("passed") is True
        save(output / "run.json", report)
        print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
