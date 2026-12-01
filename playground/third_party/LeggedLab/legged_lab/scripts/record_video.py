# Record video of G1 walking using Omni Replicator.
import argparse
import os
import torch
from isaaclab.app import AppLauncher
from rsl_rl.runners import OnPolicyRunner
from legged_lab.utils import task_registry
import legged_lab.utils.cli_args as cli_args

parser = argparse.ArgumentParser()
parser.add_argument("--task", type=str, default="g1_flat")
parser.add_argument("--num_envs", type=int, default=1)
parser.add_argument("--seed", type=int, default=None)
parser.add_argument("--vx", type=float, default=0.3)
parser.add_argument("--duration", type=float, default=10.0)
parser.add_argument("--output", type=str, default="/tmp/g1_walk.mp4")
cli_args.add_rsl_rl_args(parser)
AppLauncher.add_app_launcher_args(parser)
args_cli, _ = parser.parse_known_args()
args_cli.enable_cameras = True  # required for offscreen rendering

app_launcher = AppLauncher(args_cli)
simulation_app = app_launcher.app

import numpy as np
from isaaclab_tasks.utils import get_checkpoint_path
from legged_lab.envs import *  # noqa
from legged_lab.utils.cli_args import update_rsl_rl_cfg

# Replicator & USD imports (only available after SimulationApp)
import omni.replicator.core as rep
from pxr import Gf, UsdGeom
import omni.usd


def main():
    env_cfg, agent_cfg = task_registry.get_cfgs(args_cli.task)
    env_cfg.noise.add_noise = False
    env_cfg.domain_rand.events.push_robot = None
    env_cfg.scene.max_episode_length_s = 1000.0
    env_cfg.scene.num_envs = 1
    env_cfg.scene.terrain_generator = None
    env_cfg.scene.terrain_type = "plane"
    env_cfg.commands.ranges.lin_vel_x = (args_cli.vx, args_cli.vx)
    env_cfg.commands.ranges.lin_vel_y = (0.0, 0.0)
    env_cfg.commands.ranges.ang_vel_z = (0.0, 0.0)
    env_cfg.commands.ranges.heading = (0.0, 0.0)

    agent_cfg = update_rsl_rl_cfg(agent_cfg, args_cli)
    env_cfg.scene.seed = agent_cfg.seed
    env_class = task_registry.get_task_class(args_cli.task)
    env = env_class(env_cfg, args_cli.headless)

    log_root_path = os.path.abspath(os.path.join("logs", agent_cfg.experiment_name))
    resume_path = get_checkpoint_path(log_root_path, agent_cfg.load_run, agent_cfg.load_checkpoint)
    print(f"[INFO] Checkpoint: {resume_path}")
    runner = OnPolicyRunner(env, agent_cfg.to_dict(), log_dir=os.path.dirname(resume_path), device=agent_cfg.device)
    runner.load(resume_path, load_optimizer=False)
    policy = runner.get_inference_policy(device=env.device)

    # --- Create camera via USD ---
    stage = omni.usd.get_context().get_stage()
    cam_path = "/World/RecordCam"
    cam_prim = stage.DefinePrim(cam_path, "Camera")
    cam_geom = UsdGeom.Camera(cam_prim)
    cam_geom.GetFocalLengthAttr().Set(24.0)
    cam_geom.GetHorizontalApertureAttr().Set(20.955)

    def set_cam_pose(eye, target):
        """Set camera transform to look from eye at target."""
        forward = Gf.Vec3d(target[0] - eye[0], target[1] - eye[1], target[2] - eye[2])
        forward_n = forward.GetNormalized()
        world_up = Gf.Vec3d(0, 0, 1)
        right = Gf.Cross(forward_n, world_up).GetNormalized()
        up = Gf.Cross(right, forward_n).GetNormalized()
        # USD Camera looks along -Z in local space
        mat = Gf.Matrix4d()
        mat.SetRow(0, Gf.Vec4d(right[0], right[1], right[2], 0))
        mat.SetRow(1, Gf.Vec4d(up[0], up[1], up[2], 0))
        mat.SetRow(2, Gf.Vec4d(-forward_n[0], -forward_n[1], -forward_n[2], 0))
        mat.SetRow(3, Gf.Vec4d(eye[0], eye[1], eye[2], 1))
        xform = UsdGeom.Xformable(cam_prim)
        xform.ClearXformOpOrder()
        xform.AddTransformOp().Set(mat)

    set_cam_pose((2.5, -2.5, 1.5), (0.0, 0.0, 0.5))

    # Create render product + annotator
    rp = rep.create.render_product(cam_path, (1280, 720))
    rgb_annot = rep.AnnotatorRegistry.get_annotator("rgb")
    rgb_annot.attach([rp])

    # Warm up renderer
    for _ in range(5):
        simulation_app.update()

    obs, _ = env.get_observations()
    step_dt = env.step_dt
    total_steps = int(args_cli.duration / step_dt)
    frames = []
    grab_every = 2

    print(f"[INFO] Recording {args_cli.duration}s ({total_steps} steps)...")

    for step in range(total_steps):
        env.command_generator.command[:, 0] = args_cli.vx
        env.command_generator.command[:, 1] = 0.0
        env.command_generator.command[:, 2] = 0.0

        with torch.inference_mode():
            actions = policy(obs)
            obs, _, _, _ = env.step(actions)

        # Track robot
        root_pos = env.robot.data.root_pos_w[0].cpu().numpy()
        eye = (float(root_pos[0]) + 2.5, float(root_pos[1]) - 2.5, float(root_pos[2]) + 1.5)
        target = (float(root_pos[0]), float(root_pos[1]), float(root_pos[2]) + 0.4)
        set_cam_pose(eye, target)

        if step % grab_every == 0:
            simulation_app.update()
            try:
                data = rgb_annot.get_data()
                if isinstance(data, dict):
                    arr = data.get("data", data.get("rgba", None))
                else:
                    arr = data
                if arr is not None:
                    arr = np.array(arr)
                    if arr.ndim == 3 and arr.shape[2] >= 3:
                        frames.append(arr[:, :, :3].copy())
            except Exception as e:
                if step < 10:
                    print(f"[WARN] Frame grab failed: {e}")

        if step % 100 == 0:
            print(f"  Step {step}/{total_steps}, z={root_pos[2]:.3f}, frames={len(frames)}")

    # Write video
    if len(frames) > 0:
        import cv2
        h, w = frames[0].shape[:2]
        fps = 1.0 / (step_dt * grab_every)
        tmp_path = args_cli.output.replace(".mp4", "_raw.mp4")
        writer = cv2.VideoWriter(tmp_path, cv2.VideoWriter_fourcc(*"mp4v"), fps, (w, h))
        for f in frames:
            writer.write(cv2.cvtColor(f, cv2.COLOR_RGB2BGR))
        writer.release()
        os.system(f'ffmpeg -y -i {tmp_path} -c:v libx264 -preset fast -crf 23 -pix_fmt yuv420p {args_cli.output} 2>/dev/null')
        if os.path.exists(args_cli.output):
            os.remove(tmp_path)
            print(f"[INFO] Video saved: {args_cli.output} ({len(frames)} frames, {w}x{h})")
        else:
            print(f"[WARN] ffmpeg failed, raw video at: {tmp_path}")
    else:
        print("[WARN] No frames captured!")


if __name__ == "__main__":
    main()
    simulation_app.close()
