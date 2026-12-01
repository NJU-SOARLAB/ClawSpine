# LeggedLab - ClawSpine ROS 2 Integration

## Project Context
LeggedLab is a legged robot RL training framework built on IsaacLab (v0.40.11) + IsaacSim 5.1.0.
We use it to train G1 humanoid walking policies and play them back with ROS 2 bridge.

## Key Files
- `legged_lab/scripts/play_ros.py` — Play script with ROS 2 bridge (our custom file)
- `legged_lab/utils/env_utils/scene.py` — Scene config (InteractiveSceneCfg subclass)
- `legged_lab/envs/base/base_env.py` — Base environment class
- `legged_lab/envs/base/base_env_config.py` — Base config (BaseSceneCfg)
- `legged_lab/envs/g1/g1_config.py` — G1 robot config
- `legged_lab/assets/unitree/unitree.py` — G1 asset definition (G1_CFG)

## Environment
- conda env: `claw` (Python 3.11)
- IsaacLab: `~/source/IsaacLab/` (v0.40.11)
- IsaacSim: 5.1.0
- GPU: NVIDIA RTX5880-Ada-48Q (vGPU 48GB)

## Current Task
Add RGBD camera support to `play_ros.py` for the G1 robot.

### Problem
IsaacLab Camera sensor requires `--enable_cameras` flag AND must be registered in the
InteractiveScene during scene creation (via SceneCfg). Creating Camera after env creation
fails with "Camera could not be initialized".

The carb setting `/isaaclab/cameras_enabled` must be true, and the Camera must be part of
the InteractiveScene's sensor initialization pipeline.

### What We Need
1. Camera mounted on G1's torso_link (head position), publishing to ROS 2 topics
2. 640x480 RGB + depth at ~10 Hz
3. Must work with `--enable_cameras` flag (non-headless mode is fine)
4. Camera data accessible in the play loop to publish via ROS 2

### Constraints
- Don't modify LeggedLab core files (scene.py, base_env.py) if possible
- play_ros.py is our custom file, free to modify
- G1 robot prim is at `{ENV_REGEX_NS}/Robot`, torso is `torso_link`
- Single env (num_envs=1) for ROS 2 playback
