#!/usr/bin/env python3
"""Small ROS 2 probes used by the Isaac/DSH navigation validator.

This helper deliberately contains no actuator publisher.  It only observes the
simulation topics and ROS graph, so launcher failures cannot create a second
actuator authority.
"""

from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import sys
import tempfile
import time
from typing import Any, Callable

import msgpack
import rclpy
from geometry_msgs.msg import Twist
from nav_msgs.msg import Odometry
from rclpy.node import Node
from rclpy.qos import (
    DurabilityPolicy,
    HistoryPolicy,
    QoSProfile,
    ReliabilityPolicy,
)
from sensor_msgs.msg import BatteryState, CameraInfo, Image, Imu, JointState
from std_msgs.msg import ByteMultiArray


SENSOR_QOS = QoSProfile(
    history=HistoryPolicy.KEEP_LAST,
    depth=10,
    reliability=ReliabilityPolicy.BEST_EFFORT,
    durability=DurabilityPolicy.VOLATILE,
)

COMMAND_QOS = QoSProfile(
    history=HistoryPolicy.KEEP_LAST,
    depth=10,
    reliability=ReliabilityPolicy.RELIABLE,
    durability=DurabilityPolicy.VOLATILE,
)

SENSOR_TOPICS: tuple[tuple[str, type[Any]], ...] = (
    ("/g1/joint_states", JointState),
    ("/g1/imu", Imu),
    ("/g1/battery", BatteryState),
    ("/odin1/image_undistort/image_raw", Image),
    ("/odin1/depth_img_competetion/image_raw", Image),
    ("/odin1/image_undistort/camera_info", CameraInfo),
    ("/odin1/odometry", Odometry),
)

# Velocity-controller actuator surface.
CMD_VEL_ACTUATOR_TOPICS = ("/g1/cmd_vel", "/g1/joint_cmd")
# NVIDIA GEAR SONIC whole-body controller input; ClawSpine publishes base and
# upper-body intent there instead of joint or velocity commands.
SONIC_ACTUATOR_TOPICS = ("ControlPolicy/upper_body_pose",)
# SONIC WALK band from the deployment's documented base-height table; a stop must
# land inside it so the robot holds a balanced stand.
SONIC_WALK_BAND_M = (0.72, 0.88)
ACTUATOR_TOPICS = CMD_VEL_ACTUATOR_TOPICS


def select_actuator_topics(controller: str) -> tuple[str, ...]:
    """Exactly one controller owns the actuator surface for a given run."""
    if controller == "sonic":
        return SONIC_ACTUATOR_TOPICS
    if controller == "cmd_vel":
        return CMD_VEL_ACTUATOR_TOPICS
    raise ValueError(f"unsupported controller '{controller}'")


def _apply_controller(args: argparse.Namespace) -> None:
    """Bind the run's actuator surface once, before any handler subscribes.

    Every authority gate compares against one module-level tuple, so the
    controller is resolved here rather than being threaded through each handler:
    a subcommand that forgets to pass it could otherwise watch the wrong topics
    and report an empty publisher set as a pass.

    Subcommands that never touch the actuator surface (``topics-ready``,
    ``sample-odom``) define no ``--controller``; they keep the velocity default
    and read no actuator topic at all.
    """
    global ACTUATOR_TOPICS
    ACTUATOR_TOPICS = select_actuator_topics(getattr(args, "controller", "cmd_vel"))

# Must stay identical to @clawspine/platform-g1's standJointState().  Cleanup
# acceptance is a physical-safety proof: merely observing an arbitrary
# JointState with matching array lengths would allow a moving/non-standing pose
# to be reported as a successful zero-and-stand drain.
G1_STAND_POSITIONS: dict[str, float] = {
    "left_hip_pitch": -0.2,
    "left_hip_roll": 0.0,
    "left_hip_yaw": 0.0,
    "left_knee": 0.42,
    "left_ankle_pitch": -0.23,
    "left_ankle_roll": 0.0,
    "right_hip_pitch": -0.2,
    "right_hip_roll": 0.0,
    "right_hip_yaw": 0.0,
    "right_knee": 0.42,
    "right_ankle_pitch": -0.23,
    "right_ankle_roll": 0.0,
    "waist_yaw": 0.0,
    "waist_roll": 0.0,
    "waist_pitch": 0.0,
    "left_shoulder_pitch": 0.35,
    "left_shoulder_roll": 0.18,
    "left_shoulder_yaw": 0.0,
    "left_elbow": 0.87,
    "left_wrist_roll": 0.0,
    "left_wrist_pitch": 0.0,
    "left_wrist_yaw": 0.0,
    "right_shoulder_pitch": 0.35,
    "right_shoulder_roll": -0.18,
    "right_shoulder_yaw": 0.0,
    "right_elbow": 0.87,
    "right_wrist_roll": 0.0,
    "right_wrist_pitch": 0.0,
    "right_wrist_yaw": 0.0,
}


def atomic_write_json(path: str | None, value: dict[str, Any]) -> None:
    if path is None:
        print(json.dumps(value, sort_keys=True))
        return
    target = Path(path).resolve()
    target.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(
        prefix=f".{target.name}.", suffix=".tmp", dir=target.parent
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            json.dump(value, stream, indent=2, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, target)
    except BaseException:
        try:
            os.unlink(temporary)
        except FileNotFoundError:
            pass
        raise


def monotonic_deadline(timeout: float) -> float:
    if not math.isfinite(timeout) or timeout <= 0:
        raise ValueError("timeout must be a positive finite number")
    return time.monotonic() + timeout


def spin_until(node: Node, deadline: float, predicate: Callable[[], bool]) -> bool:
    while rclpy.ok() and time.monotonic() < deadline:
        if predicate():
            return True
        rclpy.spin_once(node, timeout_sec=min(0.2, max(0.0, deadline - time.monotonic())))
    return predicate()


def pose_json(message: Odometry) -> dict[str, Any]:
    position = message.pose.pose.position
    orientation = message.pose.pose.orientation
    siny_cosp = 2.0 * (orientation.w * orientation.z + orientation.x * orientation.y)
    cosy_cosp = 1.0 - 2.0 * (orientation.y * orientation.y + orientation.z * orientation.z)
    return {
        "frameId": message.header.frame_id,
        "childFrameId": message.child_frame_id,
        "position": {"x": position.x, "y": position.y, "z": position.z},
        "orientation": {
            "x": orientation.x,
            "y": orientation.y,
            "z": orientation.z,
            "w": orientation.w,
        },
        "yawRad": math.atan2(siny_cosp, cosy_cosp),
    }


def topics_ready(args: argparse.Namespace) -> int:
    node = Node("clawspine_validation_topics_probe")
    received: dict[str, dict[str, Any]] = {}
    subscriptions: list[Any] = []

    for topic_name, message_type in SENSOR_TOPICS:
        def listener(message: Any, topic: str = topic_name) -> None:
            observation: dict[str, Any] = {
                "receivedAtUnixMs": int(time.time() * 1000),
            }
            if isinstance(message, Image):
                observation.update({
                    "width": int(message.width),
                    "height": int(message.height),
                    "encoding": message.encoding,
                    "bytes": len(message.data),
                })
            elif isinstance(message, Odometry):
                observation["pose"] = pose_json(message)
            received[topic] = observation

        subscriptions.append(
            node.create_subscription(message_type, topic_name, listener, SENSOR_QOS)
        )

    deadline = monotonic_deadline(args.timeout)
    ready = spin_until(node, deadline, lambda: len(received) == len(SENSOR_TOPICS))
    missing = [name for name, _ in SENSOR_TOPICS if name not in received]
    output = {
        "status": "ready" if ready else "timeout",
        "observedAtUnixMs": int(time.time() * 1000),
        "topics": received,
        "missing": missing,
    }
    atomic_write_json(args.output, output)
    node.destroy_node()
    return 0 if ready else 1


def endpoint_json(info: Any) -> dict[str, Any]:
    endpoint_gid = getattr(info, "endpoint_gid", ())
    try:
        gid = [int(value) for value in endpoint_gid]
    except TypeError:
        gid = []
    return {
        "nodeName": info.node_name,
        "nodeNamespace": info.node_namespace,
        "topicType": info.topic_type,
        "endpointGid": gid,
    }


def actuator_publisher_endpoints(node: Node) -> dict[str, list[dict[str, Any]]]:
    return {
        topic: [endpoint_json(info) for info in node.get_publishers_info_by_topic(topic)]
        for topic in ACTUATOR_TOPICS
    }


def expected_actuator_endpoints(match_file: str) -> dict[str, list[dict[str, Any]]]:
    with open(match_file, encoding="utf-8") as stream:
        reference = json.load(stream)
    reference_topics = reference.get("topics")
    if not isinstance(reference_topics, dict):
        raise ValueError("match-file does not contain a topics object")
    expected = {
        topic: reference_topics.get(topic, []) for topic in ACTUATOR_TOPICS
    }
    if not all(isinstance(endpoints, list) for endpoints in expected.values()):
        raise ValueError("match-file actuator topic endpoints must be arrays")
    return expected


def publishers(args: argparse.Namespace) -> int:
    node = Node("clawspine_validation_graph_probe")
    deadline = monotonic_deadline(args.timeout)
    stable_since: float | None = None
    latest: dict[str, list[dict[str, Any]]] = {}
    expected_endpoints: dict[str, list[dict[str, Any]]] | None = None
    if args.match_file is not None:
        expected_endpoints = expected_actuator_endpoints(args.match_file)

    def matches() -> bool:
        nonlocal stable_since, latest
        latest = actuator_publisher_endpoints(node)
        valid = all(len(endpoints) == args.expect_count for endpoints in latest.values())
        if valid and args.node_name is not None:
            valid = all(
                all(endpoint["nodeName"] == args.node_name for endpoint in endpoints)
                for endpoints in latest.values()
            )
        if valid and expected_endpoints is not None:
            valid = all(
                latest[topic] == expected_endpoints[topic] for topic in ACTUATOR_TOPICS
            )
        now = time.monotonic()
        if not valid:
            stable_since = None
            return False
        if stable_since is None:
            stable_since = now
        return now - stable_since >= args.stable_seconds

    matched = spin_until(node, deadline, matches)
    output = {
        "status": "matched" if matched else "mismatch",
        "expectedCount": args.expect_count,
        "expectedNodeName": args.node_name,
        "matchedEndpointFile": args.match_file,
        "stableSeconds": args.stable_seconds,
        "topics": latest,
    }
    atomic_write_json(args.output, output)
    node.destroy_node()
    return 0 if matched else 1


def watch_publishers(args: argparse.Namespace) -> int:
    """Continuously enforce the actuator publisher set after a stable handshake."""
    node = Node("clawspine_validation_authority_guard")
    expected_endpoints = (
        expected_actuator_endpoints(args.match_file)
        if args.match_file is not None
        else None
    )
    latest: dict[str, list[dict[str, Any]]] = {}
    stable_since: float | None = None

    def current_matches() -> bool:
        nonlocal latest
        latest = actuator_publisher_endpoints(node)
        valid = all(len(endpoints) == args.expect_count for endpoints in latest.values())
        if valid and args.node_name is not None:
            valid = all(
                all(endpoint["nodeName"] == args.node_name for endpoint in endpoints)
                for endpoints in latest.values()
            )
        if valid and expected_endpoints is not None:
            valid = all(
                latest[topic] == expected_endpoints[topic]
                for topic in ACTUATOR_TOPICS
            )
        return valid

    def ready() -> bool:
        nonlocal stable_since
        valid = current_matches()
        now = time.monotonic()
        if not valid:
            stable_since = None
            return False
        if stable_since is None:
            stable_since = now
        return now - stable_since >= args.ready_stable_seconds

    ready_ok = spin_until(node, monotonic_deadline(args.ready_timeout), ready)
    ready_value = {
        "status": "ready" if ready_ok else "timeout",
        "observedAtUnixMs": int(time.time() * 1000),
        "expectedCount": args.expect_count,
        "expectedNodeName": args.node_name,
        "matchedEndpointFile": args.match_file,
        "stableSeconds": args.ready_stable_seconds,
        "topics": latest,
    }
    atomic_write_json(args.ready_output, ready_value)
    if not ready_ok:
        atomic_write_json(args.output, {
            **ready_value,
            "status": "readiness-timeout",
        })
        node.destroy_node()
        return 1

    while rclpy.ok():
        rclpy.spin_once(node, timeout_sec=args.poll_seconds)
        if not current_matches():
            atomic_write_json(args.output, {
                "status": "authority-drift",
                "observedAtUnixMs": int(time.time() * 1000),
                "expectedCount": args.expect_count,
                "expectedNodeName": args.node_name,
                "matchedEndpointFile": args.match_file,
                "topics": latest,
            })
            node.destroy_node()
            return 1

    node.destroy_node()
    return 0


def sample_odom(args: argparse.Namespace) -> int:
    node = Node("clawspine_validation_odom_probe")
    observed: Odometry | None = None

    def listener(message: Odometry) -> None:
        nonlocal observed
        observed = message

    subscription = node.create_subscription(
        Odometry, "/odin1/odometry", listener, SENSOR_QOS
    )
    ready = spin_until(node, monotonic_deadline(args.timeout), lambda: observed is not None)
    output: dict[str, Any] = {
        "status": "observed" if ready else "timeout",
        "observedAtUnixMs": int(time.time() * 1000),
    }
    if observed is not None:
        output["pose"] = pose_json(observed)
    atomic_write_json(args.output, output)
    node.destroy_subscription(subscription)
    node.destroy_node()
    return 0 if ready else 1


def twist_is_zero(message: Twist, epsilon: float) -> bool:
    values = (
        message.linear.x,
        message.linear.y,
        message.linear.z,
        message.angular.x,
        message.angular.y,
        message.angular.z,
    )
    return all(math.isfinite(value) and abs(value) <= epsilon for value in values)


def wait_safe_stop(args: argparse.Namespace) -> int:
    node = Node("clawspine_validation_safe_stop_probe")
    zero_twist: dict[str, Any] | None = None
    stand: dict[str, Any] | None = None
    accept_after_monotonic_ns: int | None = None
    accept_after_unix_ms: int | None = None
    expected_endpoints = (
        expected_actuator_endpoints(args.match_file)
        if args.match_file is not None
        else None
    )
    if expected_endpoints is not None and not all(
        len(endpoints) == 1 for endpoints in expected_endpoints.values()
    ):
        raise ValueError("safe-stop match-file must contain exactly one publisher per actuator topic")
    latest_endpoints: dict[str, list[dict[str, Any]]] = {}
    stable_since: float | None = None

    def on_twist(message: Twist) -> None:
        nonlocal zero_twist
        received_at_monotonic_ns = time.monotonic_ns()
        if (
            accept_after_monotonic_ns is None
            or received_at_monotonic_ns < accept_after_monotonic_ns
        ):
            return
        if zero_twist is None and twist_is_zero(message, args.epsilon):
            zero_twist = {
                "receivedAtUnixMs": int(time.time() * 1000),
                "receivedAtMonotonicNs": received_at_monotonic_ns,
                "epsilon": args.epsilon,
            }

    def on_joint_state(message: JointState) -> None:
        nonlocal stand
        received_at_monotonic_ns = time.monotonic_ns()
        if (
            accept_after_monotonic_ns is None
            or received_at_monotonic_ns < accept_after_monotonic_ns
        ):
            return
        if stand is not None:
            return
        if len(message.name) != len(G1_STAND_POSITIONS):
            return
        if len(message.position) != len(message.name) or len(set(message.name)) != len(message.name):
            return
        if set(message.name) != set(G1_STAND_POSITIONS):
            return
        errors = [
            abs(float(position) - G1_STAND_POSITIONS[name])
            for name, position in zip(message.name, message.position, strict=True)
        ]
        if not all(math.isfinite(error) and error <= args.position_epsilon for error in errors):
            return
        stand = {
            "receivedAtUnixMs": int(time.time() * 1000),
            "receivedAtMonotonicNs": received_at_monotonic_ns,
            "jointCount": len(message.name),
            "positionEpsilon": args.position_epsilon,
            "maxPositionError": max(errors, default=0.0),
        }

    def on_sonic_goal(message: ByteMultiArray) -> None:
        """Accept a SONIC stop: zero navigate_cmd inside the WALK height band."""
        nonlocal zero_twist, stand
        received_at_monotonic_ns = time.monotonic_ns()
        if (
            accept_after_monotonic_ns is None
            or received_at_monotonic_ns < accept_after_monotonic_ns
        ):
            return
        if zero_twist is not None:
            return
        try:
            goal = msgpack.unpackb(bytes(bytearray(message.data)), raw=False)
        except Exception:
            return
        if not isinstance(goal, dict) or goal.get("valid") is not True:
            return
        navigate = goal.get("navigate_cmd")
        height = goal.get("base_height_command")
        if not isinstance(navigate, list) or len(navigate) != 3:
            return
        if not all(
            isinstance(value, (int, float)) and math.isfinite(value) and abs(value) <= args.epsilon
            for value in navigate
        ):
            return
        if not isinstance(height, (int, float)) or not (
            SONIC_WALK_BAND_M[0] <= height <= SONIC_WALK_BAND_M[1]
        ):
            return
        observation = {
            "receivedAtUnixMs": int(time.time() * 1000),
            "receivedAtMonotonicNs": received_at_monotonic_ns,
            "epsilon": args.epsilon,
            "baseHeightCommandM": float(height),
        }
        zero_twist = observation
        # SONIC owns joint-level control, so a balanced stand is the same
        # message rather than a separate joint command.
        stand = observation

    if ACTUATOR_TOPICS == SONIC_ACTUATOR_TOPICS:
        twist_subscription = node.create_subscription(
            ByteMultiArray, SONIC_ACTUATOR_TOPICS[0], on_sonic_goal, COMMAND_QOS
        )
        stand_subscription = twist_subscription
    else:
        twist_subscription = node.create_subscription(
            Twist, "/g1/cmd_vel", on_twist, COMMAND_QOS
        )
        stand_subscription = node.create_subscription(
            JointState, "/g1/joint_cmd", on_joint_state, COMMAND_QOS
        )

    # The actuator topics deliberately use VOLATILE durability: a late-joining
    # robot must never replay an old physical command.  Therefore the cleanup
    # subscriber must complete DDS discovery before DSH is asked to release its
    # watchdog lease and publish the one-shot zero+stand drain.
    def publishers_discovered() -> bool:
        nonlocal latest_endpoints, stable_since
        latest_endpoints = actuator_publisher_endpoints(node)
        if expected_endpoints is None:
            valid = all(len(endpoints) == 1 for endpoints in latest_endpoints.values())
        else:
            valid = all(
                latest_endpoints[topic] == expected_endpoints[topic]
                for topic in ACTUATOR_TOPICS
            )
        now = time.monotonic()
        if not valid:
            stable_since = None
            return False
        if stable_since is None:
            stable_since = now
        return now - stable_since >= args.ready_stable_seconds

    discovery_ready = spin_until(
        node,
        monotonic_deadline(args.ready_timeout),
        publishers_discovered,
    )
    if discovery_ready:
        # DSH cannot be signalled until the atomic ready file exists. Open a new
        # observation window immediately before writing it, so zero/stand
        # traffic seen during DDS discovery can never satisfy cleanup.
        accept_after_monotonic_ns = time.monotonic_ns()
        accept_after_unix_ms = int(time.time() * 1000)
    discovery = {
        "status": "ready" if discovery_ready else "timeout",
        "observedAtUnixMs": int(time.time() * 1000),
        "readyAtUnixMs": accept_after_unix_ms,
        "readyAtMonotonicNs": accept_after_monotonic_ns,
        "matchedEndpointFile": args.match_file,
        "stableSeconds": args.ready_stable_seconds,
        "topics": latest_endpoints,
    }
    if args.ready_output is not None:
        atomic_write_json(args.ready_output, discovery)
    if not discovery_ready:
        atomic_write_json(args.output, {
            "status": "publisher-discovery-timeout",
            "zeroTwist": zero_twist,
            "stand": stand,
            "publisherDiscovery": discovery,
            "acceptAfterUnixMs": accept_after_unix_ms,
            "acceptAfterMonotonicNs": accept_after_monotonic_ns,
        })
        node.destroy_subscription(twist_subscription)
        if stand_subscription is not twist_subscription:
            node.destroy_subscription(stand_subscription)
        node.destroy_node()
        return 1

    ready = spin_until(
        node,
        monotonic_deadline(args.timeout),
        lambda: zero_twist is not None and stand is not None,
    )
    output = {
        "status": "safe-stop-observed" if ready else "timeout",
        "zeroTwist": zero_twist,
        "stand": stand,
        "publisherDiscovery": discovery,
        "acceptAfterUnixMs": accept_after_unix_ms,
        "acceptAfterMonotonicNs": accept_after_monotonic_ns,
    }
    atomic_write_json(args.output, output)
    node.destroy_subscription(twist_subscription)
    if stand_subscription is not twist_subscription:
        node.destroy_subscription(stand_subscription)
    node.destroy_node()
    return 0 if ready else 1


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)

    ready = commands.add_parser("topics-ready", help="wait for all seven G1 sensor topics")
    ready.add_argument("--timeout", type=float, default=240.0)
    ready.add_argument("--output")
    ready.set_defaults(handler=topics_ready)

    graph = commands.add_parser("publishers", help="gate actuator publisher authority")
    graph.add_argument("--expect-count", type=int, required=True, choices=(0, 1))
    graph.add_argument("--node-name")
    graph.add_argument(
        "--match-file",
        help="require endpoints (including GIDs) to match a previous publishers JSON",
    )
    graph.add_argument("--stable-seconds", type=float, default=1.0)
    graph.add_argument("--timeout", type=float, default=10.0)
    graph.add_argument("--output")
    graph.add_argument(
        "--controller",
        choices=("cmd_vel", "sonic"),
        default="cmd_vel",
        help="which low-level controller owns the actuator surface for this run",
    )
    graph.set_defaults(handler=publishers)

    guard = commands.add_parser(
        "watch-publishers",
        help="continuously fail when actuator publisher count or GIDs drift",
    )
    guard.add_argument("--expect-count", type=int, required=True, choices=(0, 1))
    guard.add_argument("--node-name")
    guard.add_argument(
        "--match-file",
        help="require endpoints (including GIDs) to match a publishers JSON",
    )
    guard.add_argument("--ready-stable-seconds", type=float, default=1.0)
    guard.add_argument("--ready-timeout", type=float, default=10.0)
    guard.add_argument("--poll-seconds", type=float, default=0.1)
    guard.add_argument("--ready-output", required=True)
    guard.add_argument("--output", required=True)
    guard.add_argument(
        "--controller",
        choices=("cmd_vel", "sonic"),
        default="cmd_vel",
        help="which low-level controller owns the actuator surface for this run",
    )
    guard.set_defaults(handler=watch_publishers)

    odom = commands.add_parser("sample-odom", help="capture one odometry pose")
    odom.add_argument("--timeout", type=float, default=10.0)
    odom.add_argument("--output")
    odom.set_defaults(handler=sample_odom)

    stop = commands.add_parser(
        "wait-safe-stop", help="wait for zero Twist and a stand JointState"
    )
    stop.add_argument("--timeout", type=float, default=10.0)
    stop.add_argument(
        "--ready-timeout",
        type=float,
        default=10.0,
        help="wait for actuator publisher discovery before the stop timeout begins",
    )
    stop.add_argument(
        "--ready-stable-seconds",
        type=float,
        default=1.0,
        help="require exact actuator publisher endpoints to remain stable",
    )
    stop.add_argument(
        "--match-file",
        help="require exact actuator publisher endpoint GIDs from a publishers JSON",
    )
    stop.add_argument("--ready-output")
    stop.add_argument("--epsilon", type=float, default=1e-6)
    stop.add_argument("--position-epsilon", type=float, default=1e-4)
    stop.add_argument("--output")
    stop.add_argument(
        "--controller",
        choices=("cmd_vel", "sonic"),
        default="cmd_vel",
        help="which low-level controller owns the actuator surface for this run",
    )
    stop.set_defaults(handler=wait_safe_stop)

    return parser


def main() -> int:
    args = build_parser().parse_args()
    if getattr(args, "stable_seconds", 0.0) < 0:
        raise ValueError("stable-seconds cannot be negative")
    if getattr(args, "ready_stable_seconds", 0.0) < 0:
        raise ValueError("ready-stable-seconds cannot be negative")
    poll_seconds = getattr(args, "poll_seconds", None)
    if poll_seconds is not None and (
        not math.isfinite(poll_seconds) or poll_seconds <= 0
    ):
        raise ValueError("poll-seconds must be a positive finite number")
    for option in ("epsilon", "position_epsilon"):
        value = getattr(args, option, None)
        if value is not None and (not math.isfinite(value) or value < 0):
            raise ValueError(f"{option.replace('_', '-')} must be finite and non-negative")
    _apply_controller(args)
    rclpy.init(args=None)
    try:
        return int(args.handler(args))
    finally:
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # keep shell diagnostics compact and actionable
        print(f"clawspine ROS probe failed: {error}", file=sys.stderr)
        raise SystemExit(2) from error
