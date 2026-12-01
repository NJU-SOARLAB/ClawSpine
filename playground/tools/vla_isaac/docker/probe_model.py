"""Real CUDA/model probe with synthetic inputs; never a robot-motion acceptance.

Run only inside the prepared GR00T container, before admitting any simulator
episode. No actuator, ROS, simulator, or external model service is contacted.
The two predicted chunks are discarded after checking their native contract.
"""

from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path
import platform
import time


MODEL_REVISION = "dfe74af855007f26093f362cd2d7a2f404b64b93"
WEIGHT_DIGESTS = {
    "model-00001-of-00002.safetensors": "29d7dc38f4fada7e8c1265f6ac7a938a30209d8d3271b8760e973ec506bb2ef7",
    "model-00002-of-00002.safetensors": "be6a1dc023b99a4e9b0562dbf1660a216298815177151ca42c8a18c75876fe63",
}
DEFAULT_MODEL = "/models/isaaclab_arena/locomanipulation_tutorial/checkpoint-20000"
DEFAULT_CONFIG = "isaaclab_arena_gr00t/policy/config/g1_locomanip_gr00t_closedloop_config.yaml"


def digest(path: Path) -> str:
    value = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            value.update(block)
    return value.hexdigest()


def run(args: argparse.Namespace) -> dict:
    if not Path("/.dockerenv").exists():
        raise RuntimeError("Run this probe inside the prepared Docker container, not the host claw environment")
    model_dir = Path(args.model)
    manifest = json.loads((model_dir / "download-manifest.json").read_text())
    if manifest.get("revision") != MODEL_REVISION or manifest.get("status") != "verified":
        raise RuntimeError("Model manifest does not identify the accepted pinned checkpoint")
    for name, expected in WEIGHT_DIGESTS.items():
        if digest(model_dir / name) != expected:
            raise RuntimeError(f"Pinned weight digest mismatch: {name}")
    model_config = json.loads((model_dir / "config.json").read_text())
    if model_config.get("model_type") != "Gr00tN1d6" or model_config.get("action_horizon") != 50:
        raise RuntimeError("Wrong model architecture or horizon")

    import numpy as np
    import torch
    from flash_attn import flash_attn_qkvpacked_func
    import yaml

    selected_config = yaml.safe_load(Path(args.config).read_text())
    if Path(selected_config["model_path"]).resolve() != model_dir.resolve():
        raise RuntimeError("Policy YAML model_path must equal the verified mounted checkpoint")
    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise RuntimeError("The container must expose a CUDA GPU with BF16 support")
    torch.manual_seed(10)
    np.random.seed(10)
    torch.cuda.reset_peak_memory_stats()
    gpu_before = torch.cuda.mem_get_info()

    # Execute a real FA2 kernel, not just an import or torch.cuda.is_available().
    qkv = torch.randn((1, 8, 3, 2, 64), device="cuda", dtype=torch.bfloat16)
    flash_output = flash_attn_qkvpacked_func(qkv)
    torch.cuda.synchronize()
    if tuple(flash_output.shape) != (1, 8, 2, 64) or not bool(torch.isfinite(flash_output).all()):
        raise RuntimeError("Flash Attention 2 CUDA kernel contract failed")
    del qkv, flash_output

    from isaaclab_arena_gr00t.policy.gr00t_remote_policy import (
        Gr00tRemotePolicyArgs,
        Gr00tRemoteServerSidePolicy,
    )

    started = time.monotonic()
    policy = Gr00tRemoteServerSidePolicy(
        Gr00tRemotePolicyArgs(policy_config_yaml_path=args.config, policy_device="cuda")
    )
    torch.cuda.synchronize()
    load_ms = round((time.monotonic() - started) * 1000, 2)
    handshake = policy.get_init_info("chunk")
    if handshake.get("status") != "success":
        raise RuntimeError("Native chunk protocol handshake failed")
    protocol = handshake["config"]
    if (protocol["action_dim"], protocol["action_chunk_length"], protocol["action_horizon"]) != (50, 50, 50):
        raise RuntimeError(f"Unexpected native 43-joint + WBC chunk contract: {protocol}")
    if set(protocol["observation_keys"]) != {"camera_obs.robot_head_cam_rgb", "policy.robot_joint_pos"}:
        raise RuntimeError("Unexpected native observation keys")
    policy.set_task_description(None)

    # Deliberately synthetic: this tests execution/shape, not visual grounding,
    # locomotion quality, object contact, or learned grasp success.
    image = np.full((1, 480, 640, 3), 224, dtype=np.uint8)
    image[:, 160:300, 220:360] = (130, 80, 40)
    observation = {
        "camera_obs.robot_head_cam_rgb": image,
        "policy.robot_joint_pos": np.zeros((1, 43), dtype=np.float32),
    }
    queries = []
    for index in range(2):
        started = time.monotonic()
        action, _ = policy.get_action(observation)
        torch.cuda.synchronize()
        chunk = action["action"]
        if not isinstance(chunk, np.ndarray) or chunk.dtype != np.float32:
            raise RuntimeError("Native server must return a float32 numpy action chunk")
        if chunk.shape != (1, 50, 50) or not bool(np.isfinite(chunk).all()):
            raise RuntimeError(f"Native action chunk shape/finite check failed: {chunk.shape}")
        queries.append({
            "query": index + 1,
            "elapsedMs": round((time.monotonic() - started) * 1000, 2),
            "shape": list(chunk.shape),
            "dtype": str(chunk.dtype),
            "finite": True,
            "sha256": hashlib.sha256(chunk.tobytes()).hexdigest(),
        })
    policy.reset()
    torch.cuda.synchronize()
    gpu_after = torch.cuda.mem_get_info()
    return {
        "schema": "clawspine.groot-container-model-probe.v1",
        "status": "passed",
        "scope": "real-model-synthetic-input-no-actuation",
        "physicalDemoAccepted": False,
        "modelRevision": MODEL_REVISION,
        "weightDigestsVerified": True,
        "python": platform.python_version(),
        "torch": torch.__version__,
        "torchCuda": torch.version.cuda,
        "flashAttention": importlib.metadata.version("flash-attn"),
        "transformers": importlib.metadata.version("transformers"),
        "gpu": torch.cuda.get_device_name(),
        "bf16": True,
        "flashAttentionCudaKernel": True,
        "modelLoadMs": load_ms,
        "protocol": protocol,
        "realModelQueries": len(queries),
        "queries": queries,
        "memory": {
            "freeBeforeBytes": gpu_before[0],
            "freeAfterBytes": gpu_after[0],
            "totalBytes": gpu_after[1],
            "torchAllocatedBytes": torch.cuda.memory_allocated(),
            "torchReservedBytes": torch.cuda.memory_reserved(),
            "torchPeakAllocatedBytes": torch.cuda.max_memory_allocated(),
            "torchPeakReservedBytes": torch.cuda.max_memory_reserved(),
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", default=DEFAULT_MODEL)
    parser.add_argument("--config", default=DEFAULT_CONFIG)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    try:
        result = run(args)
    except Exception as error:
        result = {
            "schema": "clawspine.groot-container-model-probe.v1",
            "status": "failed",
            "scope": "real-model-synthetic-input-no-actuation",
            "physicalDemoAccepted": False,
            "errorType": type(error).__name__,
            "error": str(error),
        }
        Path(args.output).write_text(json.dumps(result, indent=2) + "\n")
        raise
    Path(args.output).write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, sort_keys=True), flush=True)


if __name__ == "__main__":
    main()
