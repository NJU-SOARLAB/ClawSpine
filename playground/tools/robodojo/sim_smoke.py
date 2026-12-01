"""Container-only bounded RoboDojo task/robot/camera/action smoke (unscored)."""
import argparse
import hashlib
import json
from pathlib import Path
import sys
import time
import traceback
from smoke_recording import FrameRecorder

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--source", type=Path, default=Path("/robodojo"))
parser.add_argument("--output", type=Path, default=Path("/output"))
parser.add_argument("--policy-port", type=int, required=True)
parser.add_argument("--steps", type=int, default=10)
parser.add_argument("--record-video", action="store_true", help="Save every real RGB frame for host video encoding")
from isaaclab.app import AppLauncher
AppLauncher.add_app_launcher_args(parser)
args = parser.parse_args()
if not 1 <= args.steps <= 100:
    parser.error("The development smoke allows 1–100 control calls")
args.output.mkdir(parents=True, exist_ok=True)
report_path = args.output / "sim-smoke.json"
if report_path.exists():
    parser.error("Use a new output directory")
report = {"scope": "unscored-upstream-simulator-integration-smoke", "passed": False,
          "task": "stack_bowls", "layout": "stack_bowls_0.json", "embodiment": "dual_x5",
          "nativeDshTested": False, "g1Tested": False, "taskSuccess": None,
          "sceneReady": False, "policy": "measured-joint-hold", "controlCalls": 0,
          "plannerEnabled": False, "requestedControlCalls": args.steps,
          "video": {"requested": args.record_video, "captured": False}}
began = time.monotonic()
app = env = None
try:
    app = AppLauncher(args).app
    # Kit loads other packages named `utils`. Bind this upstream namespace to
    # RoboDojo's actual source directory before importing its task modules.
    import importlib.machinery
    import importlib.util
    spec = importlib.machinery.ModuleSpec("utils", loader=None, is_package=True)
    spec.submodule_search_locations = [str(args.source / "utils")]
    sys.modules["utils"] = importlib.util.module_from_spec(spec)
    import numpy as np
    from PIL import Image
    from omegaconf import OmegaConf
    from utils.load_file import load_yaml
    from utils.pipeline_utils import process_config, process_randomization
    from src.eval_client.eval_env import create_eval_env
    import isaaclab
    report["isaaclabModule"] = isaaclab.__file__
    root = args.source
    settings = load_yaml(root / "env_cfg/arx_x5.yml")
    settings.update(task_name="stack_bowls", num_envs=1, policy_name="demo_policy", eval_batch=False,
                    additional_info="clawspine-smoke", seed=0, eval_num=1, physx_monitor_enabled=False)
    configs = {key: load_yaml(root / "env_cfg" / key / (settings["config"][key] + ".yml"))
               for key in ("sim", "scene", "camera", "robot")}
    configs.update(task_env=load_yaml(root / "task/RoboDojo/config/stack_bowls.yml"), eval_cfg=settings,
                   deploy_cfg={"policy_name": "demo_policy", "host": "127.0.0.1", "port": args.policy_port,
                               "policy_server_url": f"ws://127.0.0.1:{args.policy_port}"})
    cfg = OmegaConf.create(configs)
    cfg, _ = process_config(process_randomization(cfg), task_name="stack_bowls")
    cfg.sim.scene.num_envs = 1
    cfg.sim.seed = [0]
    cfg.camera.default_frequency = settings["observation"]["collect_freq"]
    # An upstream-supported joint-only setting for this bounded hold probe.
    # Full EE-policy evaluation keeps the native CuRobo planners enabled.
    for robot in cfg.robot.robots:
        robot.need_planner = False
    (args.output / "resolved-config.json").write_text(json.dumps(OmegaConf.to_container(cfg), indent=2))
    env = create_eval_env(cfg, app)
    seeds = env.seed_manager.get_seeds(max_count=1)
    if seeds != [0]:
        raise RuntimeError(f"Expected first official layout; got {seeds}")
    env.reset(seed=seeds)
    # Follow EvalEnv.run_eval's initialization; empty reward checks otherwise
    # make is_episode_end() terminate immediately on the first action.
    env.run_reward()
    if hasattr(env, "get_score"):
        env.get_score()
    report["sceneReady"] = True
    initial = env.get_obs()
    report["instruction"] = str(initial["instruction"])
    def capture(obs, label):
        cameras = {}
        for name, value in obs["vision"].items():
            pixels = np.asarray(value["color"])
            if pixels.ndim != 3 or pixels.shape[2] != 3 or pixels.size == 0 or pixels.std() == 0:
                raise RuntimeError(f"Missing/constant RGB image: {name}")
            Image.fromarray(pixels.astype(np.uint8)).save(args.output / f"{label}-{name}.png")
            cameras[name] = {"shape": list(pixels.shape), "sha256": hashlib.sha256(pixels.tobytes()).hexdigest()}
        if set(cameras) != {"cam_head", "cam_left_wrist", "cam_right_wrist"}:
            raise RuntimeError(f"Expected three official cameras; got {list(cameras)}")
        state = {k: np.asarray(v).tolist() for k, v in obs["state"].items()}
        if not all(np.isfinite(np.asarray(v)).all() for v in state.values()):
            raise RuntimeError("Non-finite robot observation")
        return {"cameras": cameras, "state": state}
    report["initial"] = capture(initial, "initial")
    before_time = float(env.sim.sim.current_time)
    recorder = None
    if args.record_video:
        recorder = FrameRecorder(args.output, settings["observation"]["collect_freq"])
        report["video"] = recorder.metadata
        recorder.capture(initial["vision"], before_time)
    env.model_client.call("reset")
    obs = initial
    for _ in range(args.steps):
        if env.is_episode_end():
            raise RuntimeError("Episode ended before the bounded smoke completed")
        env.model_client.call("update_obs", obs)
        actions = env.model_client.call("get_action")
        if len(actions) != 1:
            raise RuntimeError("Hold smoke must return exactly one action")
        before_count = env.take_action_cnt[0]
        env.take_action(actions[0])
        admitted = env.take_action_cnt[0] - before_count
        if admitted != 1:
            raise RuntimeError("Upstream did not execute the submitted control call")
        report["controlCalls"] += admitted
        obs = env.get_obs()
        if recorder is not None:
            recorder.capture(obs["vision"], float(env.sim.sim.current_time))
    report["simulatedSeconds"] = float(env.sim.sim.current_time) - before_time
    report["final"] = capture(obs, "final")
    expected_seconds = args.steps / settings["observation"]["collect_freq"]
    if not np.isclose(report["simulatedSeconds"], expected_seconds, atol=0.001):
        raise RuntimeError(f"Physics advanced {report['simulatedSeconds']}s; expected {expected_seconds}s")
    if recorder is not None:
        recorder.finish(report["controlCalls"])
    report["passed"] = True
except Exception as error:
    report["error"] = f"{type(error).__name__}: {error}"
    traceback.print_exc()
finally:
    if env is not None:
        try:
            env.model_client.close()
            env.close()
        except Exception as error:
            report["cleanupError"] = str(error)
            report["passed"] = False
    report["wallSeconds"] = time.monotonic() - began
    report_path.write_text(json.dumps(report, indent=2) + "\n")
    print("CLAWSPINE_ROBODOJO_RESULT " + json.dumps({k: v for k, v in report.items() if k not in ("initial", "final")}), flush=True)
    # Kit may exit the interpreter from close(), so persist errors/results first.
    if app is not None:
        app.close()
sys.exit(0 if report["passed"] else 1)
