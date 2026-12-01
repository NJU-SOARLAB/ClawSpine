"""One official remote-policy episode with durable, non-grasp-acceptance output.

Container only. Uses Arena's public parser/builder/rollout_policy unchanged.
Explicitly propagates the selected physics device and seed into cfg BEFORE
gym.make, because the pinned example builder does not reliably forward them.
No extra environment step/reset, control transform, or termination is added.
"""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import sys
import time
import traceback
from types import SimpleNamespace


SCHEMA = "clawspine.arena-recorded-official-baseline.v1"
ENVIRONMENT = "galileo_g1_locomanip_pick_and_place"
EMBODIMENT = "g1_wbc_joint"


def serializable(value):
    """Convert only bounded returned metrics/metadata, never a live observation."""
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("Non-finite returned metric")
        return value
    if isinstance(value, dict):
        if len(value) > 256:
            raise ValueError("Metric dictionary exceeds bounded output")
        return {str(key): serializable(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        if len(value) > 4096:
            raise ValueError("Metric sequence exceeds bounded output")
        return [serializable(item) for item in value]
    if hasattr(value, "numel"):
        if value.numel() > 4096:
            raise ValueError("Metric tensor exceeds bounded output")
        return serializable(value.detach().cpu().tolist())
    if hasattr(value, "item"):
        return serializable(value.item())
    raise TypeError(f"Unsupported metric type: {type(value).__name__}")


def write_result(output, result):
    """Durable artifact written before Kit's potentially process-exiting close."""
    temporary = output / "recorded-baseline.json.tmp"
    with temporary.open("w", encoding="utf-8") as stream:
        json.dump(serializable(result), stream, indent=2, allow_nan=False)
        stream.write("\n")
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(output / "recorded-baseline.json")


def public_arguments(args):
    arguments = ["--headless", "--enable_cameras", "--device", args.device,
                 "--num_envs", "1", "--seed", str(args.seed),
                 "--policy_device", args.policy_device,
                 "--remote_host", args.remote_host, "--remote_port", str(args.remote_port),
                 "--remote_timeout_ms", str(args.remote_timeout_ms),
                 "--capture_dir", str(Path(args.output_dir) / "observations"),
                 "--capture_max_samples", str(args.capture_max_samples),
                 "--capture_frame_stride", str(args.capture_frame_stride),
                 "--capture_max_frames", str(args.capture_max_frames)]
    if args.capture_video:
        arguments.append("--capture_video")
    arguments.extend([ENVIRONMENT, "--object", "brown_box", "--embodiment", EMBODIMENT])
    return arguments


def configure_before_make(cfg, args):
    """Only fix explicit run selections, not physics/controller/task parameters."""
    cfg.sim.device = args.device
    cfg.seed = args.seed
    cfg.scene.num_envs = 1
    return cfg


def load_dependencies():
    # Imports deliberately delayed until the normal SimulationApp is running.
    import gymnasium as gym
    from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
    from isaaclab_arena.evaluation.policy_runner import rollout_policy
    from isaaclab_arena.utils.random import set_seed
    from isaaclab_arena_environments.cli import (
        get_arena_builder_from_cli, get_isaaclab_arena_environments_cli_parser,
    )
    from vla_isaac.recording_policy import RecordingActionChunkingClientSidePolicy

    return SimpleNamespace(make=gym.make, base_parser=get_isaaclab_arena_cli_parser,
                           environments_parser=get_isaaclab_arena_environments_cli_parser,
                           builder=get_arena_builder_from_cli, rollout=rollout_policy, set_seed=set_seed,
                           policy_class=RecordingActionChunkingClientSidePolicy)


def run_baseline(args, output, result, dependencies=None):
    deps = dependencies or load_dependencies()
    parser = deps.environments_parser(deps.base_parser())
    parser = deps.policy_class.add_args_to_parser(parser)
    public_args = parser.parse_args(public_arguments(args))
    # Fixed shape for the unmodified public rollout and the recorder's guard.
    public_args.num_episodes, public_args.num_steps, public_args.num_envs = 1, None, 1
    builder = deps.builder(public_args)
    name, cfg = builder.build_registered()
    configure_before_make(cfg, args)
    result.update({"status": "creating-environment", "registeredEnvironment": name,
                   "configuredBeforeMake": {"physicsDevice": str(cfg.sim.device), "seed": cfg.seed,
                                            "numEnvironments": cfg.scene.num_envs}})
    write_result(output, result)
    env = policy = None
    started = time.monotonic()
    try:
        env = deps.make(name, cfg=cfg)
        base = env.unwrapped
        actual_device = str(base.device)
        requested_device = "cuda:0" if args.device == "cuda" else args.device
        if actual_device != requested_device or base.num_envs != 1 or base.cfg.seed != args.seed:
            raise RuntimeError("Actual environment device/count/seed differs from the explicit pre-make selection")
        result["actualEnvironment"] = {"physicsDevice": actual_device, "seed": base.cfg.seed,
                                       "numEnvironments": base.num_envs, "controlStepDtSeconds": float(base.step_dt),
                                       "physicsStepDtSeconds": float(base.cfg.sim.dt)}
        if base.step_dt <= 0 or base.cfg.sim.dt <= 0:
            raise ValueError("Actual physics/control dt must be positive")
        # Match the official runner's RNG seed call. This does not reset env.
        deps.set_seed(args.seed, env)
        policy = deps.policy_class.from_args(public_args)
        result["status"] = "rolling-out-one-official-episode"
        write_result(output, result)
        metrics = deps.rollout(env, policy, num_steps=None, num_episodes=1)
        # Save returned official metrics before any close call can terminate Kit.
        result.update({"status": "official-rollout-returned", "officialMetrics": serializable(metrics),
                       "rolloutWallSeconds": round(time.monotonic() - started, 3),
                       "modelRpc": {"attempted": policy.recorder.remote_attempts,
                                    "completed": policy.recorder.remote_completed},
                       "captureReport": policy.recorder.report,
                       "metricsReturned": True})
        write_result(output, result)
        print(json.dumps({"schema": SCHEMA, "status": result["status"], "actualEnvironment": result["actualEnvironment"],
                          "officialMetrics": result["officialMetrics"], "modelRpc": result["modelRpc"],
                          "physicalDemoAccepted": False}), flush=True)
    except Exception as exc:
        result.update({"status": "failed", "errorType": type(exc).__name__, "physicalDemoAccepted": False})
        if policy is not None:
            result["modelRpc"] = {"attempted": policy.recorder.remote_attempts,
                                  "completed": policy.recorder.remote_completed}
        write_result(output, result)
        raise
    finally:
        if policy is not None:
            try:
                # Same upstream shutdown operation, without killing the shared server.
                policy.shutdown_remote(kill_server=False)
                result["cleanup"]["remoteClientClosed"] = True
                result["captureReport"] = policy.recorder.report
            except Exception as exc:
                result["cleanup"]["remoteClientErrorType"] = type(exc).__name__
            write_result(output, result)
        if env is not None:
            result["cleanup"]["environmentCloseRequested"] = True
            write_result(output, result)
            env.close()
            result["cleanup"]["environmentClosed"] = True
            write_result(output, result)


def argument_parser():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--device", choices=["cpu", "cuda", "cuda:0"], default="cpu")
    parser.add_argument("--policy-device", default="cuda")
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--remote-host", default="127.0.0.1")
    parser.add_argument("--remote-port", type=int, default=28555)
    parser.add_argument("--remote-timeout-ms", type=int, default=60000)
    parser.add_argument("--capture-max-samples", type=int, default=1500)
    parser.add_argument("--capture-frame-stride", type=int, default=10)
    parser.add_argument("--capture-max-frames", type=int, default=200)
    parser.add_argument("--capture-video", action="store_true")
    return parser


def initial_result(args):
    return {"schema": SCHEMA, "status": "starting", "environment": ENVIRONMENT, "embodiment": EMBODIMENT,
            "scope": "one-official-policy-episode-observation-not-strict-manipulation-acceptance",
            "requestedPhysicsDevice": args.device, "requestedSeed": args.seed,
            "numEnvironments": 1, "numEpisodes": 1, "metricsReturned": False,
            "physicalDemoAccepted": False, "terminalStateObserved": False,
            "extraEnvironmentSteps": 0, "extraEnvironmentResets": 0,
            "metricBoundary": "Official task/proximity metrics are not strict contact/grasp/carry/place/release proof",
            "captureBoundary": "Last observation is pre-step, not terminal-before-autoreset",
            "cleanup": {"remoteClientClosed": False, "environmentCloseRequested": False,
                        "environmentClosed": False, "kitCloseRequested": False}}


def main():
    args = argument_parser().parse_args()
    if not Path("/.dockerenv").exists():
        raise RuntimeError("Run this baseline only inside the pinned Arena Docker container")
    output = Path(args.output_dir)
    if not output.is_absolute():
        raise ValueError("output-dir must be an explicit absolute artifact directory")
    output.mkdir(parents=True, exist_ok=True)
    if any(output.iterdir()):
        raise ValueError("output-dir must be new/empty; existing runs are never overwritten")
    # Also flush explicitly: this covers callers that forgot docker -e PYTHONUNBUFFERED=1.
    sys.stdout.reconfigure(line_buffering=True, write_through=True)
    sys.stderr.reconfigure(line_buffering=True, write_through=True)
    result = initial_result(args)
    write_result(output, result)
    app = None
    try:
        from isaaclab_arena.cli.isaaclab_arena_cli import get_isaaclab_arena_cli_parser
        from isaaclab_arena.utils.isaaclab_utils.simulation_app import get_app_launcher

        arena_args, _ = get_isaaclab_arena_cli_parser().parse_known_args(public_arguments(args))
        app = get_app_launcher(arena_args).app
        run_baseline(args, output, result)
    except Exception as exc:
        result.update({"status": "failed", "errorType": type(exc).__name__, "physicalDemoAccepted": False})
        write_result(output, result)
        traceback.print_exc()
        raise
    finally:
        if app is not None:
            result["cleanup"]["kitCloseRequested"] = True
            write_result(output, result)
            sys.stdout.flush()
            sys.stderr.flush()
            app.close()  # May exit(0); JSON, not process exit status, defines the recorded outcome.


if __name__ == "__main__":
    main()
