"""Container-only isolated authoring probe of official X5 GPU planner kernels.

This initializes no Isaac application and dispatches no robot/benchmark actions.
It warms up the actual upstream single and batch planners and solves measured
forward-kinematics targets through the official inverse-kinematics adapter.
"""
import argparse
import importlib.metadata
import json
from pathlib import Path
import time
import traceback

from sim_backend import materialize_planner_configs, atomic_json


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path("/robodojo"))
    parser.add_argument("--output", type=Path, default=Path("/output"))
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    result_path = args.output / "planner-probe.json"
    if result_path.exists():
        parser.error("Preserve previous probe; select new output directory")
    began = time.monotonic()
    report = {"scope": "unscored-isolated-gpu-planner-authoring-probe", "passed": False,
              "simulatorLaunched": False, "robotActions": 0, "taskSuccess": None}
    try:
        import numpy as np
        import torch
        import yaml
        from env.planner_manager.curobo_planner import CuroboPlanner
        paths, report["plannerConfigs"] = materialize_planner_configs(args.source, args.output)
        robot_config = yaml.safe_load((args.source / "Assets/Robots/x5/robot_config.yml").read_text())
        joints = robot_config["arm_joints_name"]
        report["packages"] = {name: importlib.metadata.version(name) for name in
                               ("torch", "warp-lang", "cuda-core", "cuda-bindings", "cuda-pathfinder", "yourdfpy")}
        report["torchCudaBuild"] = torch.version.cuda
        report["cudaAvailable"] = torch.cuda.is_available()
        report["gpu"] = torch.cuda.get_device_name(0)
        planner = CuroboPlanner(robot_origin_pose=[0, 0, 0, 1, 0, 0, 0],
                                active_joints_name=joints, all_joints=joints, dt=0.004,
                                yml_path=paths[str((args.source / "Assets/Robots/x5/curobo.yml").resolve())],
                                table_height=0.74 - 0.765)
        report["singleAndBatchWarmupPassed"] = True
        report["ikChecks"] = []
        # Use ordinary robot configurations, with FK-generated poses rather
        # than scene information or any task-specific oracle goal.
        for q in ([0, 0, 0, 0, 0, 0], [0.1, -0.2, 0.2, 0.0, 0.0, 0.0]):
            state = planner._build_joint_state(np.asarray(q))
            fk = planner.motion_planner.compute_kinematics(state)
            # Public ToolPose container exposes the configured tool frame.
            pose = fk.tool_poses[planner.ee_link]
            target = np.concatenate((pose.position.cpu().numpy().reshape(-1),
                                     pose.quaternion.cpu().numpy().reshape(-1)))
            result = planner.solve_ik_to_joint(np.asarray(q), target, real_robot_pose=np.asarray([0, 0, 0, 1, 0, 0, 0]))
            record = {"startJoints": q, "targetPose": target.tolist(), "status": result["status"]}
            if result["status"] == "Success":
                record["solution"] = np.asarray(result["joint_value"]).tolist()
            report["ikChecks"].append(record)
            if result["status"] != "Success":
                raise RuntimeError("Official X5 IK failed an FK-generated pose")
        torch.cuda.synchronize()
        report["peakCudaMemoryBytes"] = torch.cuda.max_memory_allocated()
        report["passed"] = True
    except Exception as error:
        report["error"] = f"{type(error).__name__}: {error}"
        traceback.print_exc()
    finally:
        report["wallSeconds"] = time.monotonic() - began
        atomic_json(result_path, report)
        print(json.dumps(report, indent=2), flush=True)
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
