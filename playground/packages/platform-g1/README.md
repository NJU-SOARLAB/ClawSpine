# `@clawspine/platform-g1`

Unitree G1 platform plugin for ClawSpine. It adapts the existing G1 ROS 2 bridge contract to the framework-neutral `@clawspine/core` tool interfaces; it does not contain an agent loop, DeepSeek Harness code, or OpenClaw coupling.

## Runtime shape

Production uses two processes:

1. `clawspine-g1-watchdog` is the only owner of the `/g1/cmd_vel` and `/g1/joint_cmd` ROS publishers. It holds the process-wide actuator authority and accepts exactly one IPC lease.
2. The ClawSpine process subscribes to sensors through `RclNodejsRosPort` and sends actuator requests through `WatchdogClientChannel`.

The client heartbeats every 100 ms. The Unix socket is owner-only (`0600`), a live socket is never unlinked, and a second watchdog cannot start its actuator publishers. If a lease is silent for 1,000 ms, or its socket disconnects, the watchdog directly publishes a zero `Twist` and the G1 standing `JointState`. This watchdog is process/IPC liveness only; it is not an LLM or semantic safety decision. Cancellation is cooperative end-to-end: the `AbortSignal` reaches actuator IPC, and a locomotion handler does not settle until its zero/stand command has settled. Immediate `zero_and_stand` interrupts and drains an active motion before returning.

`DirectRosActuatorChannel` exists for tests and controlled deployments. The production factory always selects the out-of-process watchdog channel.

## ROS contract

The topics match `g1_humanoid/bridge.py` exactly, including the existing depth-topic spelling.

| Direction | Topic | Type | QoS |
|---|---|---|---|
| subscribe | `/g1/joint_states` | `sensor_msgs/msg/JointState` | best effort, volatile, depth 10 |
| subscribe | `/g1/imu` | `sensor_msgs/msg/Imu` | best effort, volatile, depth 10 |
| subscribe | `/g1/battery` | `sensor_msgs/msg/BatteryState` | best effort, volatile, depth 10 |
| subscribe | `/odin1/image_undistort/image_raw` | `sensor_msgs/msg/Image` | best effort, volatile, depth 10 |
| subscribe | `/odin1/depth_img_competetion/image_raw` | `sensor_msgs/msg/Image` | best effort, volatile, depth 10 |
| subscribe | `/odin1/image_undistort/camera_info` | `sensor_msgs/msg/CameraInfo` | best effort, volatile, depth 10 |
| subscribe | `/odin1/odometry` | `nav_msgs/msg/Odometry` | best effort, volatile, depth 10 |
| publish | `/g1/cmd_vel` | `geometry_msgs/msg/Twist` | reliable, volatile, depth 10 |
| publish | `/g1/joint_cmd` | `sensor_msgs/msg/JointState` | reliable, volatile, depth 10 |

Tools:

- Read-only: `get_joint_states`, `get_imu`, `get_battery`, `get_pose`, `get_camera_rgb`, `get_camera_depth`, `get_camera_info`.
- Low Reflex (`priorityTier: "low-reflex"`): `walk_to`, `turn_to`. Both run a 50 Hz closed loop and emit 25/50/75% progress plus completed/failed/cancelled terminal events.
- Independent safety path: `zero_and_stand` (`classification: "emergency"`, no ordinary resource lock). It is still a physical actuator command and therefore advertises `isConcurrencySafe: false`.

`walk_to(x, y)` uses the robot body frame: positive x is forward and positive y is left. The start pose converts that displacement to a world-frame target; every control tick converts the remaining world error back into the current body frame.

## RGB, depth and freshness

`sensor_msgs/Image.step` and `is_bigendian` are part of the platform contract. Camera storage is latest-only: every callback replaces the prior frame for that sensor, so 30 Hz camera input does not accumulate a frame history.

`get_camera_rgb` returns the original ROS bytes for exactly `step * height` bytes as `data_base64`. Because these are not transcoded to JPEG or PNG, `mime_type` is truthfully `application/octet-stream`. The framework-neutral `attachment_suggestion` says which field contains the base64, its transfer encoding, media category, and a suggested `.raw` filename; it is plain JSON and does not import or depend on any Harness attachment type.

`get_camera_depth` accepts these encodings (case-insensitively) and emits their canonical spelling:

| Encoding | Pixel representation | Source unit | Valid pixel |
|---|---|---|---|
| `16UC1` | unsigned 16-bit integer | millimetres | value > 0 |
| `mono16` | unsigned 16-bit integer | millimetres | value > 0 |
| `32FC1` | IEEE-754 float32 | metres | finite value > 0 |

Rows are decoded independently using `step`, so padding bytes are never counted as pixels. `is_bigendian` selects the byte order for every 16-bit or 32-bit value. Zero, negative float values, NaN, and either infinity are excluded. `stats` reports `min_m`, `max_m`, online `mean_m`, `valid_count`, and `invalid_count`; when no pixel is valid, the three metric statistics are `null`. Statistics are not clamped.

The configured visualization range is `near_m = 0.1` and `far_m = 10`. `depth_mapping` describes the inverse-depth normalization `clamp((1/Z - 1/far) / (1/near - 1/far), 0, 1)`: near maps to 1, far maps to 0, and invalid pixels map to 0. The method keeps the original bounded frame as `raw_data_base64`; it does not claim that those raw bytes are already normalized pixels.

RGB and depth raw output is limited to 4 MiB. Non-positive/non-integer dimensions, invalid endian flags, insufficient `step`, truncated data, non-uint8 array values, unknown depth encodings, and frames above the limit fail immediately with `ImageFrameError`; no encoding is guessed.

`platform.topicHealthSnapshot()` evaluates every entry in `G1_ROBOT_PROFILE.topicFreshness` against local receive time and returns per-topic `fresh`, `stale`, or `missing` status plus explicit `missingTopics` and `staleTopics` arrays. A reading exactly at its configured maximum age is fresh; it becomes stale when its age is greater than the limit. This is transport liveness, not validation of the ROS header timestamp or sensor contents.

## Production startup

Node.js 24 is required. `rclnodejs@2.1.1` is an optional peer so portable CI does not install or build native ROS bindings. Install it only on the ROS host, after sourcing the ROS 2 environment.

```bash
source /opt/ros/<distro>/setup.bash
pnpm add rclnodejs@2.1.1
clawspine-g1-watchdog --socket /tmp/clawspine-g1-watchdog.sock
```

When a DSH profile installs this package through a development link, that profile
may own the optional native peer while the source workspace does not. The trusted
launcher sets `CLAWSPINE_RCLNODEJS_RESOLVE_FROM` to the absolute path of the
profile's existing `package.json`. Only the `rclnodejs` lookup uses this anchor;
the loaded peer must be exactly `2.1.1`, and its physical entry is imported so
native/transitive dependencies resolve from its own installation. Invalid anchors
fail explicitly. Without the variable, normal package-local resolution applies.
This does not require process-wide `--preserve-symlinks` flags, which interfere
with DSH's platform-specific native session persistence addon.

Then compose the platform in the ClawSpine process:

```ts
import { createProductionG1Platform } from "@clawspine/platform-g1";

const platform = createProductionG1Platform({
  watchdogSocketPath: "/tmp/clawspine-g1-watchdog.sock",
});
await platform.start();
```

For observation-only rollout, use `{ shadow: true }`. Shadow mode creates all sensor subscriptions but never starts an actuator channel or creates a command publisher.

## Boundary

This package depends on `@clawspine/core` as a peer and development link; core contracts are not copied. Spatial RAG is deliberately outside this platform boundary: the package never imports or resolves `g1_humanoid/spatial_rag`, and camera tools only return the latest ROS payload/calibration.

Portable CI exercises the real adapter API through an injected rclnodejs-compatible module and fake ROS transport. It does not prove DDS interoperability, native `rclnodejs` installation, camera-driver encoding fidelity, or motion on a physical G1; those remain ROS-host and hardware acceptance checks.
