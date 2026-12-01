"""Container-only RoboDojo simulator for native DSH robot actions.

The official task, layout loader, robot controller and reward evaluator are used
unchanged. HTTP threads enqueue robot targets; only this main thread touches Kit.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import importlib.machinery
import importlib.util
import io
import json
from pathlib import Path
import signal
import sys
import time
import traceback

from backend_protocol import EpisodeController, start_http
from smoke_recording import FrameRecorder


def select_layout(source, task, seed, layout):
    """Map a filename suffix to the upstream sorted ordinal (not necessarily equal)."""
    if not task or any(c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_" for c in task):
        raise ValueError("Invalid task configuration name")
    if seed < 0 or layout < 0:
        raise ValueError("Seed and layout must be nonnegative")
    task_config = source / "task/RoboDojo/config" / f"{task}.yml"
    task_module = source / "task/RoboDojo/tasks" / f"{task}.py"
    if not task_config.is_file() or not task_module.is_file():
        raise ValueError(f"Unknown upstream task configuration: {task}")
    directory = source / "Assets/Eval_Layout/RoboDojo/arx_x5" / str(seed)
    layouts = sorted((p for p in directory.glob(f"{task}_*.json")
                      if p.stem[len(task)+1:].isdigit()), key=lambda p: int(p.stem.rsplit("_", 1)[1]))
    requested = directory / f"{task}_{layout}.json"
    if requested not in layouts:
        raise ValueError(f"Official layout unavailable: {requested}")
    return requested, layouts.index(requested)


def atomic_json(path, value):
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")
    temporary.replace(path)


def materialize_planner_configs(source, output):
    """Apply upstream's asset-root substitution into a private run directory.

    Upstream installation normally writes `curobo.yml` beside each downloaded
    `curobo_tmp.yml`. Keep the verified shared asset tree read-only: only the
    config-file path passed into CuroboPlanner is redirected to this equivalent
    per-run expansion. URDFs and meshes still resolve to the pinned source tree.
    """
    source = source.resolve()
    directory = output / "planner-configs"
    directory.mkdir(exist_ok=False)
    mapping, manifest = {}, []
    for template in sorted((source / "Assets/Robots").rglob("curobo_tmp.yml")):
        relative = template.relative_to(source / "Assets/Robots")
        resolved = directory / relative.parent / "curobo.yml"
        resolved.parent.mkdir(parents=True, exist_ok=True)
        original = template.read_bytes()
        expanded = original.decode().replace("${ASSETS_PATH}", str(source)).replace("$ASSETS_PATH", str(source))
        resolved.write_text(expanded)
        expected = template.with_name("curobo.yml").resolve()
        mapping[str(expected)] = str(resolved.resolve())
        manifest.append({"template": str(template.relative_to(source)),
                         "templateSha256": hashlib.sha256(original).hexdigest(),
                         "upstreamExpectedPath": str(expected), "resolvedPath": str(resolved.resolve()),
                         "resolvedSha256": hashlib.sha256(expanded.encode()).hexdigest(), "assetRoot": str(source)})
    if not mapping:
        raise RuntimeError("Pinned robot planner config templates are missing")
    atomic_json(output / "planner-config-manifest.json", {"operation": "upstream ASSETS_PATH substitution", "files": manifest})
    return mapping, manifest


def public_observation(obs):
    import numpy as np
    from PIL import Image

    allowed = {f"{side}_{key}" for side in ("left", "right")
               for key in ("arm_joint_state", "ee_joint_state", "ee_pose", "tcp_pose", "delta_ee_pose")}
    state = {k: np.asarray(v).tolist() for k, v in obs["state"].items() if k in allowed}
    if not state or not all(np.isfinite(np.asarray(v)).all() for v in state.values()):
        raise RuntimeError("Nonfinite or missing robot state")
    captured_at = int(time.time() * 1000)
    images = []
    for name, value in obs["vision"].items():
        pixels = np.asarray(value["color"])
        if pixels.ndim != 3 or pixels.shape[2] != 3 or not pixels.size or not np.isfinite(pixels).all():
            raise RuntimeError(f"Invalid RGB observation: {name}")
        stream = io.BytesIO()
        Image.fromarray(pixels.astype(np.uint8)).save(stream, format="PNG")
        images.append({"camera": name, "mimeType": "image/png", "data": base64.b64encode(stream.getvalue()).decode(),
                       "width": int(pixels.shape[1]), "height": int(pixels.shape[0]), "capturedAtMs": captured_at})
    return {"schema": "clawspine.robodojo.observation.v1", "embodiment": "dual_x5",
            "instruction": str(obs["instruction"]), "state": state, "images": images, "capturedAtMs": captured_at}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("/robodojo"))
    parser.add_argument("--output", type=Path, default=Path("/output"))
    parser.add_argument("--task", default="stack_bowls")
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--layout", type=int, default=0)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    parser.add_argument("--admin-token-file", type=Path, required=True)
    parser.add_argument("--policy-port", type=int, required=True)
    parser.add_argument("--joint-only", action="store_true", help="Explicitly disable native CuRobo EE support")
    parser.add_argument("--record-video", action="store_true")
    parser.add_argument("--max-control-calls", type=int, help="Optional outer execution budget; official task limit remains unchanged")
    parser.add_argument("--max-wall-seconds", type=float, default=1800, help="Outer wall budget after scene readiness")
    parser.add_argument("--max-chunk", type=int, default=250)
    from isaaclab.app import AppLauncher
    AppLauncher.add_app_launcher_args(parser)
    args = parser.parse_args()
    if args.max_wall_seconds <= 0 or args.max_chunk < 1 or (args.max_control_calls is not None and args.max_control_calls < 1):
        parser.error("Budgets and chunk size must be positive")
    args.output.mkdir(parents=True, exist_ok=True)
    result_path = args.output / "result.json"
    if result_path.exists():
        parser.error("Existing episode result must be preserved; use a new output directory")
    controller = EpisodeController(ee_enabled=not args.joint_only, max_chunk=args.max_chunk)
    server = start_http(controller, "127.0.0.1", args.port,
                        args.token_file.read_text().strip(), args.admin_token_file.read_text().strip())
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: (controller.stop("process-signal"), controller.finish_requested.set()))
    began = time.monotonic()
    ready_at = None
    app = env = recorder = None
    completed_calls = 0
    sim_start = 0.0
    report = {"schema": "clawspine.robodojo.episode.v1", "task": args.task, "seed": args.seed,
              "layout": args.layout, "embodiment": "dual_x5", "sceneReady": False,
              "taskSuccess": None, "score": None, "finalized": False,
              "controller": "native DSH actions through authenticated robot transport",
              "plannerEnabled": not args.joint_only, "controlCalls": 0,
              "maxControlCalls": args.max_control_calls, "maxWallSeconds": args.max_wall_seconds,
              "video": {"requested": args.record_video, "captured": False}}
    try:
        layout_path, ordinal = select_layout(args.source, args.task, args.seed, args.layout)
        report.update(layoutPath=str(layout_path.relative_to(args.source)),
                      layoutSha256=hashlib.sha256(layout_path.read_bytes()).hexdigest(), layoutOrdinal=ordinal)
        app = AppLauncher(args).app
        # Isaac Kit also imports a top-level `utils`; bind the pinned namespace.
        spec = importlib.machinery.ModuleSpec("utils", loader=None, is_package=True)
        spec.submodule_search_locations = [str(args.source / "utils")]
        sys.modules["utils"] = importlib.util.module_from_spec(spec)
        import numpy as np
        from omegaconf import OmegaConf
        from utils.load_file import load_yaml
        from utils.pipeline_utils import process_config, process_randomization
        from src.eval_client.eval_env import create_eval_env
        from env.robot_manager.robot_manager import RobotManager

        settings = load_yaml(args.source / "env_cfg/arx_x5.yml")
        settings.update(task_name=args.task, num_envs=1, policy_name="dsh_native", eval_batch=False,
                        additional_info="clawspine-dsh", seed=args.seed, eval_num=1, physx_monitor_enabled=False)
        configs = {key: load_yaml(args.source / "env_cfg" / key / (settings["config"][key] + ".yml"))
                   for key in ("sim", "scene", "camera", "robot")}
        configs.update(task_env=load_yaml(args.source / "task/RoboDojo/config" / f"{args.task}.yml"), eval_cfg=settings,
                       deploy_cfg={"policy_name": "dsh_native", "host": "127.0.0.1", "port": args.policy_port,
                                   "policy_server_url": f"ws://127.0.0.1:{args.policy_port}"})
        cfg = OmegaConf.create(configs)
        cfg, _ = process_config(process_randomization(cfg), task_name=args.task)
        cfg.sim.scene.num_envs = 1
        cfg.sim.seed = [ordinal]
        cfg.camera.default_frequency = settings["observation"]["collect_freq"]
        if args.joint_only:
            # Support/opponent arms require their official planner, even when
            # the controlled dual_x5 arms use the joint-only development mode.
            for robot in cfg.robot.robots:
                if robot.get("type", "target") == "target":
                    robot.need_planner = False
        atomic_json(args.output / "resolved-config.json", OmegaConf.to_container(cfg))
        planner_paths, report["plannerConfigs"] = materialize_planner_configs(args.source, args.output)
        original_setup_planner = RobotManager._setup_planner

        def setup_planner_from_private_config(manager, robot):
            expected = str(Path(robot.curobo_yml_path).resolve())
            if expected not in planner_paths:
                raise RuntimeError(f"No pinned CuRobo template for robot {robot.robot_name}")
            robot.curobo_yml_path = planner_paths[expected]
            return original_setup_planner(manager, robot)

        RobotManager._setup_planner = setup_planner_from_private_config
        try:
            env = create_eval_env(cfg, app)
        finally:
            RobotManager._setup_planner = original_setup_planner
        actual = Path(env.seed_manager.seed_info[ordinal]["scene_layout"]).resolve()
        if actual != layout_path.resolve():
            raise RuntimeError("Selected layout differs from upstream SeedManager mapping")
        env.reset(seed=[ordinal])
        env.run_reward()
        if hasattr(env, "get_score"):
            env.get_score()
        # Preserve EvalEnv.run_eval's scripted support-arm initialization.
        if getattr(env, "interact", False) and hasattr(env, "query_support_arm_traj"):
            env.query_support_arm_traj(env_idx=0)
        obs = env.get_obs()
        report["instruction"] = str(obs["instruction"])
        report["officialStepLimit"] = int(env.step_lim)
        sim_start = float(env.sim.sim.current_time)
        if args.record_video:
            recorder = FrameRecorder(args.output, settings["observation"]["collect_freq"])
            report["video"] = recorder.metadata
            recorder.capture(obs["vision"], sim_start)
        controller.publish(public_observation(obs), 0, 0.0, ended=bool(env.is_episode_end()))
        ready_at = time.monotonic()
        report["sceneReady"] = True
        atomic_json(args.output / "ready.json", {**controller.state(), "instruction": report["instruction"]})
        print("CLAWSPINE_ROBODOJO_READY " + json.dumps({"port": args.port, "task": args.task, "embodiment": "dual_x5"}), flush=True)
        ik_results = []
        original_solve_ik = env.robot_manager.solve_ik

        def measured_solve_ik(*positional, **keywords):
            result = original_solve_ik(*positional, **keywords)
            robot = keywords.get("robot")
            ik_results.append({"arm": getattr(robot, "arm_name", "unknown"), "status": str(result["status"])})
            return result

        env.robot_manager.solve_ik = measured_solve_ik
        with (args.output / "action-receipts.jsonl").open("x") as receipts:
            while not controller.finish_requested.is_set() and app.is_running():
                if time.monotonic() - ready_at >= args.max_wall_seconds:
                    report["truncated"] = "wall-budget"
                    controller.stop("wall-budget")
                    break
                job = controller.next_job()
                if job is None:
                    continue
                before_count = int(env.take_action_cnt[0])
                before_completed = completed_calls
                before_time = float(env.sim.sim.current_time)
                status, reason = "completed", None
                action_ik = []
                try:
                    for action in job.payload["actions"]:
                        if job.cancel.is_set() or controller.stopped or controller.finish_requested.is_set():
                            status, reason = "cancelled", controller.stop_reason or "request-cancelled"
                            break
                        if env.is_episode_end():
                            status, reason = "cancelled", "episode-ended"
                            break
                        if args.max_control_calls is not None and env.take_action_cnt[0] >= args.max_control_calls:
                            report["truncated"] = "control-budget"
                            controller.stop("control-budget")
                            controller.finish_requested.set()
                            status, reason = "cancelled", "control-budget"
                            break
                        if time.monotonic() - ready_at >= args.max_wall_seconds:
                            report["truncated"] = "wall-budget"
                            controller.stop("wall-budget")
                            controller.finish_requested.set()
                            status, reason = "cancelled", "wall-budget"
                            break
                        count = int(env.take_action_cnt[0])
                        ik_results.clear()
                        env.take_action({key: np.asarray(value, dtype=np.float32) for key, value in action.items()})
                        admitted = int(env.take_action_cnt[0]) - count
                        if admitted != 1:
                            raise RuntimeError("Upstream did not admit exactly one control target")
                        completed_calls += 1
                        action_ik.extend({"controlCall": int(env.take_action_cnt[0]), **r} for r in ik_results)
                        obs = env.get_obs()
                        simulated_time = float(env.sim.sim.current_time)
                        if recorder is not None:
                            recorder.capture(obs["vision"], simulated_time)
                        controller.publish(public_observation(obs), completed_calls, simulated_time - sim_start,
                                           ended=bool(env.is_episode_end()))
                        if any(r["status"] != "Success" for r in ik_results):
                            status, reason = "failed", "inverse-kinematics-failed"
                            break
                except Exception as error:
                    status, reason = "failed", f"{type(error).__name__}: {error}"
                    report["executionError"] = reason
                    controller.stop("execution-error")
                    controller.finish_requested.set()
                    traceback.print_exc()
                with controller.lock:
                    controller.executed = completed_calls
                    controller.simulated_seconds = float(env.sim.sim.current_time) - sim_start
                receipt = controller.complete(job, status=status, reason=reason,
                    executed=completed_calls - before_completed,
                    simulated_seconds=float(env.sim.sim.current_time) - before_time,
                    extra={"admittedControlCalls": int(env.take_action_cnt[0]) - before_count,
                           **({"ikResults": action_ik} if action_ik else {})})
                receipts.write(json.dumps(receipt) + "\n")
                receipts.flush()
    except Exception as error:
        report["error"] = f"{type(error).__name__}: {error}"
        traceback.print_exc()
    finally:
        controller.stop(controller.stop_reason or "backend-exit")
        if env is not None and report["sceneReady"]:
            try:
                # Keep the upstream success rule: all sequential checks plus
                # final checks must pass. Its `success` starts True at reset,
                # so using that flag alone would falsely pass incomplete runs.
                reward = float(env.reward_manager.get_reward(final_check=True)[0])
                success = bool(env.success[0]) and reward > 1 - 1e-3
                scores = env.reward_manager.get_score() if hasattr(env, "get_score") else None
                report.update(taskSuccess=success, score=1.0 if success else (float(scores[0]) / 100.0 if scores is not None else 0.0),
                              officialReward=reward, officialEpisodeEnded=bool(env.end_flag[0]),
                              unstable=bool(0 in env.unstable_envs), controlCalls=completed_calls,
                              admittedControlCalls=int(env.take_action_cnt[0]),
                              simulatedSeconds=float(env.sim.sim.current_time) - sim_start)
                if report["unstable"]:
                    report.update(taskSuccess=None, score=None, excludedReason="upstream-unstable-layout")
                if recorder is not None:
                    recorder.finish(report["controlCalls"])
                env.save_video(0, str(args.output / "official-episode.mp4"), "success" if success else "fail")
            except Exception as error:
                report["evaluationError"] = f"{type(error).__name__}: {error}"
                report["taskSuccess"] = None
        report.update(finalized=True, stopReason=controller.stop_reason, wallSeconds=time.monotonic() - began,
                      episodeWallSeconds=time.monotonic() - ready_at if ready_at is not None else None,
                      transportDrained=controller.state()["drained"])
        with controller.lock:
            report["actionReceipts"] = [job.receipt for job in controller.jobs.values() if job.receipt is not None]
        report["infrastructurePassed"] = report["sceneReady"] and not any(report.get(k) for k in ("error", "executionError", "evaluationError"))
        if not report["infrastructurePassed"]:
            report["observedTaskSuccess"] = report["taskSuccess"]
            report["taskSuccess"] = None
            report["score"] = None
        if env is not None:
            try:
                env.model_client.close()
                env.close()
            except Exception as error:
                report["cleanupError"] = str(error)
                report["infrastructurePassed"] = False
        with controller.lock:
            controller.evaluation = dict(report)
        atomic_json(result_path, report)
        print("CLAWSPINE_ROBODOJO_RESULT " + json.dumps({k: v for k, v in report.items() if k != "video"}), flush=True)
        server.shutdown()
        server.server_close()
        if app is not None:
            app.close()
    return 0 if report["infrastructurePassed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
