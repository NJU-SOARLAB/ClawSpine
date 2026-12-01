# sonic_isaac — NVIDIA GEAR SONIC as the G1 low-level controller

This tool replaces the LeggedLab RL locomotion policy with **NVIDIA GEAR SONIC**
as the G1's low-level whole-body controller, while keeping Isaac Sim as the
physics engine and keeping ClawSpine's ROS contract unchanged.

## Why this shape

SONIC is a behaviour foundation model, not a velocity controller. Its shipped
C++ deployment owns the encoder/decoder ONNX inference, the kinematic planner
that turns a target velocity into a reference motion, the 50 Hz PD loop, and the
joint limits. Reimplementing any of that in Python would be a different
controller with the same name.

So the deployment binary stays authoritative, and Isaac Sim is put behind the
same `unitree_hg` DDS contract SONIC already speaks to MuJoCo and to the real
robot:

```
ClawSpine (platform-g1)
  │  ControlPolicy/upper_body_pose   (ROS 2, msgpack ControlGoalMsg)
  ▼
SONIC C++ deploy  ──rt/lowcmd──▶  sonic_isaac runner  ──joint efforts──▶  Isaac Sim
                  ◀──rt/lowstate──                   ◀──articulation state──
                                          │
                                          └── /g1/joint_states, /g1/imu,
                                              /odin1/odometry, /g1/battery
                                              ──▶ ClawSpine sensors
```

`/g1/cmd_vel` is not used on this path. ClawSpine publishes base velocity as
`navigate_cmd` inside SONIC's `ControlGoalMsg`; see
`packages/platform-g1/src/sonic/`.

## Layout

| File | Role |
|---|---|
| `sonic_isaac/dds_bridge.py` | Pure `unitree_hg` mapping: motor order, PD law, staleness gate, `LowState` packing. No Isaac/ROS/DDS imports. |
| `sonic_isaac/isaac_runner.py` | Isaac Sim runner. Owns DDS, ROS 2 and the physics loop. |
| `test/test_dds_bridge.py` | Unit coverage for the mapping, run by the Playground's `pnpm test:python`. |

The split is deliberate: every place a silent error would be catastrophic — a
motor index that lands on the wrong limb, a PD sign, a stale command that keeps
driving — lives in the pure module and is unit-tested without a GPU.

## Fail-safe behaviour

- Until SONIC's first `rt/lowcmd`, and again once commands are older than
  `--command-timeout-s` (default 100 ms, five missed 50 Hz periods), the runner
  applies **zero** joint effort. It never holds the last torque.
- A malformed `LowCmd` is dropped rather than partially applied; the gate then
  goes stale on its own.
- Every Isaac actuator is forced to `stiffness = damping = 0` so SONIC's PD loop
  is the only position controller in the chain.
- Torques are clipped to the articulation's effort limits. If a given Isaac Lab
  release does not expose them, the runner prints a warning and clamps at
  `--effort-limit-nm` instead of running unbounded.

## Prerequisites

1. **SONIC checkpoints** — `gear_sonic_deploy/policy/release/` must contain
   `model_encoder.onnx`, `model_decoder.onnx` and `observation_config.yaml`
   (downloaded from `nvidia/GEAR-SONIC` on Hugging Face).
2. **SONIC deploy built with ROS 2 support** so the `ControlPolicy/upper_body_pose`
   input handler exists. Support is not a build flag: it is auto-detected by
   `src/g1/g1_deploy_onnx_ref/cmake/ROS2.cmake`, which returns early unless
   `find_package(rclcpp)` and `std_msgs` succeed. So ROS 2 has to be on the CMake
   prefix path **at configure time**:

   ```bash
   cd gear_sonic_deploy
   source /opt/ros/humble/setup.bash     # before `just build`, not after
   just build                            # writes target/release/g1_deploy_onnx_ref
   ```

   `scripts/install_deps.sh` provisions `just`/`clang`;
   `scripts/install_ros2_humble.sh` provisions ROS 2 if the host has none. Verify
   the result on the binary rather than on the source tree — the topic literal is
   only linked in when the handler compiles:

   ```bash
   grep -qa ControlPolicy/upper_body_pose target/release/g1_deploy_onnx_ref \
     && echo "ROS 2 input present"
   ```

   Without it SONIC has no ROS 2 interface and ClawSpine's goals reach nothing.
3. **Kinematic planner data** — `gear_sonic_deploy/planner/target_vel/` must be
   present (`V2/planner_sonic.onnx`, ~740 MB, is `deploy.sh`'s default). SONIC's
   ROS 2 mode always drives through the planner.
4. **`unitree_sdk2py` in the *Isaac* interpreter** — the runner opens DDS from
   inside Isaac's Python, so installing it into the system `python3` does not
   help. It is **not on PyPI**, and its `cyclonedds` dependency will not build
   without an existing CycloneDDS install, so `pip install unitree_sdk2py` fails
   with `Could not locate cyclonedds`. Build the C library first, then install
   from source into the env the launcher uses (`--conda-env claw`):

   ```bash
   export CYCLONEDDS_HOME="$HOME/.local/opt/cyclonedds"
   git clone --depth 1 -b releases/0.10.x https://github.com/eclipse-cyclonedds/cyclonedds
   cmake -S cyclonedds -B cyclonedds/build -DCMAKE_INSTALL_PREFIX="$CYCLONEDDS_HOME" \
     -DBUILD_EXAMPLES=OFF -DBUILD_IDLC=ON
   cmake --build cyclonedds/build --target install -j8

   git clone --depth 1 https://github.com/unitreerobotics/unitree_sdk2_python
   conda activate claw
   CMAKE_PREFIX_PATH="$CYCLONEDDS_HOME:$CMAKE_PREFIX_PATH" pip install ./unitree_sdk2_python
   ```

   **Re-pin numpy afterwards.** `unitree_sdk2py` pulls an unconstrained numpy,
   while `isaacsim-kernel` requires `numpy==1.26.0` and `isaaclab` requires
   `numpy<2`; leaving numpy 2.x in place breaks Isaac's compiled extensions:

   ```bash
   conda activate claw && pip install "numpy==1.26.0" && pip check | grep -i numpy
   ```
5. **Isaac Sim / Isaac Lab** with LeggedLab importable (the runner reuses
   LeggedLab's `G1_CFG` 29-DoF articulation so the asset matches the previously
   validated Isaac path).

`pnpm validate:isaac -- --controller sonic --preflight-only` checks all five and
names the first one missing, so run it before starting any process.

## Running

```bash
# Terminal 1 — Isaac Sim physics behind the Unitree DDS contract
cd ClawSpinePlayground
PYTHONPATH=tools/sonic_isaac \
  <isaac-python> -m sonic_isaac.isaac_runner --headless --dds-interface lo

# Terminal 2 — the SONIC controller itself
cd ~/develop/GR00T-WholeBodyControl/gear_sonic_deploy
source /opt/ros/humble/setup.bash
bash deploy.sh sim --input-type ros2

# Terminal 3 — ClawSpine, with the SONIC controller selected
cd ClawSpine
pnpm validate:isaac -- --controller sonic --dry-run   # inspect gates first
```

`--input-type ros2` binds the ROS 2 handler at startup, which is what the
validation run expects. `--input-type manager` also works and lets you switch
interfaces at runtime with `Shift+4`, but then the active input depends on a
keystroke rather than on the command line. In the SONIC terminal `]` starts
control and `O` is the emergency stop; `O` works from any interface.

## Verification status

The pure mapping is covered by unit tests. Verified on this host (2026-08-20):

- `unitree_sdk2py` 1.0.1 on CycloneDDS 0.10.2 imports the `unitree_hg` `LowCmd_`
  / `LowState_` IDL inside the `claw` Isaac environment, with numpy re-pinned to
  1.26.0 so `isaacsim` and `isaaclab` still import.
- Isaac Sim boots the LeggedLab `g1_flat` G1 and publishes all seven ClawSpine
  sensor topics; `ros_probe publishers --controller sonic --expect-count 0`
  confirms no `ControlPolicy/upper_body_pose` publisher exists before the
  watchdog claims authority.

The runner has **not** been executed end to end, because SONIC's own C++ binary
is not built on this host: `just build` needs TensorRT, the onnxruntime C++ SDK
and msgpack, and TensorRT is absent. Outstanding acceptance steps:

1. Build `target/release/g1_deploy_onnx_ref` with ROS 2 on the CMake prefix path
   and confirm the topic literal is linked in (see Prerequisites step 2).
2. Confirm `build_motor_index_map` resolves all 29 motors against the real
   Isaac articulation joint list (it raises rather than guessing, so a mismatch
   fails loudly at startup).
3. Confirm SONIC reaches a stable stand in Isaac before any velocity command.
4. Confirm a ClawSpine `walk` tool produces base motion, and that releasing the
   watchdog lease brings the robot back to a zero-velocity stand.
5. Only after 1–4 pass, consider `--enable-actuation` on hardware.
