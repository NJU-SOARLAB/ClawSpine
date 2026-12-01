"""Small scheduler CPU/import/device preflight; no robot actions or task claim."""
import importlib.metadata as metadata
import json
import os
from pathlib import Path
import subprocess
import sys

report = {"schema": "clawspine.cluster-runtime-doctor.v1", "python": sys.executable,
          "version": sys.version, "host": os.uname().nodename,
          "cudaVisibleDevices": os.environ.get("CUDA_VISIBLE_DEVICES"),
          "packages": {}, "paths": {}, "robotActions": 0, "taskSuccessClaimed": False}
for package in ["isaacsim", "isaaclab", "isaaclab-arena", "torch", "numpy", "gymnasium", "rsl-rl-lib", "onnxruntime", "tensordict", "ray", "md-ai-kit"]:
    try:
        report["packages"][package] = metadata.version(package)
    except metadata.PackageNotFoundError:
        report["packages"][package] = None
for path in ["/isaac-sim", "/opt/conda/envs", "/opt/miniforge/envs", "/workspace", "/data/nas_ray/home/user/develop/ClawSpineCluster"]:
    p = Path(path)
    report["paths"][path] = sorted(item.name for item in p.iterdir())[:30] if p.is_dir() else None
report["gpuInventory"] = subprocess.check_output(["nvidia-smi", "--query-gpu=index,uuid,pci.bus_id,name,driver_version,memory.free", "--format=csv,noheader"], text=True).splitlines()
print(json.dumps(report, indent=2), flush=True)
