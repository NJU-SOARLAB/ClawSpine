# Copyright (c) 2025, ClawSpine Project Developers.
# SPDX-License-Identifier: BSD-3-Clause

"""Play a trained LeggedLab policy with ROS 2 bridge.

Publishes robot state to ROS 2 topics and subscribes to /g1/cmd_vel.
Uses Odin sensor topic names for camera/odometry.
Based on LeggedLab play.py + ClawSpine ROS 2 bridge.

Usage:
    # Set up ROS 2 bridge env vars first:
    BRIDGE_DIR="$CONDA_PREFIX/lib/python3.11/site-packages/isaacsim/exts/isaacsim.ros2.bridge"
    export LD_LIBRARY_PATH="${BRIDGE_DIR}/humble/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
    export PYTHONPATH="${BRIDGE_DIR}/humble/rclpy${PYTHONPATH:+:$PYTHONPATH}"

    python legged_lab/scripts/play_ros.py --task=g1_flat --headless --num_envs=1

    # With custom USD environment:
    python legged_lab/scripts/play_ros.py --task=g1_flat --headless --num_envs=1 \
        --env-usd /path/to/environment.usd

    # Then in another terminal:
    ros2 topic pub /g1/cmd_vel geometry_msgs/msg/Twist "{linear: {x: 0.5}}" -r 10
"""

import argparse
import os
import time

import torch
from isaaclab.app import AppLauncher
from rsl_rl.runners import OnPolicyRunner

from legged_lab.utils import task_registry

# local imports
import legged_lab.utils.cli_args as cli_args  # isort: skip

# ---------- argparse ----------
parser = argparse.ArgumentParser(description="Play LeggedLab policy with ROS 2 bridge.")
parser.add_argument("--task", type=str, default=None, help="Name of the task.")
parser.add_argument("--num_envs", type=int, default=1, help="Number of environments (should be 1 for ROS 2).")
parser.add_argument("--seed", type=int, default=None, help="Seed used for the environment")
parser.add_argument("--walk", action="store_true", help="Override velocity command from CLI args")
parser.add_argument("--vx", type=float, default=0.0, help="Forward velocity (m/s)")
parser.add_argument("--vy", type=float, default=0.0, help="Lateral velocity (m/s)")
parser.add_argument("--vyaw", type=float, default=0.0, help="Yaw rate (rad/s)")
parser.add_argument("--real-time", action="store_true", help="Run at real-time speed")
parser.add_argument("--video", type=str, default=None, help="Path to save video recording")
parser.add_argument("--video-length", type=float, default=10.0, help="Video length in seconds")
parser.add_argument("--camera", action="store_true", help="Enable RGBD camera on robot head")
parser.add_argument("--scene", action="store_true", help="Add objects (table, balls, boxes) to the scene for richer visuals")
parser.add_argument("--env-usd", type=str, default=None, help="Load custom USD environment file as reference prim")

# append RSL-RL cli arguments
cli_args.add_rsl_rl_args(parser)
# append AppLauncher cli args
AppLauncher.add_app_launcher_args(parser)
args_cli, hydra_args = parser.parse_known_args()

# If --camera is requested, force --enable_cameras so the correct .kit experience file
# (isaaclab.python.rendering.kit or isaaclab.python.headless.rendering.kit) is loaded.
# These .kit files set the carb setting /isaaclab/cameras_enabled = true, which is required
# by Camera._initialize_impl() during InteractiveScene initialization.
if args_cli.camera:
    args_cli.enable_cameras = True
    # --camera implies --scene for richer camera visuals
    args_cli.scene = True

# launch omniverse app
app_launcher = AppLauncher(args_cli)
simulation_app = app_launcher.app

# -- Post-SimulationApp imports --
from isaaclab_tasks.utils import get_checkpoint_path

from legged_lab.envs import *  # noqa:F401, F403
from legged_lab.utils.cli_args import update_rsl_rl_cfg

# ============================================================
# G1 ROS 2 Bridge (inline — same logic as ros2_bridge.py)
# ============================================================

# G1 29-DoF joint names
# Joint names for ROS 2 topics (without _joint suffix, matching ClawSpine convention)
G1_JOINT_NAMES: list[str] = [
    "left_hip_pitch", "left_hip_roll", "left_hip_yaw",
    "left_knee", "left_ankle_pitch", "left_ankle_roll",
    "right_hip_pitch", "right_hip_roll", "right_hip_yaw",
    "right_knee", "right_ankle_pitch", "right_ankle_roll",
    "waist_yaw", "waist_roll", "waist_pitch",
    "left_shoulder_pitch", "left_shoulder_roll", "left_shoulder_yaw",
    "left_elbow", "left_wrist_roll", "left_wrist_pitch", "left_wrist_yaw",
    "right_shoulder_pitch", "right_shoulder_roll", "right_shoulder_yaw",
    "right_elbow", "right_wrist_roll", "right_wrist_pitch", "right_wrist_yaw",
]


class G1ROS2Bridge:
    """ROS 2 bridge for LeggedLab G1 simulation.

    Published topics:
        /g1/joint_states              sensor_msgs/JointState
        /g1/imu                       sensor_msgs/Imu
        /odin1/odometry               nav_msgs/Odometry
        /g1/battery                   sensor_msgs/BatteryState (~1 Hz)
        /odin1/image_undistort/image_raw          sensor_msgs/Image (if camera enabled, ~10 Hz)
        /odin1/image_undistort/camera_info       sensor_msgs/CameraInfo (if camera enabled, ~10 Hz)
        /odin1/depth_img_competetion/image_raw   sensor_msgs/Image (if camera enabled, ~10 Hz)
        /odin1/depth_img_competetion/camera_info sensor_msgs/CameraInfo (TODO: add depth camera_info)

    Subscribed topics:
        /g1/cmd_vel        geometry_msgs/Twist
    """

    def __init__(self, env, node_name: str = "g1_sim_bridge", camera=None, depth_camera=None) -> None:
        import rclpy
        from builtin_interfaces.msg import Time as _Time
        from geometry_msgs.msg import Twist, TransformStamped
        from nav_msgs.msg import Odometry
        from sensor_msgs.msg import BatteryState, Imu, JointState
        from tf2_ros import TransformBroadcaster, StaticTransformBroadcaster

        self._rclpy = rclpy
        self._JointState = JointState
        self._Imu = Imu
        self._Odometry = Odometry
        self._BatteryState = BatteryState
        self._Time = _Time

        rclpy.init()
        self._node = rclpy.create_node(node_name)
        self._logger = self._node.get_logger()

        # Publishers
        self._pub_joint = self._node.create_publisher(JointState, "/g1/joint_states", 10)
        self._pub_imu = self._node.create_publisher(Imu, "/g1/imu", 10)
        self._pub_odom = self._node.create_publisher(Odometry, "/odin1/odometry", 10)
        self._pub_battery = self._node.create_publisher(BatteryState, "/g1/battery", 10)

        # TF broadcasters
        self._tf_broadcaster = TransformBroadcaster(self._node)
        self._static_tf_broadcaster = StaticTransformBroadcaster(self._node)
        self._TransformStamped = TransformStamped

        # Publish static TF: base_link → odin1_base_link (camera extrinsics on torso)
        static_tf = TransformStamped()
        static_tf.header.frame_id = "base_link"
        static_tf.child_frame_id = "odin1_base_link"
        # Camera mount: 0.25m forward, 0.15m up on torso_link
        static_tf.transform.translation.x = 0.25
        static_tf.transform.translation.y = 0.0
        static_tf.transform.translation.z = 0.15
        # ROS convention rotation: (0.5, -0.5, 0.5, -0.5) aligns camera +Z to robot +X
        static_tf.transform.rotation.x = 0.5
        static_tf.transform.rotation.y = -0.5
        static_tf.transform.rotation.z = 0.5
        static_tf.transform.rotation.w = -0.5
        self._static_tf_broadcaster.sendTransform(static_tf)

        # Camera: native IsaacSim ROS2 publishers (no rclpy publishers needed)
        self._camera = camera
        self._depth_camera = depth_camera
        if camera is not None:
            self._setup_native_camera_publishers(camera, depth_camera=depth_camera)
            if depth_camera is not None:
                self._logger.info("RGB (1280×736) + Depth (224×128) cameras enabled")
            else:
                self._logger.info("RGB camera enabled (depth uses same render product)")

        # Subscriber
        self._cmd_vx: float = 0.0
        self._cmd_vy: float = 0.0
        self._cmd_wz: float = 0.0
        self._sub_cmd_vel = self._node.create_subscription(
            Twist, "/g1/cmd_vel", self._cmd_vel_cb, 10
        )

        # NOTE: We do NOT spin in a background thread.  IsaacSim's bundled
        # rclpy does not reliably process subscription callbacks when
        # rclpy.spin() runs in a daemon thread alongside the simulation loop.
        # Instead, the main loop calls spin_once() each step — see spin_once().

        # Battery timer
        self._last_battery_time: float = 0.0

        # Step counter
        self._step_count: int = 0
        self._dt: float = env.step_dt  # LeggedLab: env.step_dt directly

        # Publish decimation: publish state every N env steps.
        # env.step_dt = 20ms → publish at 25 Hz (every 2nd step).
        self._publish_decimation: int = 2
        # Number of joints for pre-allocated name list
        self._joint_names_list: list[str] | None = None

        # Get actual joint names from IsaacLab articulation (matches joint_pos order)
        robot = env.robot
        self._joint_names = robot.joint_names
        # Strip _joint suffix for ROS convention (ClawSpine expects names without suffix)
        self._joint_names = [n.replace("_joint", "") for n in self._joint_names]

        self._logger.info(
            f"G1 ROS 2 bridge initialized (dt={self._dt:.4f}s, {len(self._joint_names)} joints)"
        )
        self._logger.info(f"Joint order: {self._joint_names[:5]}...")

    def spin_once(self) -> None:
        """Process pending ROS 2 callbacks (non-blocking).

        Must be called from the main loop every step so that subscription
        messages (e.g. /g1/cmd_vel) are actually delivered.
        """
        try:
            self._rclpy.spin_once(self._node, timeout_sec=0)
        except Exception:
            pass

    def _cmd_vel_cb(self, msg) -> None:
        self._cmd_vx = msg.linear.x
        self._cmd_vy = msg.linear.y
        self._cmd_wz = msg.angular.z

    def get_cmd_vel(self) -> tuple[float, float, float]:
        """Return latest cmd_vel (vx, vy, wz)."""
        return self._cmd_vx, self._cmd_vy, self._cmd_wz

    @staticmethod
    def _pin_command(env, vx: float, vy: float, wz: float) -> None:
        """Write velocity into command_generator and prevent resampling.

        Must be called *after* env.step() so that the values survive in the
        observations returned by step() and are not overwritten by
        command_generator.compute() on the *next* step.
        """
        cg = env.command_generator
        cg.vel_command_b[:, 0] = vx
        cg.vel_command_b[:, 1] = vy
        cg.vel_command_b[:, 2] = wz
        # Prevent compute() from resampling or zeroing our values
        cg.time_left[:] = 1e6
        cg.is_standing_env[:] = False
        cg.is_heading_env[:] = False

    def override_commands(self, env) -> None:
        """Inject /g1/cmd_vel into the LeggedLab command generator."""
        vx, vy, wz = self.get_cmd_vel()
        self._pin_command(env, vx, vy, wz)

    def publish(self, env) -> None:
        """Publish robot state. Call after env.step().

        State topics (joints, IMU, odom) are decimated to 25 Hz to reduce
        GPU→CPU transfer overhead.  Camera is published natively by IsaacSim.
        Battery is ~1 Hz.
        """
        self._step_count += 1

        # Decimate state publishing: only every Nth step
        publish_state = (self._step_count % self._publish_decimation) == 0

        if publish_state:
            now = self._make_stamp()
            robot = env.robot

            # Single GPU→CPU sync: batch all tensors into one transfer.
            # joint_pos/vel/torque are [29], root_state is [13] → total 100 floats.
            joint_pos_gpu = robot.data.joint_pos[0]
            joint_vel_gpu = robot.data.joint_vel[0]
            joint_torque_gpu = robot.data.applied_torque[0]
            root_state_gpu = robot.data.root_state_w[0]
            batch = torch.cat([joint_pos_gpu, joint_vel_gpu, joint_torque_gpu, root_state_gpu]).cpu()

            nj = joint_pos_gpu.shape[0]
            joint_pos = batch[:nj]
            joint_vel = batch[nj:2*nj]
            joint_torque = batch[2*nj:3*nj]
            root_state = batch[3*nj:]

            self._publish_joint_states(now, joint_pos, joint_vel, joint_torque)
            self._publish_imu(now, root_state)
            self._publish_odom(now, root_state)
            self._publish_battery_if_due(now)

    # Expose timing breakdown for the main loop profiler
    # cam_* are ~0 since native publishers handle camera without Python overhead
    _pub_perf = {"state": 0.0, "cam_update": 0.0, "cam_rgb": 0.0, "cam_depth": 0.0, "cam_total": 0.0}

    def _setup_native_camera_publishers(self, rgb_camera, depth_camera=None) -> None:
        """Set up IsaacSim native ROS2 camera publishers.

        Uses omni.replicator + omni.syntheticdata to publish directly from
        the render pipeline without any Python GPU→CPU transfer overhead.
        Target: 10 Hz (step_size = int(60/10) = 6).

        Args:
            rgb_camera:   IsaacLab Camera for RGB (1280×736, HFOV=120°)
            depth_camera: IsaacLab Camera for depth (224×128, HFOV=120°), optional
        """
        import omni.syntheticdata
        import omni.syntheticdata._syntheticdata as sd
        import omni.replicator.core as rep
        import omni.graph.core as og
        from isaacsim.core.utils import extensions
        extensions.enable_extension("isaacsim.ros2.bridge")

        freq = 10
        step_size = int(60 / freq)

        # ── RGB Camera publishers ──
        rgb_rp = rgb_camera._render_product_paths[0]

        rv_rgb = omni.syntheticdata.SyntheticData.convert_sensor_type_to_rendervar(sd.SensorType.Rgb.name)
        writer_rgb = rep.writers.get(rv_rgb + "ROS2PublishImage")
        writer_rgb.initialize(
            frameId="odin1_base_link",
            nodeNamespace="",
            queueSize=1,
            topicName="/odin1/image_undistort/image_raw",
        )
        writer_rgb.attach([rgb_rp])
        gate_rgb = omni.syntheticdata.SyntheticData._get_node_path(
            rv_rgb + "IsaacSimulationGate", rgb_rp
        )
        og.Controller.attribute(gate_rgb + ".inputs:step").set(step_size)

        # RGB camera_info
        try:
            from isaacsim.ros2.bridge import read_camera_info
            ci_rgb, _ = read_camera_info(render_product_path=rgb_rp)
            writer_rgb_info = rep.writers.get("ROS2PublishCameraInfo")
            writer_rgb_info.initialize(
                frameId="odin1_base_link", nodeNamespace="", queueSize=1,
                topicName="/odin1/image_undistort/camera_info",
                width=ci_rgb.width, height=ci_rgb.height,
                projectionType=ci_rgb.distortion_model,
                k=ci_rgb.k.reshape([1, 9]),
                r=ci_rgb.r.reshape([1, 9]),
                p=ci_rgb.p.reshape([1, 12]),
                physicalDistortionModel=ci_rgb.distortion_model,
                physicalDistortionCoefficients=ci_rgb.d,
            )
            writer_rgb_info.attach([rgb_rp])
            gate_rgb_info = omni.syntheticdata.SyntheticData._get_node_path(
                "PostProcessDispatchIsaacSimulationGate", rgb_rp
            )
            og.Controller.attribute(gate_rgb_info + ".inputs:step").set(step_size)
        except Exception as e:
            self._logger.warn(f"RGB camera_info publisher setup failed (non-fatal): {e}")

        # ── Depth Camera publishers ──
        depth_src = depth_camera if depth_camera is not None else rgb_camera
        depth_rp = depth_src._render_product_paths[0]

        rv_depth = omni.syntheticdata.SyntheticData.convert_sensor_type_to_rendervar(
            sd.SensorType.DistanceToImagePlane.name
        )
        writer_depth = rep.writers.get(rv_depth + "ROS2PublishImage")
        writer_depth.initialize(
            frameId="odin1_base_link",
            nodeNamespace="",
            queueSize=1,
            topicName="/odin1/depth_img_competetion/image_raw",
        )
        writer_depth.attach([depth_rp])
        gate_depth = omni.syntheticdata.SyntheticData._get_node_path(
            rv_depth + "IsaacSimulationGate", depth_rp
        )
        og.Controller.attribute(gate_depth + ".inputs:step").set(step_size)

        # Depth camera_info
        try:
            from isaacsim.ros2.bridge import read_camera_info
            ci_depth, _ = read_camera_info(render_product_path=depth_rp)
            writer_depth_info = rep.writers.get("ROS2PublishCameraInfo")
            writer_depth_info.initialize(
                frameId="odin1_base_link", nodeNamespace="", queueSize=1,
                topicName="/odin1/depth_img_competetion/camera_info",
                width=ci_depth.width, height=ci_depth.height,
                projectionType=ci_depth.distortion_model,
                k=ci_depth.k.reshape([1, 9]),
                r=ci_depth.r.reshape([1, 9]),
                p=ci_depth.p.reshape([1, 12]),
                physicalDistortionModel=ci_depth.distortion_model,
                physicalDistortionCoefficients=ci_depth.d,
            )
            writer_depth_info.attach([depth_rp])
            gate_depth_info = omni.syntheticdata.SyntheticData._get_node_path(
                "PostProcessDispatchIsaacSimulationGate", depth_rp
            )
            og.Controller.attribute(gate_depth_info + ".inputs:step").set(step_size)
        except Exception as e:
            self._logger.warn(f"Depth camera_info publisher setup failed (non-fatal): {e}")

    def _make_stamp(self):
        t = self._step_count * self._dt
        stamp = self._Time()
        stamp.sec = int(t)
        stamp.nanosec = int((t - int(t)) * 1e9)
        return stamp

    def _publish_joint_states(self, stamp, joint_pos, joint_vel, joint_torque) -> None:
        msg = self._JointState()
        msg.header.stamp = stamp
        msg.header.frame_id = "base_link"
        # Cache the name list to avoid re-creating it every step
        if self._joint_names_list is None:
            self._joint_names_list = list(self._joint_names)
        msg.name = self._joint_names_list
        msg.position = joint_pos.tolist()
        msg.velocity = joint_vel.tolist()
        msg.effort = joint_torque.tolist()
        self._pub_joint.publish(msg)

    def _publish_imu(self, stamp, rs) -> None:
        msg = self._Imu()
        msg.header.stamp = stamp
        msg.header.frame_id = "imu_link"
        # IsaacLab root_state: [px,py,pz, qw,qx,qy,qz, vx,vy,vz, wx,wy,wz]
        # ROS quaternion convention: XYZW
        msg.orientation.x = rs[4].item()
        msg.orientation.y = rs[5].item()
        msg.orientation.z = rs[6].item()
        msg.orientation.w = rs[3].item()
        msg.angular_velocity.x = rs[10].item()
        msg.angular_velocity.y = rs[11].item()
        msg.angular_velocity.z = rs[12].item()
        msg.linear_acceleration_covariance[0] = -1.0  # unknown
        self._pub_imu.publish(msg)

    def _publish_odom(self, stamp, rs) -> None:
        msg = self._Odometry()
        msg.header.stamp = stamp
        msg.header.frame_id = "odom"
        msg.child_frame_id = "base_link"
        msg.pose.pose.position.x = rs[0].item()
        msg.pose.pose.position.y = rs[1].item()
        msg.pose.pose.position.z = rs[2].item()
        msg.pose.pose.orientation.x = rs[4].item()
        msg.pose.pose.orientation.y = rs[5].item()
        msg.pose.pose.orientation.z = rs[6].item()
        msg.pose.pose.orientation.w = rs[3].item()
        msg.twist.twist.linear.x = rs[7].item()
        msg.twist.twist.linear.y = rs[8].item()
        msg.twist.twist.linear.z = rs[9].item()
        msg.twist.twist.angular.x = rs[10].item()
        msg.twist.twist.angular.y = rs[11].item()
        msg.twist.twist.angular.z = rs[12].item()
        self._pub_odom.publish(msg)

        # TF: odom → base_link (same as odometry pose)
        tf_msg = self._TransformStamped()
        tf_msg.header.stamp = stamp
        tf_msg.header.frame_id = "odom"
        tf_msg.child_frame_id = "base_link"
        tf_msg.transform.translation.x = msg.pose.pose.position.x
        tf_msg.transform.translation.y = msg.pose.pose.position.y
        tf_msg.transform.translation.z = msg.pose.pose.position.z
        tf_msg.transform.rotation = msg.pose.pose.orientation
        self._tf_broadcaster.sendTransform(tf_msg)

    def _publish_battery_if_due(self, stamp) -> None:
        now = time.monotonic()
        if now - self._last_battery_time < 1.0:
            return
        self._last_battery_time = now
        msg = self._BatteryState()
        msg.header.stamp = stamp
        msg.header.frame_id = "base_link"
        msg.voltage = 48.0
        msg.percentage = 1.0
        msg.present = True
        self._pub_battery.publish(msg)

    def destroy(self) -> None:
        self._logger.info("Shutting down G1 ROS 2 bridge")
        self._node.destroy_node()
        try:
            self._rclpy.shutdown()
        except Exception:
            pass


# ============================================================
# Main play loop
# ============================================================

def play():
    runner: OnPolicyRunner
    env_cfg: BaseEnvCfg  # noqa:F405

    env_class_name = args_cli.task
    env_cfg, agent_cfg = task_registry.get_cfgs(env_class_name)

    # -- Play overrides --
    env_cfg.noise.add_noise = False
    env_cfg.domain_rand.events.push_robot = None
    env_cfg.scene.max_episode_length_s = 1000.0  # long episodes for ROS 2
    env_cfg.scene.num_envs = args_cli.num_envs  # default 1
    env_cfg.scene.env_spacing = 2.5
    env_cfg.scene.height_scanner.drift_range = (0.0, 0.0)

    # Use flat terrain for ROS 2 bridge
    env_cfg.scene.terrain_generator = None
    env_cfg.scene.terrain_type = "plane"

    # Velocity command — will be overridden by ROS 2 or --walk
    env_cfg.commands.ranges.lin_vel_x = (0.0, 0.0)
    env_cfg.commands.ranges.lin_vel_y = (0.0, 0.0)
    env_cfg.commands.ranges.ang_vel_z = (0.0, 0.0)
    env_cfg.commands.ranges.heading = (0.0, 0.0)

    agent_cfg = update_rsl_rl_cfg(agent_cfg, args_cli)
    env_cfg.scene.seed = agent_cfg.seed

    # If --camera or --scene, monkey-patch SceneCfg to inject extra assets
    if args_cli.camera or args_cli.scene:
        import isaaclab.sim as sim_utils
        from isaaclab.assets import AssetBaseCfg
        from legged_lab.utils.env_utils.scene import SceneCfg as _OrigSceneCfg

        _orig_init = _OrigSceneCfg.__init__

        _inject_camera = args_cli.camera
        _inject_scene = args_cli.scene

        def _patched_init(self, config, physics_dt, step_dt):
            _orig_init(self, config, physics_dt, step_dt)

            # -- Camera injection --
            # Follows the official IsaacLab sensor tutorial pattern:
            # Camera is spawned as a USD child of torso_link. The offset
            # is in ROS convention (forward=+Z, up=-Y). The quaternion
            # (0.5, -0.5, 0.5, -0.5) rotates the ROS camera frame so
            # that it looks along the robot's +X (forward) direction.
            if _inject_camera:
                from isaaclab.sensors import CameraCfg

                # ── RGB Camera: 1280×736, HFOV=120°, VFOV≈90° ──
                # Aperture math: HFOV = 2*atan(h_ap / (2*fl))
                #   120° → h_ap = 2 * 10 * tan(60°) = 34.64
                #   VFOV = 2*atan(v_ap / (2*fl)) = 90° → v_ap = 2 * 10 * tan(45°) = 20.0
                #   Aspect check: 1280/736 = 1.739, h_ap/v_ap = 34.64/20.0 = 1.732 ≈ matches
                self.head_camera = CameraCfg(
                    prim_path="{ENV_REGEX_NS}/Robot/torso_link/head_camera",
                    update_period=0.1,  # 10 Hz
                    height=736,
                    width=1280,
                    data_types=["rgb"],
                    spawn=sim_utils.PinholeCameraCfg(
                        focal_length=10.0,
                        focus_distance=400.0,
                        horizontal_aperture=34.64,
                        vertical_aperture=20.0,
                        clipping_range=(0.1, 1.0e5),
                    ),
                    offset=CameraCfg.OffsetCfg(
                        pos=(0.25, 0.0, 0.15),
                        rot=(0.5, -0.5, 0.5, -0.5),
                        convention="ros",
                    ),
                )

                # ── Depth Camera: 224×128, HFOV=120°, VFOV≈89° ──
                # Co-located with RGB camera.
                # Aperture: HFOV=120° → h_ap=34.64, aspect 224/128=1.75 → v_ap=19.79
                self.head_depth_camera = CameraCfg(
                    prim_path="{ENV_REGEX_NS}/Robot/torso_link/head_depth_camera",
                    update_period=0.1,  # 10 Hz
                    height=128,
                    width=224,
                    data_types=["distance_to_image_plane"],
                    spawn=sim_utils.PinholeCameraCfg(
                        focal_length=10.0,
                        focus_distance=400.0,
                        horizontal_aperture=34.64,
                        vertical_aperture=19.79,
                        clipping_range=(0.1, 1.0e5),
                    ),
                    offset=CameraCfg.OffsetCfg(
                        pos=(0.25, 0.0, 0.15),
                        rot=(0.5, -0.5, 0.5, -0.5),
                        convention="ros",
                    ),
                )

            # -- Scene objects injection --
            if _inject_scene:
                _rigid = sim_utils.RigidBodyPropertiesCfg(kinematic_enabled=True)
                _collision = sim_utils.CollisionPropertiesCfg()

                # 1. Table — simplified as a single block (1.0 x 0.6 x 0.7)
                #    Centered 2m in front of robot, top surface at 0.7m
                self.table = AssetBaseCfg(
                    prim_path="{ENV_REGEX_NS}/Table",
                    spawn=sim_utils.CuboidCfg(
                        size=(1.0, 0.6, 0.7),
                        rigid_props=_rigid,
                        collision_props=_collision,
                        visual_material=sim_utils.PreviewSurfaceCfg(
                            diffuse_color=(0.55, 0.35, 0.17),
                        ),
                    ),
                    init_state=AssetBaseCfg.InitialStateCfg(pos=(2.0, 0.0, 0.35)),
                )

                # 2. Red ball on table
                self.red_ball = AssetBaseCfg(
                    prim_path="{ENV_REGEX_NS}/RedBall",
                    spawn=sim_utils.SphereCfg(
                        radius=0.06,
                        rigid_props=_rigid,
                        collision_props=_collision,
                        visual_material=sim_utils.PreviewSurfaceCfg(
                            diffuse_color=(0.9, 0.1, 0.1),
                        ),
                    ),
                    init_state=AssetBaseCfg.InitialStateCfg(pos=(2.0, -0.1, 0.76)),
                )

                # 3. Blue box on table
                self.blue_box = AssetBaseCfg(
                    prim_path="{ENV_REGEX_NS}/BlueBox",
                    spawn=sim_utils.CuboidCfg(
                        size=(0.08, 0.08, 0.08),
                        rigid_props=_rigid,
                        collision_props=_collision,
                        visual_material=sim_utils.PreviewSurfaceCfg(
                            diffuse_color=(0.1, 0.2, 0.9),
                        ),
                    ),
                    init_state=AssetBaseCfg.InitialStateCfg(pos=(2.0, 0.1, 0.74)),
                )

                # 4. Green cylinder on table
                self.green_cylinder = AssetBaseCfg(
                    prim_path="{ENV_REGEX_NS}/GreenCylinder",
                    spawn=sim_utils.CylinderCfg(
                        radius=0.04,
                        height=0.15,
                        rigid_props=_rigid,
                        collision_props=_collision,
                        visual_material=sim_utils.PreviewSurfaceCfg(
                            diffuse_color=(0.1, 0.8, 0.2),
                        ),
                    ),
                    init_state=AssetBaseCfg.InitialStateCfg(pos=(1.8, 0.0, 0.775)),
                )

                # 5. Yellow cone on ground, right-front 1.5m
                self.yellow_cone = AssetBaseCfg(
                    prim_path="{ENV_REGEX_NS}/YellowCone",
                    spawn=sim_utils.ConeCfg(
                        radius=0.05,
                        height=0.12,
                        rigid_props=_rigid,
                        collision_props=_collision,
                        visual_material=sim_utils.PreviewSurfaceCfg(
                            diffuse_color=(0.95, 0.85, 0.1),
                        ),
                    ),
                    init_state=AssetBaseCfg.InitialStateCfg(pos=(1.2, -0.8, 0.06)),
                )

                # 6. Large gray box, left-front 3m
                self.gray_box = AssetBaseCfg(
                    prim_path="{ENV_REGEX_NS}/GrayBox",
                    spawn=sim_utils.CuboidCfg(
                        size=(0.5, 0.5, 0.4),
                        rigid_props=_rigid,
                        collision_props=_collision,
                        visual_material=sim_utils.PreviewSurfaceCfg(
                            diffuse_color=(0.5, 0.5, 0.5),
                        ),
                    ),
                    init_state=AssetBaseCfg.InitialStateCfg(pos=(2.5, 1.5, 0.2)),
                )

        _OrigSceneCfg.__init__ = _patched_init
        if _inject_camera:
            print("[INFO] Camera sensor injected into scene config")
        if _inject_scene:
            print("[INFO] Scene objects injected (table, balls, boxes, cone, cylinder)")

    env_class = task_registry.get_task_class(env_class_name)
    env = env_class(env_cfg, args_cli.headless)

    # -- Load checkpoint --
    log_root_path = os.path.join("logs", agent_cfg.experiment_name)
    log_root_path = os.path.abspath(log_root_path)
    print(f"[INFO] Loading experiment from directory: {log_root_path}")
    resume_path = get_checkpoint_path(log_root_path, agent_cfg.load_run, agent_cfg.load_checkpoint)
    log_dir = os.path.dirname(resume_path)

    runner = OnPolicyRunner(env, agent_cfg.to_dict(), log_dir=log_dir, device=agent_cfg.device)
    runner.load(resume_path, load_optimizer=False)
    policy = runner.get_inference_policy(device=env.device)

    print(f"[INFO] Loaded checkpoint: {resume_path}")

    # -- Optional: Load custom USD environment --
    if args_cli.env_usd:
        try:
            import omni.usd
            from pxr import Usd, UsdGeom, Gf

            # Convert to absolute path
            usd_path = os.path.abspath(args_cli.env_usd)
            if not os.path.exists(usd_path):
                print(f"[ERROR] USD file not found: {usd_path}")
            else:
                # Get the stage and create environment prim
                stage = omni.usd.get_context().get_stage()
                env_prim = stage.DefinePrim('/World/Environment', 'Xform')

                # Add USD file as reference
                env_prim.GetReferences().AddReference(usd_path)

                # Optionally set scale and position using UsdGeom.Xformable
                xformable = UsdGeom.Xformable(env_prim)
                # Keep default scale and position - can be customized later if needed

                print(f"[INFO] Loaded USD environment: {usd_path}")
        except Exception as e:
            print(f"[ERROR] Failed to load USD environment: {e}")
            import traceback
            traceback.print_exc()

    # -- Optional: RGB + Depth cameras on robot head --
    rgb_camera = None
    depth_camera = None
    if args_cli.camera:
        try:
            rgb_camera = env.scene.sensors.get("head_camera")
            if rgb_camera is not None:
                print(f"[INFO] RGB camera enabled: 1280×736 @ 10Hz, HFOV=120°")
            else:
                print("[WARN] head_camera not found in scene sensors")
        except Exception as e:
            import traceback
            print(f"[WARN] Failed to get RGB camera from scene: {e}")
            traceback.print_exc()

        try:
            depth_camera = env.scene.sensors.get("head_depth_camera")
            if depth_camera is not None:
                print(f"[INFO] Depth camera enabled: 224×128 @ 10Hz, HFOV=120°")
            else:
                print("[WARN] head_depth_camera not found in scene sensors — depth will use RGB camera")
        except Exception as e:
            import traceback
            print(f"[WARN] Failed to get depth camera from scene: {e}")
            traceback.print_exc()

    # -- Init ROS 2 bridge --
    bridge = G1ROS2Bridge(env, camera=rgb_camera, depth_camera=depth_camera)
    topics = "/g1/joint_states, /g1/imu, /odin1/odometry, /g1/battery, /g1/cmd_vel"
    if rgb_camera:
        topics += ", /odin1/image_undistort/image_raw, /odin1/depth_img_competetion/image_raw"
    print(f"[INFO] ROS 2 bridge started. Topics: {topics}")

    # -- Keyboard control (GUI mode) --
    if not args_cli.headless:
        try:
            from legged_lab.utils.keyboard import Keyboard
            keyboard = Keyboard(env)  # noqa:F841
        except Exception:
            pass

    # -- Video recording --
    video_writer = None
    if args_cli.video:
        try:
            import cv2
            # Add camera for recording
            from isaaclab.sensors import Camera, CameraCfg
            import isaaclab.sim as sim_utils

            video_frames = int(args_cli.video_length / env.step_dt)
            fourcc = cv2.VideoWriter_fourcc(*"mp4v")
            fps = 1.0 / env.step_dt
            video_writer = cv2.VideoWriter(args_cli.video, fourcc, fps, (1280, 720))
            print(f"[INFO] Recording video to {args_cli.video} ({args_cli.video_length}s, {fps:.1f} fps)")
        except Exception as e:
            print(f"[WARN] Video recording not available: {e}")
            video_writer = None

    # -- Run loop --
    # Pin command generator so compute() never resamples or zeros our commands.
    G1ROS2Bridge._pin_command(env, 0.0, 0.0, 0.0)
    obs, _ = env.get_observations()
    step_count = 0

    # Timing stats
    _perf_interval = 200  # print every N steps
    _perf_accum = {"spin": 0.0, "policy": 0.0, "env_step": 0.0, "cmd": 0.0, "publish": 0.0, "sleep": 0.0, "total": 0.0}
    print(f"[PERF] step_dt={env.step_dt*1000:.1f}ms  real_time={args_cli.real_time}  camera={'--camera' in ' '.join(os.sys.argv)}", flush=True)

    try:
        while simulation_app.is_running():
            _step_t0 = time.monotonic()

            # Process pending ROS 2 subscriptions (cmd_vel, etc.)
            _t = time.monotonic()
            bridge.spin_once()
            _perf_accum["spin"] += time.monotonic() - _t

            with torch.inference_mode():
                _t = time.monotonic()
                actions = policy(obs)
                _perf_accum["policy"] += time.monotonic() - _t

                _t = time.monotonic()
                obs, _, _, _ = env.step(actions)
                _perf_accum["env_step"] += time.monotonic() - _t

            # Override velocity commands AFTER env.step() so that:
            # 1. command_generator.compute() inside step() already ran (no-op: time_left pinned)
            # 2. Our values land in vel_command_b for the next step's observations
            # 3. time_left stays pinned so compute() never resamples
            _t = time.monotonic()
            if args_cli.walk:
                G1ROS2Bridge._pin_command(env, args_cli.vx, args_cli.vy, args_cli.vyaw)
            else:
                bridge.override_commands(env)
            _perf_accum["cmd"] += time.monotonic() - _t

            # Publish to ROS 2
            _t = time.monotonic()
            bridge.publish(env)
            _perf_accum["publish"] += time.monotonic() - _t

            step_count += 1

            # Real-time pacing (measure actual wall time to avoid over-sleeping
            # on camera-render steps that already exceed step_dt)
            _sleep_ms = 0.0
            if args_cli.real_time:
                step_wall = time.monotonic() - _step_t0
                remaining = env.step_dt - step_wall
                if remaining > 0.001:
                    time.sleep(remaining)
                    _sleep_ms = remaining * 1000

            _perf_accum["sleep"] += _sleep_ms / 1000
            _perf_accum["total"] += time.monotonic() - _step_t0

            # Print timing stats periodically
            if step_count % _perf_interval == 0:
                n = _perf_interval
                total_ms = _perf_accum["total"] / n * 1000
                pp = G1ROS2Bridge._pub_perf
                print(
                    f"[PERF] step {step_count:6d} | "
                    f"total {total_ms:6.1f}ms | "
                    f"spin {_perf_accum['spin']/n*1000:5.2f}ms | "
                    f"policy {_perf_accum['policy']/n*1000:5.2f}ms | "
                    f"env.step {_perf_accum['env_step']/n*1000:6.2f}ms | "
                    f"cmd {_perf_accum['cmd']/n*1000:5.2f}ms | "
                    f"pub {_perf_accum['publish']/n*1000:5.2f}ms "
                    f"(cam_upd {pp['cam_update']/n*1000:5.1f} rgb {pp['cam_rgb']/n*1000:5.1f} dep {pp['cam_depth']/n*1000:5.1f}) | "
                    f"sleep {_perf_accum['sleep']/n*1000:5.1f}ms | "
                    f"Hz {n/_perf_accum['total']:.0f}",
                    flush=True,
                )
                _perf_accum = {k: 0.0 for k in _perf_accum}
                G1ROS2Bridge._pub_perf = {k: 0.0 for k in pp}

    except KeyboardInterrupt:
        print("\n[INFO] Interrupted by user")
    finally:
        bridge.destroy()
        if video_writer is not None:
            video_writer.release()
            print(f"[INFO] Video saved to {args_cli.video}")


if __name__ == "__main__":
    play()
    simulation_app.close()
