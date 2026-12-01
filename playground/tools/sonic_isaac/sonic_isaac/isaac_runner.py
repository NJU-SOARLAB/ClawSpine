"""Isaac Sim runner that puts the unmodified SONIC controller in the loop.

Data flow::

    SONIC C++ deploy  --rt/lowcmd-->  this runner  --joint efforts-->  Isaac Sim
                      <--rt/lowstate--            <--articulation state--

    ClawSpine platform-g1  <--/g1/joint_states, /g1/imu, /odin1/odometry--

The SONIC policy, kinematic planner, PD gains and joint limits stay inside
NVIDIA's deployment binary. This runner only performs physics and speaks the two
contracts that binary already speaks on the real robot, so a sim result is about
the same controller that would run on hardware.

It publishes the same ROS 2 topics LeggedLab's ``play_ros.py`` publishes, so
ClawSpine's ``@clawspine/platform-g1`` subscribes unchanged; the difference is
that base velocity now reaches the robot through SONIC's
``ControlPolicy/upper_body_pose`` goal rather than ``/g1/cmd_vel``.

Requires an Isaac Sim Python environment plus ``unitree_sdk2py`` and ``rclpy``.
Run it through Isaac's interpreter, never plain ``python3``.
"""

from __future__ import annotations

import argparse
import sys
import threading
import time

import numpy as np

from .dds_bridge import (
    DEFAULT_COMMAND_TIMEOUT_S,
    G1_MOTOR_ORDER,
    NUM_BODY_MOTORS,
    CommandGate,
    LowStateSample,
    SonicBridgeError,
    apply_low_state,
    build_motor_index_map,
    decode_low_cmd,
    quaternion_wxyz_to_xyzw,
)

DEFAULT_PHYSICS_DT = 1.0 / 500.0
DEFAULT_STATE_HZ = 500.0
DEFAULT_ROS_HZ = 50.0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Drive Isaac Sim's G1 from the SONIC controller")
    parser.add_argument("--headless", action="store_true", help="Run without the Isaac viewport")
    parser.add_argument("--dds-interface", default="lo", help="Network interface for Unitree DDS")
    parser.add_argument("--dds-domain", type=int, default=0, help="Unitree DDS domain id")
    parser.add_argument("--physics-dt", type=float, default=DEFAULT_PHYSICS_DT)
    parser.add_argument("--state-hz", type=float, default=DEFAULT_STATE_HZ)
    parser.add_argument("--ros-hz", type=float, default=DEFAULT_ROS_HZ)
    parser.add_argument(
        "--command-timeout-s",
        type=float,
        default=DEFAULT_COMMAND_TIMEOUT_S,
        help="Zero the joint efforts when SONIC commands are older than this",
    )
    parser.add_argument(
        "--spawn-height",
        type=float,
        default=0.8,
        help="Initial pelvis height; SONIC expects to start from a stand",
    )
    parser.add_argument(
        "--effort-limit-nm",
        type=float,
        default=139.0,
        help="Uniform torque clamp used only when the articulation reports no effort limits",
    )
    parser.add_argument(
        "--ready-file",
        default="",
        help="Touch this path once the DDS and ROS bridges are live (launcher handshake)",
    )
    return parser


class SonicIsaacBridge:
    """Owns the DDS and ROS boundaries around one Isaac G1 articulation."""

    def __init__(self, robot, args: argparse.Namespace) -> None:
        from unitree_sdk2py.core.channel import (  # noqa: PLC0415 - Isaac-env only
            ChannelFactoryInitialize,
            ChannelPublisher,
            ChannelSubscriber,
        )
        from unitree_sdk2py.idl.default import (  # noqa: PLC0415
            unitree_hg_msg_dds__LowCmd_,
            unitree_hg_msg_dds__LowState_,
        )
        from unitree_sdk2py.idl.unitree_hg.msg.dds_ import LowCmd_, LowState_  # noqa: PLC0415

        self._robot = robot
        self._gate = CommandGate(timeout_s=args.command_timeout_s)
        self._lock = threading.Lock()
        self.motor_index = build_motor_index_map(list(robot.joint_names))
        self._effort_limits = self._read_effort_limits(args.effort_limit_nm)

        ChannelFactoryInitialize(args.dds_domain, args.dds_interface)
        self._low_state = unitree_hg_msg_dds__LowState_()
        self._low_state_publisher = ChannelPublisher("rt/lowstate", LowState_)
        self._low_state_publisher.Init()
        self._low_cmd_subscriber = ChannelSubscriber("rt/lowcmd", LowCmd_)
        self._low_cmd_subscriber.Init(self._on_low_cmd, 1)
        # Referenced so the default message type is instantiated exactly once,
        # matching the SONIC MuJoCo bridge's initialisation order.
        self._low_cmd_template = unitree_hg_msg_dds__LowCmd_()

        self._ros = _RosBridge()

    # ── DDS ───────────────────────────────────────────────────────────────

    def _on_low_cmd(self, message) -> None:
        """DDS executor thread: decode, validate, and hand over under the lock."""
        try:
            command = decode_low_cmd(message.motor_cmd)
        except SonicBridgeError as error:
            # A malformed command is dropped; the gate then goes stale and the
            # robot stops being driven rather than acting on partial data.
            sys.stderr.write(f"sonic-isaac: rejected LowCmd: {error}\n")
            return
        with self._lock:
            self._gate.accept(command, time.monotonic())

    def _read_effort_limits(self, fallback_nm: float) -> np.ndarray:
        """Prefer the articulation's own limits; fall back loudly, never silently.

        Isaac Lab has moved this field between releases, so an unreadable limit
        becomes an explicit uniform ceiling with a warning instead of an
        unbounded torque.
        """
        for attribute in ("joint_effort_limits", "joint_effort_limit_sim", "joint_effort_limit"):
            tensor = getattr(self._robot.data, attribute, None)
            if tensor is None:
                continue
            limits = _to_numpy(tensor[0])
            if limits.shape[0] >= NUM_BODY_MOTORS:
                return np.abs(limits[self.motor_index]).astype(np.float64)
        sys.stderr.write(
            f"sonic-isaac: articulation effort limits unavailable; clamping at {fallback_nm} Nm\n"
        )
        return np.full(NUM_BODY_MOTORS, abs(fallback_nm), dtype=np.float64)

    # ── per-step control ─────────────────────────────────────────────────

    def joint_efforts(self) -> np.ndarray:
        """SONIC's PD law evaluated against the current articulation state.

        Recomputed every physics step. Holding one control-period torque across
        substeps is what made the SONIC sim2sim bring-up diverge.
        """
        positions = _to_numpy(self._robot.data.joint_pos[0])[self.motor_index]
        velocities = _to_numpy(self._robot.data.joint_vel[0])[self.motor_index]
        with self._lock:
            return self._gate.torques(
                time.monotonic(),
                positions.astype(np.float64),
                velocities.astype(np.float64),
                self._effort_limits,
            )

    def command_age_s(self) -> float | None:
        with self._lock:
            return self._gate.age_s(time.monotonic())

    def publish_low_state(self) -> None:
        data = self._robot.data
        # Isaac Lab reports root_quat_w as (w, x, y, z), which is already the
        # Unitree IMU field order, so no reordering happens here.
        sample = LowStateSample(
            joint_positions=_to_numpy(data.joint_pos[0])[self.motor_index].astype(np.float64),
            joint_velocities=_to_numpy(data.joint_vel[0])[self.motor_index].astype(np.float64),
            joint_torques=_to_numpy(data.applied_torque[0])[self.motor_index].astype(np.float64),
            base_quaternion_wxyz=_to_numpy(data.root_quat_w[0]).astype(np.float64),
            base_angular_velocity=_to_numpy(data.root_ang_vel_b[0]).astype(np.float64),
            base_linear_acceleration=_base_linear_acceleration(data),
        )
        apply_low_state(self._low_state, sample)
        self._low_state_publisher.Write(self._low_state)

    def publish_ros(self) -> None:
        self._ros.publish(self._robot, self.motor_index)

    def close(self) -> None:
        self._ros.close()


class _RosBridge:
    """The ROS 2 side ClawSpine's platform plugin already subscribes to."""

    def __init__(self) -> None:
        import rclpy  # noqa: PLC0415 - Isaac-env only
        from nav_msgs.msg import Odometry  # noqa: PLC0415
        from sensor_msgs.msg import BatteryState, Imu, JointState  # noqa: PLC0415

        if not rclpy.ok():
            rclpy.init(args=None)
        self._rclpy = rclpy
        self._node = rclpy.create_node("clawspine_sonic_isaac")
        self._joint_publisher = self._node.create_publisher(JointState, "/g1/joint_states", 10)
        self._imu_publisher = self._node.create_publisher(Imu, "/g1/imu", 10)
        self._odom_publisher = self._node.create_publisher(Odometry, "/odin1/odometry", 10)
        self._battery_publisher = self._node.create_publisher(BatteryState, "/g1/battery", 10)
        self._JointState = JointState
        self._Imu = Imu
        self._Odometry = Odometry
        self._BatteryState = BatteryState
        self._last_battery_s = 0.0
        self._executor = threading.Thread(
            target=lambda: rclpy.spin(self._node),
            name="clawspine-sonic-ros",
            daemon=True,
        )
        self._executor.start()

    def publish(self, robot, motor_index: np.ndarray) -> None:
        data = robot.data
        stamp = self._node.get_clock().now().to_msg()

        joints = self._JointState()
        joints.header.stamp = stamp
        joints.header.frame_id = "base_link"
        # ClawSpine matches the URDF spelling with and without the _joint
        # suffix, so publishing the articulation's own names stays compatible.
        joints.name = list(G1_MOTOR_ORDER)
        joints.position = _to_numpy(data.joint_pos[0])[motor_index].astype(float).tolist()
        joints.velocity = _to_numpy(data.joint_vel[0])[motor_index].astype(float).tolist()
        joints.effort = _to_numpy(data.applied_torque[0])[motor_index].astype(float).tolist()
        self._joint_publisher.publish(joints)

        # ROS uses (x, y, z, w); Isaac Lab's root_quat_w is (w, x, y, z).
        quaternion = quaternion_wxyz_to_xyzw(_to_numpy(data.root_quat_w[0]).astype(np.float64))
        imu = self._Imu()
        imu.header.stamp = stamp
        imu.header.frame_id = "imu_link"
        imu.orientation.x = float(quaternion[0])
        imu.orientation.y = float(quaternion[1])
        imu.orientation.z = float(quaternion[2])
        imu.orientation.w = float(quaternion[3])
        angular = _to_numpy(data.root_ang_vel_b[0])
        imu.angular_velocity.x = float(angular[0])
        imu.angular_velocity.y = float(angular[1])
        imu.angular_velocity.z = float(angular[2])
        acceleration = _base_linear_acceleration(data)
        imu.linear_acceleration.x = float(acceleration[0])
        imu.linear_acceleration.y = float(acceleration[1])
        imu.linear_acceleration.z = float(acceleration[2])
        self._imu_publisher.publish(imu)

        position = _to_numpy(data.root_pos_w[0])
        linear = _to_numpy(data.root_lin_vel_w[0])
        odometry = self._Odometry()
        odometry.header.stamp = stamp
        odometry.header.frame_id = "odom"
        odometry.child_frame_id = "base_link"
        odometry.pose.pose.position.x = float(position[0])
        odometry.pose.pose.position.y = float(position[1])
        odometry.pose.pose.position.z = float(position[2])
        odometry.pose.pose.orientation = imu.orientation
        odometry.twist.twist.linear.x = float(linear[0])
        odometry.twist.twist.linear.y = float(linear[1])
        odometry.twist.twist.linear.z = float(linear[2])
        odometry.twist.twist.angular.x = float(angular[0])
        odometry.twist.twist.angular.y = float(angular[1])
        odometry.twist.twist.angular.z = float(angular[2])
        self._odom_publisher.publish(odometry)

        # ClawSpine's topic health treats battery as a critical topic; ~1 Hz is
        # what the real driver publishes.
        now = time.monotonic()
        if now - self._last_battery_s >= 1.0:
            self._last_battery_s = now
            battery = self._BatteryState()
            battery.header.stamp = stamp
            battery.percentage = 1.0
            battery.voltage = 57.0
            battery.current = -2.0
            battery.present = True
            self._battery_publisher.publish(battery)

    def close(self) -> None:
        self._node.destroy_node()
        if self._rclpy.ok():
            self._rclpy.shutdown()


def _to_numpy(tensor) -> np.ndarray:
    return tensor.detach().cpu().numpy()


def _base_linear_acceleration(data) -> np.ndarray:
    """Root-body linear acceleration, or zero when the release omits it.

    ClawSpine's deterministic fall check uses IMU orientation, not this vector,
    so reporting zeros is honest and safe; inventing a plausible acceleration
    would not be.
    """
    tensor = getattr(data, "body_lin_acc_w", None)
    if tensor is None:
        return np.zeros(3, dtype=np.float64)
    return _to_numpy(tensor[0][0]).astype(np.float64)


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)

    from isaaclab.app import AppLauncher  # noqa: PLC0415 - must precede Isaac imports

    launcher = AppLauncher(headless=args.headless)
    simulation_app = launcher.app

    import isaaclab.sim as sim_utils  # noqa: PLC0415
    from isaaclab.assets import Articulation  # noqa: PLC0415
    from isaaclab.sim import SimulationCfg, SimulationContext  # noqa: PLC0415
    from legged_lab.assets.unitree import G1_CFG  # noqa: PLC0415

    simulation_context = SimulationContext(SimulationCfg(dt=args.physics_dt))
    ground = sim_utils.GroundPlaneCfg()
    ground.func("/World/ground", ground)
    light = sim_utils.DomeLightCfg(intensity=2_000.0)
    light.func("/World/light", light)

    # SONIC owns the PD loop, so every Isaac actuator runs in pure effort mode.
    # Leaving Isaac's implicit stiffness in place would put a second, hidden
    # position controller in series with the policy.
    robot_cfg = G1_CFG.replace(prim_path="/World/Robot")
    robot_cfg.init_state = robot_cfg.init_state.replace(pos=(0.0, 0.0, args.spawn_height))
    for actuator in robot_cfg.actuators.values():
        actuator.stiffness = 0.0
        actuator.damping = 0.0
    robot = Articulation(robot_cfg)

    simulation_context.reset()
    bridge = SonicIsaacBridge(robot, args)
    if args.ready_file:
        with open(args.ready_file, "w", encoding="utf-8") as handle:
            handle.write("sonic-isaac-ready\n")

    state_period = 1.0 / max(args.state_hz, 1.0)
    ros_period = 1.0 / max(args.ros_hz, 1.0)
    next_state = 0.0
    next_ros = 0.0
    reported_stale = False
    try:
        while simulation_app.is_running():
            efforts = bridge.joint_efforts()
            robot.set_joint_effort_target(_as_tensor(robot, efforts, bridge))
            robot.write_data_to_sim()
            simulation_context.step(render=not args.headless)
            robot.update(args.physics_dt)

            now = time.monotonic()
            if now >= next_state:
                next_state = now + state_period
                bridge.publish_low_state()
            if now >= next_ros:
                next_ros = now + ros_period
                bridge.publish_ros()

            age = bridge.command_age_s()
            stale = age is None or age > args.command_timeout_s
            if stale != reported_stale:
                reported_stale = stale
                sys.stderr.write(
                    "sonic-isaac: SONIC commands are "
                    + ("stale; joint efforts are zero\n" if stale else "live\n")
                )
    finally:
        bridge.close()
        simulation_app.close()
    return 0


def _as_tensor(robot, efforts: np.ndarray, bridge: SonicIsaacBridge):
    """Scatter SONIC-ordered efforts back into articulation joint order.

    Joints outside SONIC's 29 body motors (for example dexterous hands) stay at
    zero effort; SONIC drives them over its own hand channels.
    """
    import torch  # noqa: PLC0415

    full = torch.zeros((1, robot.num_joints), dtype=torch.float32, device=robot.device)
    index = torch.as_tensor(bridge.motor_index, device=robot.device)
    full[0, index] = torch.as_tensor(
        efforts[:NUM_BODY_MOTORS], dtype=torch.float32, device=robot.device
    )
    return full


if __name__ == "__main__":
    raise SystemExit(main())
