"""G1 Humanoid ROS 2 Bridge — platform-specific ClawSpine bridge.

Subscribes to G1 simulation topics, writes sensor data to the blackboard,
and provides async tool methods for joint states, IMU, battery, odometry,
camera RGB/depth, and walking.

Loaded dynamically by ClawSpine's plugin system via create_bridge().
"""

from __future__ import annotations

import asyncio
import logging
import math
import time
from pathlib import Path
from typing import Any

import yaml

from clawspine.ros_base import BaseBridge, _sensor_qos

logger = logging.getLogger("clawspine.bridge.g1")

_BRIDGE_DIR = Path(__file__).parent

# Protocol v2 safety freshness thresholds.  These keys intentionally match the
# real ROS topic names used by the TypeScript G1 RobotProfile so an adapter
# cannot accidentally treat an unrelated sensor update as proof that a
# critical topic is fresh.
G1_TOPIC_FRESHNESS_MS = {
    "/g1/joint_states": 250,
    "/g1/imu": 250,
    "/g1/battery": 5_000,
    "/odin1/image_undistort/image_raw": 1_000,
    "/odin1/depth_img_competetion/image_raw": 1_000,
    "/odin1/image_undistort/camera_info": 10_000,
    "/odin1/odometry": 250,
}

# G1 29-DOF joint names
G1_JOINT_NAMES = [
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

# Lazy-loaded G1-specific ROS 2 message types
Twist = None
JointState = None
Imu = None
BatteryState = None
ImageMsg = None
CameraInfo = None
Odometry = None


def _ensure_g1_imports():
    """Lazy-import G1-specific ROS 2 message types."""
    global Twist, JointState, Imu, BatteryState, ImageMsg, CameraInfo, Odometry
    if JointState is not None:
        return
    from geometry_msgs.msg import Twist as _Twist
    from sensor_msgs.msg import JointState as _JS, Imu as _Imu
    from sensor_msgs.msg import BatteryState as _BS, Image as _Img, CameraInfo as _CI
    from nav_msgs.msg import Odometry as _Odom
    Twist = _Twist
    JointState = _JS
    Imu = _Imu
    BatteryState = _BS
    ImageMsg = _Img
    CameraInfo = _CI
    Odometry = _Odom


def _rnd(v, decimals=3):
    """Round a value or list of values to save tokens."""
    if isinstance(v, float):
        return round(v, decimals)
    if isinstance(v, (list, tuple)):
        return [round(x, decimals) if isinstance(x, float) else x for x in v]
    if isinstance(v, dict):
        return {k: _rnd(val, decimals) for k, val in v.items()}
    return v


class G1RosBridge(BaseBridge):
    """ROS 2 Bridge for G1 humanoid: subscribes to sim topics, writes to blackboard."""

    node_name = "clawspine_g1_bridge"

    def __init__(self, blackboard, reflex_engine=None, event_gateway=None):
        super().__init__(blackboard, reflex_engine)
        self._event_gateway = event_gateway

        # Latest sensor data (updated from ROS callbacks)
        self._joint_states: dict[str, Any] | None = None
        self._joint_event = asyncio.Event()
        self._imu_data: dict[str, Any] | None = None
        self._imu_event = asyncio.Event()
        self._battery_data: dict[str, Any] | None = None

        # Odometry
        self._odom_data: dict[str, Any] | None = None
        self._odom_event = asyncio.Event()

        # Camera frames: store raw bytes + metadata (never put in blackboard)
        self._rgb_frame: bytes | None = None
        self._rgb_meta: dict[str, Any] | None = None
        self._depth_frame: bytes | None = None
        self._depth_meta: dict[str, Any] | None = None
        self._camera_info_data: dict[str, Any] | None = None
        self._camera_event = asyncio.Event()

        # Publishers (set in _setup_publishers)
        self._cmd_vel_pub = None
        self._joint_cmd_pub = None

        # Load camera/depth config from embodied.yaml
        embodied_path = _BRIDGE_DIR / "embodied.yaml"
        self._camera_config: dict = {}
        self._depth_config: dict = {}
        if embodied_path.exists():
            with open(embodied_path) as f:
                embodied = yaml.safe_load(f) or {}
            for sensor in embodied.get("identity", {}).get("sensors", []):
                if sensor.get("tool") == "get_camera_rgb":
                    self._camera_config = sensor.get("camera_params", {})
                elif sensor.get("tool") == "get_camera_depth":
                    self._depth_config = sensor.get("depth_config", {})

        self._depth_near_m = self._depth_config.get("near_m", 0.1)
        self._depth_far_m = self._depth_config.get("far_m", 10.0)

        # --- Dashboard support: topic stats + cached JPEG ---
        self._topic_counts: dict[str, int] = {}   # topic → msg count
        self._topic_last_received_ms: dict[str, int] = {}
        self._topic_last_received_monotonic_ms: dict[str, int] = {}
        self._topic_hz: dict[str, float] = {}      # topic → computed Hz
        self._topic_counts_prev: dict[str, int] = {}
        self._topic_hz_ts: float = time.time()

        # Cached JPEG for dashboard (avoid re-encoding at 2Hz)
        self._dash_rgb_b64: str | None = None
        self._dash_rgb_ts: float = 0.0
        self._dash_depth_b64: str | None = None
        self._dash_depth_ts: float = 0.0

    def start(self, loop=None):
        """Override to ensure G1 message types are imported before node setup."""
        _ensure_g1_imports()
        super().start(loop)
        logger.info("G1 ROS 2 Bridge started: subscribed to 7 topics, publishing to 2")

    def _setup_subscriptions(self):
        """Create all G1 topic subscriptions."""
        qos = _sensor_qos()
        self._node.create_subscription(
            JointState, "/g1/joint_states", self._joint_states_cb, qos)
        self._node.create_subscription(
            Imu, "/g1/imu", self._imu_cb, qos)
        self._node.create_subscription(
            BatteryState, "/g1/battery", self._battery_cb, qos)
        self._node.create_subscription(
            ImageMsg, "/odin1/image_undistort/image_raw", self._rgb_cb, qos)
        self._node.create_subscription(
            ImageMsg, "/odin1/depth_img_competetion/image_raw", self._depth_cb, qos)
        self._node.create_subscription(
            CameraInfo, "/odin1/image_undistort/camera_info", self._camera_info_cb, qos)
        self._node.create_subscription(
            Odometry, "/odin1/odometry", self._odom_cb, qos)

    def _setup_publishers(self):
        """Create G1 command publishers."""
        self._cmd_vel_pub = self._node.create_publisher(Twist, "/g1/cmd_vel", 10)
        self._joint_cmd_pub = self._node.create_publisher(JointState, "/g1/joint_cmd", 10)

    def _online_sensors(self) -> list[str]:
        sensors = []
        if self._joint_states:
            sensors.append("joint_state")
        if self._imu_data:
            sensors.append("imu")
        if self._battery_data:
            sensors.append("bms")
        if self._odom_data:
            sensors.append("odom")
        if self._rgb_frame:
            sensors.append("camera_rgb")
        if self._depth_frame:
            sensors.append("camera_depth")
        return sensors

    # --- ROS callbacks (run in rclpy thread) ---

    def _inc_topic(self, topic: str):
        self._topic_counts[topic] = self._topic_counts.get(topic, 0) + 1
        # Use the process-local receive clock, not a ROS header timestamp. The
        # monotonic clock is authoritative for age so NTP/wall-clock rollback
        # cannot extend a Safety freshness lease; epoch time is metadata only.
        self._topic_last_received_ms[topic] = int(time.time() * 1000)
        self._topic_last_received_monotonic_ms[topic] = time.monotonic_ns() // 1_000_000

    def get_topic_health_snapshot(self) -> dict[str, dict[str, Any]]:
        """Return fail-closed Protocol v2 freshness facts for every G1 topic.

        Protocol v2 forwards this latest-state snapshot on its independent
        high-frequency health channel (100 ms by default). Missing topics
        remain explicit and an age equal to the limit is still fresh; only a
        strictly greater age is stale.
        """
        checked_at_ms = int(time.time() * 1000)
        checked_at_monotonic_ms = time.monotonic_ns() // 1_000_000
        result: dict[str, dict[str, Any]] = {}
        for topic, max_age_ms in G1_TOPIC_FRESHNESS_MS.items():
            received_at_ms = self._topic_last_received_ms.get(topic)
            received_at_monotonic_ms = self._topic_last_received_monotonic_ms.get(topic)
            age_ms = (
                None
                if received_at_ms is None or received_at_monotonic_ms is None
                else max(0, checked_at_monotonic_ms - received_at_monotonic_ms)
            )
            status = (
                "missing"
                if age_ms is None
                else "stale" if age_ms > max_age_ms else "fresh"
            )
            result[topic] = {
                "status": status,
                "maxAgeMs": max_age_ms,
                "ageMs": age_ms,
                "receivedAtMs": received_at_ms,
                "available": status == "fresh",
                "missing": status == "missing",
                "stale": status == "stale",
            }
        return result

    def _joint_states_cb(self, msg):
        self._inc_topic("/g1/joint_states")
        names = list(msg.name)
        positions = list(msg.position) if msg.position else []
        velocities = list(msg.velocity) if msg.velocity else []
        efforts = list(msg.effort) if msg.effort else []

        self._joint_states = {
            "names": names,
            "positions": positions,
            "velocities": velocities,
            "efforts": efforts,
            "timestamp_ms": int(time.time() * 1000),
        }

        if self._loop:
            self._loop.call_soon_threadsafe(self._joint_event.set)
            self._loop.call_soon_threadsafe(
                lambda data=self._joint_states: asyncio.ensure_future(
                    self._blackboard.write_internal({
                        "_system.joint_states_ts": data["timestamp_ms"],
                        "_system.sensors_online": self._online_sensors(),
                    })
                )
            )
            if self._reflex_engine:
                self._loop.call_soon_threadsafe(
                    lambda data=self._joint_states: asyncio.ensure_future(
                        self._reflex_engine.process_topic_data("/g1/joint_states", data)
                    )
                )

    def _imu_cb(self, msg):
        self._inc_topic("/g1/imu")
        self._imu_data = {
            "quaternion": [
                msg.orientation.x, msg.orientation.y,
                msg.orientation.z, msg.orientation.w,
            ],
            "angular_velocity": [
                msg.angular_velocity.x, msg.angular_velocity.y,
                msg.angular_velocity.z,
            ],
            "linear_acceleration": [
                msg.linear_acceleration.x, msg.linear_acceleration.y,
                msg.linear_acceleration.z,
            ],
            "timestamp_ms": int(time.time() * 1000),
        }

        # Compute Euler angles (degrees) for human-readable blackboard
        # Pure math, no scipy dependency (system scipy incompatible with numpy 2.x)
        import math
        _q = self._imu_data["quaternion"]  # [x, y, z, w]
        try:
            x, y, z, w = _q
            # Roll (X)
            sinr_cosp = 2.0 * (w * x + y * z)
            cosr_cosp = 1.0 - 2.0 * (x * x + y * y)
            roll = math.atan2(sinr_cosp, cosr_cosp)
            # Pitch (Y)
            sinp = 2.0 * (w * y - z * x)
            sinp = max(-1.0, min(1.0, sinp))
            pitch = math.asin(sinp)
            # Yaw (Z)
            siny_cosp = 2.0 * (w * z + x * y)
            cosy_cosp = 1.0 - 2.0 * (y * y + z * z)
            yaw = math.atan2(siny_cosp, cosy_cosp)
            self._imu_data["euler_deg"] = {
                "roll": round(math.degrees(roll), 1),
                "pitch": round(math.degrees(pitch), 1),
                "yaw": round(math.degrees(yaw), 1),
            }
        except Exception:
            self._imu_data["euler_deg"] = {"roll": 0.0, "pitch": 0.0, "yaw": 0.0}

        if self._loop:
            self._loop.call_soon_threadsafe(self._imu_event.set)
            self._loop.call_soon_threadsafe(
                lambda data=self._imu_data: asyncio.ensure_future(
                    self._blackboard.write_internal({
                        "_system.orientation": data["quaternion"],
                        "_system.euler_deg": data["euler_deg"],
                    })
                )
            )
            if self._reflex_engine:
                self._loop.call_soon_threadsafe(
                    lambda data=self._imu_data: asyncio.ensure_future(
                        self._reflex_engine.process_topic_data("/g1/imu", data)
                    )
                )

    def _battery_cb(self, msg):
        self._inc_topic("/g1/battery")
        self._battery_data = {
            "percentage": float(msg.percentage) * 100.0,  # 0-100%
            "voltage": float(msg.voltage),
            "current": float(msg.current),
            "timestamp_ms": int(time.time() * 1000),
        }

        if self._loop:
            self._loop.call_soon_threadsafe(
                lambda data=self._battery_data: asyncio.ensure_future(
                    self._blackboard.write_internal({
                        "_system.battery_percent": data["percentage"],
                    })
                )
            )
            if self._reflex_engine:
                self._loop.call_soon_threadsafe(
                    lambda data=self._battery_data: asyncio.ensure_future(
                        self._reflex_engine.process_topic_data("/g1/battery", data)
                    )
                )

    def _odom_cb(self, msg):
        self._inc_topic("/odin1/odometry")
        pos = msg.pose.pose.position
        ori = msg.pose.pose.orientation
        self._odom_data = {
            "position": [float(pos.x), float(pos.y), float(pos.z)],
            "orientation": [float(ori.x), float(ori.y), float(ori.z), float(ori.w)],
            "timestamp_ms": int(time.time() * 1000),
        }

        if self._loop:
            self._loop.call_soon_threadsafe(self._odom_event.set)
            self._loop.call_soon_threadsafe(
                lambda data=self._odom_data: asyncio.ensure_future(
                    self._blackboard.write_internal({
                        "_system.position": data["position"],
                    })
                )
            )
            if self._reflex_engine:
                self._loop.call_soon_threadsafe(
                    lambda data=self._odom_data: asyncio.ensure_future(
                        self._reflex_engine.process_topic_data("/odin1/odometry", data)
                    )
                )

    def _rgb_cb(self, msg):
        self._inc_topic("/odin1/image_undistort/image_raw")
        first_frame = self._rgb_frame is None
        self._rgb_frame = bytes(msg.data)
        self._rgb_meta = {
            "width": msg.width,
            "height": msg.height,
            "encoding": msg.encoding,
            "timestamp_ms": int(time.time() * 1000),
        }
        if first_frame:
            logger.info("First RGB frame received: %dx%d %s (%d bytes)",
                        msg.width, msg.height, msg.encoding, len(msg.data))
        if self._loop:
            self._loop.call_soon_threadsafe(self._camera_event.set)
            self._loop.call_soon_threadsafe(
                lambda meta=self._rgb_meta: asyncio.ensure_future(
                    self._blackboard.write_internal({
                        "_system.camera_rgb_ts": meta["timestamp_ms"],
                        "_system.camera_rgb_shape": [meta["width"], meta["height"]],
                    })
                )
            )

    def _depth_cb(self, msg):
        self._inc_topic("/odin1/depth_img_competetion/image_raw")
        self._depth_frame = bytes(msg.data)
        self._depth_meta = {
            "width": msg.width,
            "height": msg.height,
            "encoding": msg.encoding,
            "timestamp_ms": int(time.time() * 1000),
        }
        if self._loop:
            self._loop.call_soon_threadsafe(
                lambda meta=self._depth_meta: asyncio.ensure_future(
                    self._blackboard.write_internal({
                        "_system.camera_depth_ts": meta["timestamp_ms"],
                        "_system.camera_depth_shape": [meta["width"], meta["height"]],
                    })
                )
            )

    def _camera_info_cb(self, msg):
        self._inc_topic("/odin1/image_undistort/camera_info")
        self._camera_info_data = BaseBridge.parse_camera_info(msg)

    # --- Dashboard support ---

    def _update_topic_hz(self):
        """Recompute Hz from count deltas. Called by get_dashboard_snapshot()."""
        now = time.time()
        dt = now - self._topic_hz_ts
        if dt < 0.1:
            return  # too soon
        for topic, count in self._topic_counts.items():
            prev = self._topic_counts_prev.get(topic, 0)
            self._topic_hz[topic] = round((count - prev) / dt, 1)
        self._topic_counts_prev = dict(self._topic_counts)
        self._topic_hz_ts = now

    def _get_camera_fov(self) -> dict:
        """Get camera FOV from actual camera_info, fallback to config."""
        import math
        if self._camera_info_data:
            K = self._camera_info_data.get("K", [])
            w = self._camera_info_data.get("width", 0)
            h = self._camera_info_data.get("height", 0)
            if len(K) == 9 and K[0] > 0 and K[4] > 0 and w > 0 and h > 0:
                fx, fy = K[0], K[4]
                fov_h = round(2 * math.degrees(math.atan((w / 2) / fx)), 1)
                fov_v = round(2 * math.degrees(math.atan((h / 2) / fy)), 1)
                return {"fov_h_deg": fov_h, "fov_v_deg": fov_v}
        return {
            "fov_h_deg": self._camera_config.get("fov_h_deg", 120.0),
            "fov_v_deg": self._camera_config.get("fov_v_deg", 90.0),
        }

    def get_dashboard_snapshot(self) -> dict[str, Any]:
        """Return bridge data for dashboard streaming (called synchronously at 2Hz)."""
        self._update_topic_hz()
        result: dict[str, Any] = {}

        # Joint states
        if self._joint_states:
            result["joint_states"] = {
                "names": self._joint_states["names"],
                "positions": self._joint_states["positions"],
            }

        # Camera RGB — cache JPEG to avoid re-encoding every 500ms
        if self._rgb_frame and self._rgb_meta:
            ts = self._rgb_meta["timestamp_ms"] / 1000.0
            if ts > self._dash_rgb_ts:
                try:
                    self._dash_rgb_b64 = BaseBridge.decode_rgb_to_jpeg_b64(
                        self._rgb_frame,
                        self._rgb_meta["width"],
                        self._rgb_meta["height"],
                        self._rgb_meta["encoding"],
                    )
                    self._dash_rgb_ts = ts
                except Exception:
                    pass
            if self._dash_rgb_b64:
                result["camera_rgb"] = {
                    "data": self._dash_rgb_b64,
                    "width": self._rgb_meta["width"],
                    "height": self._rgb_meta["height"],
                    "hz": self._topic_hz.get("/odin1/image_undistort/image_raw", 0),
                    "camera": self._get_camera_fov(),
                }

        # Camera depth — cached grayscale JPEG
        if self._depth_frame and self._depth_meta:
            ts = self._depth_meta["timestamp_ms"] / 1000.0
            if ts > self._dash_depth_ts:
                try:
                    self._dash_depth_b64 = BaseBridge.decode_depth_to_grayscale_b64(
                        self._depth_frame,
                        self._depth_meta["width"],
                        self._depth_meta["height"],
                        self._depth_meta["encoding"],
                        near_m=self._depth_near_m,
                        far_m=self._depth_far_m,
                    )
                    self._dash_depth_ts = ts
                except Exception:
                    pass
            if self._dash_depth_b64:
                result["camera_depth"] = {
                    "data": self._dash_depth_b64,
                    "width": self._depth_meta["width"],
                    "height": self._depth_meta["height"],
                    "hz": self._topic_hz.get("/odin1/depth_img_competetion/image_raw", 0),
                    "camera": self._get_camera_fov(),
                }

        # ROS topic stats
        topics = [
            ("/g1/joint_states", "sensor_msgs/JointState"),
            ("/g1/imu", "sensor_msgs/Imu"),
            ("/odin1/odometry", "nav_msgs/Odometry"),
            ("/g1/battery", "sensor_msgs/BatteryState"),
            ("/odin1/image_undistort/image_raw", "sensor_msgs/Image"),
            ("/odin1/depth_img_competetion/image_raw", "sensor_msgs/Image"),
        ]
        ros_topics = []
        for topic_name, topic_type in topics:
            count = self._topic_counts.get(topic_name, 0)
            hz = self._topic_hz.get(topic_name, 0)
            status = "active" if hz > 0 else ("stale" if count > 0 else "dead")
            ros_topics.append({
                "name": topic_name,
                "type": topic_type,
                "hz": hz,
                "count": count,
                "status": status,
            })
        result["ros_topics"] = ros_topics

        return result

    # --- G1 Tool implementations ---

    async def get_joint_states(self, args: dict, cancel_event) -> dict:
        """Get current 29-DOF joint states."""
        if self._joint_states is None:
            await self._wait_event(self._joint_event)
        if self._joint_states is None:
            return {"error": "No joint state data available"}

        requested = args.get("joints", []) or G1_JOINT_NAMES
        states = {}
        for name in requested:
            if name in G1_JOINT_NAMES and name in self._joint_states["names"]:
                idx = self._joint_states["names"].index(name)
                states[name] = {
                    "position_rad": _rnd(self._joint_states["positions"][idx]) if idx < len(self._joint_states["positions"]) else 0.0,
                    "velocity_rad_s": _rnd(self._joint_states["velocities"][idx]) if idx < len(self._joint_states["velocities"]) else 0.0,
                    "torque_nm": _rnd(self._joint_states["efforts"][idx], 1) if idx < len(self._joint_states["efforts"]) else 0.0,
                }
        return {"joint_states": states, "num_joints": len(states)}

    async def get_imu(self, args: dict, cancel_event) -> dict:
        """Get current IMU data."""
        if self._imu_data is None:
            await self._wait_event(self._imu_event)
        if self._imu_data is None:
            return {"error": "No IMU data available"}

        qx, qy, qz, qw = self._imu_data["quaternion"]
        # Compute RPY from quaternion
        sinr_cosp = 2.0 * (qw * qx + qy * qz)
        cosr_cosp = 1.0 - 2.0 * (qx * qx + qy * qy)
        roll = math.atan2(sinr_cosp, cosr_cosp)

        sinp = 2.0 * (qw * qy - qz * qx)
        sinp = max(-1.0, min(1.0, sinp))
        pitch = math.asin(sinp)

        siny_cosp = 2.0 * (qw * qz + qx * qy)
        cosy_cosp = 1.0 - 2.0 * (qy * qy + qz * qz)
        yaw = math.atan2(siny_cosp, cosy_cosp)

        return {
            "quaternion": _rnd(self._imu_data["quaternion"]),
            "angular_velocity": _rnd(self._imu_data["angular_velocity"]),
            "linear_acceleration": _rnd(self._imu_data["linear_acceleration"]),
            "rpy_rad": _rnd([roll, pitch, yaw]),
        }

    async def get_battery(self, args: dict, cancel_event) -> dict:
        """Get battery state."""
        if self._battery_data is None:
            return {"error": "No battery data available"}
        return self._battery_data

    async def get_pose(self, args: dict, cancel_event) -> dict:
        """Get current G1 pose from odometry."""
        if self._odom_data is None:
            self._odom_event.clear()
            await self._wait_event(self._odom_event, timeout=3.0)
        if self._odom_data is None:
            return {"error": "No odometry data available — is /odin1/odometry being published?"}

        pos = self._odom_data["position"]
        qx, qy, qz, qw = self._odom_data["orientation"]
        yaw = math.atan2(2.0 * (qw * qz + qx * qy), 1.0 - 2.0 * (qy * qy + qz * qz))
        return {
            "x": _rnd(pos[0]),
            "y": _rnd(pos[1]),
            "z": _rnd(pos[2]),
            "yaw_rad": round(yaw, 3),
            "yaw_deg": round(math.degrees(yaw), 1),
            "quaternion": _rnd(self._odom_data["orientation"]),
            "timestamp_ms": self._odom_data["timestamp_ms"],
        }

    async def _emit_locomotion_event(self, event_name: str, data: dict):
        """Emit a locomotion event through the event gateway (if available)."""
        if self._event_gateway:
            try:
                severity = "info" if "progress" in event_name else (
                    "info" if "completed" in event_name else "warning"
                )
                await self._event_gateway.emit(
                    event_name=event_name,
                    severity=severity,
                    data=data,
                    source={"skill": "locomotion", "bridge": "g1"},
                )
            except Exception:
                logger.debug("Failed to emit %s event", event_name, exc_info=True)

    async def walk_to(self, args: dict, cancel_event) -> dict:
        """Walk G1 to target (x, y) relative to current pose using closed-loop odom feedback."""
        target_x = float(args.get("x", 0.0))
        target_y = float(args.get("y", 0.0))
        speed = min(float(args.get("speed", 0.5)), 1.5)

        Kp = 1.5           # position proportional gain
        Kp_yaw = 1.0       # heading proportional gain
        tolerance = 0.15   # success threshold (m)
        decel_dist = 0.3   # deceleration zone (m)
        timeout = 60.0     # max duration (s)
        dt = 0.02          # control period (50 Hz)

        logger.info("G1 walk_to: target_local=(%.2f, %.2f) speed=%.2f", target_x, target_y, speed)

        # Wait for first odom reading
        if self._odom_data is None:
            self._odom_event.clear()
            await self._wait_event(self._odom_event, timeout=5.0)
        if self._odom_data is None:
            return {"error": "No odometry data available — is /odin1/odometry being published?"}

        # Record start pose
        start_odom = self._odom_data
        sx, sy = start_odom["position"][0], start_odom["position"][1]
        qx, qy, qz, qw = start_odom["orientation"]
        start_yaw = math.atan2(2.0 * (qw * qz + qx * qy), 1.0 - 2.0 * (qy * qy + qz * qz))

        # Compute target in world frame
        cos_y = math.cos(start_yaw)
        sin_y = math.sin(start_yaw)
        target_world_x = sx + cos_y * target_x - sin_y * target_y
        target_world_y = sy + sin_y * target_x + cos_y * target_y

        logger.info("walk_to: start=(%.2f,%.2f) yaw=%.2f° → target_world=(%.2f,%.2f)",
                     sx, sy, math.degrees(start_yaw), target_world_x, target_world_y)

        t0 = time.monotonic()
        last_progress_time = t0
        progress_emitted = False  # emit once at 50%
        reached = False
        final_dist = 0.0
        total_dist = math.sqrt(target_x * target_x + target_y * target_y)

        max_iters = int(timeout / dt)
        for _ in range(max_iters):
            if cancel_event and cancel_event.is_set():
                self._publish_g1_stop()
                odom = self._odom_data or start_odom
                await self._emit_locomotion_event("walk_cancelled", {
                    "position": odom["position"][:2],
                    "distance_remaining": round(final_dist, 3),
                    "duration_s": round(time.monotonic() - t0, 2),
                })
                return {
                    "cancelled": True,
                    "final_position": odom["position"],
                    "distance_error": final_dist,
                    "duration_s": round(time.monotonic() - t0, 2),
                    "reached": False,
                }

            odom = self._odom_data
            cx, cy = odom["position"][0], odom["position"][1]
            cqx, cqy, cqz, cqw = odom["orientation"]
            cur_yaw = math.atan2(2.0 * (cqw * cqz + cqx * cqy), 1.0 - 2.0 * (cqy * cqy + cqz * cqz))

            # Error in world frame
            err_wx = target_world_x - cx
            err_wy = target_world_y - cy

            # Transform to robot body frame
            cos_c = math.cos(-cur_yaw)
            sin_c = math.sin(-cur_yaw)
            err_bx = cos_c * err_wx - sin_c * err_wy
            err_by = sin_c * err_wx + cos_c * err_wy

            final_dist = math.sqrt(err_bx * err_bx + err_by * err_by)

            if final_dist < tolerance:
                reached = True
                break

            # ── Emit walk_progress once at 50% ──
            now = time.monotonic()
            progress = max(0.0, min(1.0, 1.0 - final_dist / total_dist)) if total_dist > 0.01 else 1.0
            if not progress_emitted and progress >= 0.5:
                progress_emitted = True
                await self._emit_locomotion_event("walk_progress", {
                    "position": [round(cx, 3), round(cy, 3)],
                    "yaw_deg": round(math.degrees(cur_yaw), 1),
                    "distance_remaining": round(final_dist, 3),
                    "progress": round(progress, 2),
                    "duration_s": round(now - t0, 1),
                    "target": [round(target_world_x, 3), round(target_world_y, 3)],
                })

            # Deceleration scaling
            scale = min(1.0, final_dist / decel_dist) if decel_dist > 0 else 1.0

            # Proportional velocity commands
            vx = max(-speed, min(speed, Kp * err_bx)) * scale
            vy = max(-speed, min(speed, Kp * err_by)) * scale

            # Heading correction: steer towards target
            angle_to_target = math.atan2(err_wy, err_wx)
            yaw_err = angle_to_target - cur_yaw
            yaw_err = math.atan2(math.sin(yaw_err), math.cos(yaw_err))
            vyaw = max(-1.0, min(1.0, Kp_yaw * yaw_err))

            twist = Twist()
            twist.linear.x = float(vx)
            twist.linear.y = float(vy)
            twist.angular.z = float(vyaw)
            self._cmd_vel_pub.publish(twist)

            await self._blackboard.write_internal({
                "_system.moving": True,
                "_system.position": [cx, cy, odom["position"][2]],
            })

            await asyncio.sleep(dt)

            # Timeout check
            if time.monotonic() - t0 > timeout:
                break

        self._publish_g1_stop()
        odom = self._odom_data or start_odom
        duration = round(time.monotonic() - t0, 2)

        # ── Emit completion event ──
        if reached:
            await self._emit_locomotion_event("walk_completed", {
                "position": odom["position"][:2],
                "distance_error": round(final_dist, 3),
                "duration_s": duration,
            })
        else:
            await self._emit_locomotion_event("walk_failed", {
                "position": odom["position"][:2],
                "distance_remaining": round(final_dist, 3),
                "duration_s": duration,
                "reason": "timeout" if time.monotonic() - t0 >= timeout else "unknown",
            })

        await self._blackboard.write_internal({
            "_system.moving": False,
            "_system.position": odom["position"],
        })

        duration = round(time.monotonic() - t0, 2)
        logger.info("walk_to done: reached=%s dist_err=%.3f duration=%.1fs",
                     reached, final_dist, duration)
        return {
            "final_position": odom["position"],
            "distance_error": round(final_dist, 3),
            "duration_s": duration,
            "reached": reached,
        }

    async def get_camera_rgb(self, args: dict, cancel_event) -> dict:
        """Get latest RGB frame as base64 JPEG."""
        if self._rgb_frame is None:
            await self._wait_event(self._camera_event, timeout=3.0)
        if self._rgb_frame is None or self._rgb_meta is None:
            return {
                "error": "No RGB frame available",
                "hint": "Camera topic /odin1/image_undistort/image_raw not receiving data. "
                        "Check QoS compatibility and that the publisher is running.",
                "online_sensors": self._online_sensors(),
            }

        w = self._rgb_meta["width"]
        h = self._rgb_meta["height"]
        encoding = self._rgb_meta["encoding"]

        b64 = BaseBridge.decode_rgb_to_jpeg_b64(self._rgb_frame, w, h, encoding)

        # Check if PIL was available (JPEG) or fallback (raw)
        if encoding == "bgr8":
            try:
                import PIL  # noqa: F401
                fmt = "jpeg"
            except ImportError:
                fmt = "raw_bgr8"
        else:
            fmt = "jpeg"

        return {
            "format": fmt,
            "width": w,
            "height": h,
            "data_base64": b64,
            "timestamp_ms": self._rgb_meta["timestamp_ms"],
            "camera": {
                "fov_h_deg": self._camera_config.get("fov_h_deg", 120.0),
                "fov_v_deg": self._camera_config.get("fov_v_deg", 90.0),
                "mount": self._camera_config.get("mount_position", "head_front"),
                "height_m": self._camera_config.get("mount_height_m", 1.1),
            },
        }

    async def get_camera_depth(self, args: dict, cancel_event) -> dict:
        """Get latest depth frame as inverse-depth grayscale JPEG + stats."""
        if self._depth_frame is None:
            await self._wait_event(self._camera_event, timeout=3.0)
        if self._depth_frame is None or self._depth_meta is None:
            return {
                "error": "No depth frame available",
                "hint": "Depth topic /odin1/depth_img_competetion/image_raw not receiving data. "
                        "Check QoS compatibility and that the publisher is running.",
                "online_sensors": self._online_sensors(),
            }

        w = self._depth_meta["width"]
        h = self._depth_meta["height"]
        encoding = self._depth_meta["encoding"]

        stats = BaseBridge.decode_depth_stats(self._depth_frame, w, h, encoding)
        grayscale_b64 = BaseBridge.decode_depth_to_grayscale_b64(
            self._depth_frame, w, h, encoding,
            near_m=self._depth_near_m, far_m=self._depth_far_m,
        )

        result = {
            "format": "jpeg",
            "width": w,
            "height": h,
            "encoding": "inverse_depth_grayscale",
            "depth_mapping": {
                "formula": "gray = 255 * (1/Z - 1/far) / (1/near - 1/far)",
                "near_m": self._depth_near_m,
                "far_m": self._depth_far_m,
                "gray_255": f"{self._depth_near_m}m (nearest)",
                "gray_0": f"{self._depth_far_m}m (farthest/unknown)",
            },
            "stats": {
                "min_m": stats["min_m"],
                "max_m": stats["max_m"],
                "mean_m": stats["mean_m"],
            },
            "data_base64": grayscale_b64,
            "timestamp_ms": self._depth_meta["timestamp_ms"],
            "camera": {
                "fov_h_deg": self._camera_config.get("fov_h_deg", 120.0),
                "fov_v_deg": self._camera_config.get("fov_v_deg", 90.0),
                "mount": self._camera_config.get("mount_position", "head_front"),
                "height_m": self._camera_config.get("mount_height_m", 1.1),
            },
        }

        if args.get("include_raw", False):
            result["raw_data_base64"] = BaseBridge.decode_depth_to_png_b64(
                self._depth_frame, w, h, encoding
            )
            try:
                import PIL  # noqa: F401
                result["raw_data_format"] = "png_16bit_mm"
            except ImportError:
                result["raw_data_format"] = "raw_32fc1"

        return result

    async def get_camera_info(self, args: dict, cancel_event) -> dict:
        """Get camera intrinsics."""
        if self._camera_info_data is None:
            return {"error": "No camera info available"}
        return self._camera_info_data

    async def turn_to(self, args: dict, cancel_event) -> dict:
        """Turn G1 to target yaw angle (relative or absolute) using closed-loop odom feedback."""
        angle_deg = float(args.get("angle", 0.0))
        mode = args.get("mode", "relative")
        speed = min(float(args.get("speed", 0.5)), 1.5)

        # Wait for odom
        if self._odom_data is None:
            self._odom_event.clear()
            await self._wait_event(self._odom_event, timeout=5.0)
        if self._odom_data is None:
            return {"error": "No odometry data available"}

        # Get current yaw
        qx, qy, qz, qw = self._odom_data["orientation"]
        current_yaw = math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz))

        if mode == "absolute":
            target_yaw = math.radians(angle_deg)
        else:  # relative
            target_yaw = current_yaw + math.radians(angle_deg)

        # Normalize to [-pi, pi]
        target_yaw = math.atan2(math.sin(target_yaw), math.cos(target_yaw))

        tolerance = 0.08  # ~4.5 degrees — avoid slow creep near target
        timeout = 55.0   # must be < reflex timeout_s (60s) to emit turn_failed before JS timeout
        dt = 0.02
        Kp = 3.0         # faster convergence (was 2.0)

        logger.info("G1 turn_to: angle=%.1f° mode=%s target_yaw=%.2f rad",
                     angle_deg, mode, target_yaw)

        total_angle = abs(math.atan2(math.sin(target_yaw - current_yaw), math.cos(target_yaw - current_yaw)))

        # Lock initial turn direction to prevent ±π boundary oscillation.
        # When |yaw_err| ≈ π, the sign can flip each tick, causing the robot
        # to oscillate between CW and CCW. We lock the direction at the start
        # and only unlock once the error drops below 90° (safely past the boundary).
        initial_err = math.atan2(math.sin(target_yaw - current_yaw), math.cos(target_yaw - current_yaw))
        locked_sign = 1.0 if initial_err >= 0 else -1.0
        direction_locked = abs(initial_err) > math.radians(120)  # only lock for large turns

        t0 = time.monotonic()
        progress_emitted = False
        reached = False

        for _ in range(int(timeout / dt)):
            if cancel_event and cancel_event.is_set():
                self._publish_g1_stop()
                await self._emit_locomotion_event("turn_cancelled", {
                    "yaw_deg": round(math.degrees(current_yaw), 1),
                })
                return {"cancelled": True, "reached": False}

            qx, qy, qz, qw = self._odom_data["orientation"]
            cur_yaw = math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz))

            yaw_err = math.atan2(math.sin(target_yaw - cur_yaw), math.cos(target_yaw - cur_yaw))

            if abs(yaw_err) < tolerance:
                reached = True
                break

            # Unlock direction once past the ±π danger zone
            if direction_locked and abs(yaw_err) < math.radians(90):
                direction_locked = False

            # Force consistent direction while locked (prevents ±π oscillation)
            if direction_locked:
                yaw_err = locked_sign * abs(yaw_err)

            # ── Emit turn_progress once at 50% ──
            now = time.monotonic()
            progress = max(0.0, min(1.0, 1.0 - abs(yaw_err) / total_angle)) if total_angle > 0.01 else 1.0
            if not progress_emitted and progress >= 0.5:
                progress_emitted = True
                await self._emit_locomotion_event("turn_progress", {
                    "yaw_deg": round(math.degrees(cur_yaw), 1),
                    "yaw_error_deg": round(math.degrees(abs(yaw_err)), 1),
                    "target_yaw_deg": round(math.degrees(target_yaw), 1),
                    "progress": round(progress, 2),
                    "duration_s": round(now - t0, 1),
                })

            vyaw = max(-speed, min(speed, Kp * yaw_err))

            twist = Twist()
            twist.angular.z = float(vyaw)
            self._cmd_vel_pub.publish(twist)

            await asyncio.sleep(dt)

            if time.monotonic() - t0 > timeout:
                break

        self._publish_g1_stop()

        qx, qy, qz, qw = self._odom_data["orientation"]
        final_yaw = math.atan2(2 * (qw * qz + qx * qy), 1 - 2 * (qy * qy + qz * qz))

        duration = round(time.monotonic() - t0, 2)
        logger.info("turn_to done: reached=%s final_yaw=%.2f° duration=%.1fs",
                     reached, math.degrees(final_yaw), duration)

        # ── Emit completion event ──
        if reached:
            await self._emit_locomotion_event("turn_completed", {
                "yaw_deg": round(math.degrees(final_yaw), 1),
                "duration_s": duration,
            })
        else:
            await self._emit_locomotion_event("turn_failed", {
                "yaw_deg": round(math.degrees(final_yaw), 1),
                "yaw_error_deg": round(math.degrees(abs(
                    math.atan2(math.sin(target_yaw - final_yaw), math.cos(target_yaw - final_yaw))
                )), 1),
                "duration_s": duration,
                "reason": "timeout",
            })

        return {
            "reached": reached,
            "final_yaw_deg": round(math.degrees(final_yaw), 2),
            "target_yaw_deg": round(math.degrees(target_yaw), 2),
            "yaw_error_deg": round(math.degrees(abs(
                math.atan2(math.sin(target_yaw - final_yaw), math.cos(target_yaw - final_yaw))
            )), 2),
            "duration_s": duration,
        }

    def _publish_g1_stop(self):
        twist = Twist()
        self._cmd_vel_pub.publish(twist)


def create_bridge(blackboard, reflex_engine=None, event_gateway=None):
    """Factory function for plugin loading."""
    return G1RosBridge(blackboard, reflex_engine=reflex_engine, event_gateway=event_gateway)
