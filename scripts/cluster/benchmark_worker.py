"""Thin md-ai-kit parallel_map entry. Each rank runs one native Node dispatcher.

No DDP, model decisions, task plans or robot actions are implemented here.
The scheduler owns GPU allocation; UUID/PCI identity is recorded independently.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys


def assigned_gpu(environment, inventory):
    visible = environment.get("CUDA_VISIBLE_DEVICES", "").split(",")
    if len(visible) != 1 or not visible[0].strip():
        raise ValueError("Each minimal trial worker needs exactly one scheduler-assigned GPU")
    selected = visible[0].strip()
    match = next((row for row in inventory if selected in (row["index"], row["uuid"])), None)
    if not match:
        raise ValueError("Scheduler GPU does not match the visible NVML inventory")
    return match


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--release", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    release_path = Path(args.release).resolve()
    release = json.loads(release_path.read_text())
    inventory = [dict(zip(("index", "uuid", "pci", "name"), [field.strip() for field in line.split(",")])) for line in
                 subprocess.check_output(["nvidia-smi", "--query-gpu=index,uuid,pci.bus_id,name", "--format=csv,noheader"], text=True).splitlines()]
    gpu = assigned_gpu(os.environ, inventory)
    rank = int(os.environ.get("RANK", "0"))
    # A UUID is used for capacity/provenance, explicit Vulkan index for renderer.
    # Startup renderer receipts must still be checked; CUDA visibility is not
    # evidence of Vulkan isolation (especially in a multi-device Ray pod).
    env = dict(os.environ)
    env.pop("DISPLAY", None)
    env["ACCEPT_EULA"] = "Y"
    env["PATH"] = release["nodeBin"] + os.pathsep + env.get("PATH", "")
    if release.get("providerEnvFile"):
        # A dedicated private file with one selected provider key, not ~/.dsh or
        # subscription/session files. Its bytes never enter logs/job JSON.
        env["DEEPSEEK_API_KEY"] = Path(release["providerEnvFile"]).read_text().strip()
    repository = Path(release["workerRepositories"][str(rank)])
    for name, expected in release["commits"].items():
        path = repository if name == "main" else repository / "playground"
        actual = subprocess.check_output(["git", "-C", str(path), "rev-parse", "HEAD"], text=True).strip()
        if actual != expected:
            raise ValueError("Worker code commit differs from frozen release")
    print(json.dumps({"rank": rank, "gpu": gpu, "releaseId": release["id"], "repository": str(repository)}), flush=True)
    command = [str(Path(release["nodeBin"]) / "node"), str(repository / "scripts/cluster/worker.mjs"),
               "--batch", release["batch"], "--batch-hash", release["batchSha256"], "--output", args.output, "--runtime-backend", "process",
               "--isaac-python", release["isaacPython"], "--gpu", gpu["uuid"], "--render-gpu", gpu["index"]]
    if release.get("modelBaseURL"):
        command += ["--model-base-url", release["modelBaseURL"]]
    return subprocess.call(command, env=env, cwd=repository)


if __name__ == "__main__":
    sys.exit(main())
