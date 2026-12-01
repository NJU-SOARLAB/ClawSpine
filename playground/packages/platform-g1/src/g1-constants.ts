import type { JointStateMessage } from "./ros-port.js";

export const G1_JOINT_NAMES = Object.freeze([
  "left_hip_pitch", "left_hip_roll", "left_hip_yaw",
  "left_knee", "left_ankle_pitch", "left_ankle_roll",
  "right_hip_pitch", "right_hip_roll", "right_hip_yaw",
  "right_knee", "right_ankle_pitch", "right_ankle_roll",
  "waist_yaw", "waist_roll", "waist_pitch",
  "left_shoulder_pitch", "left_shoulder_roll", "left_shoulder_yaw",
  "left_elbow", "left_wrist_roll", "left_wrist_pitch", "left_wrist_yaw",
  "right_shoulder_pitch", "right_shoulder_roll", "right_shoulder_yaw",
  "right_elbow", "right_wrist_roll", "right_wrist_pitch", "right_wrist_yaw",
] as const);

export const G1_MAX_LINEAR_SPEED_M_S = 1.5;
export const G1_MAX_ANGULAR_SPEED_RAD_S = 1.5;
export const G1_CONTROL_HZ = 50;
export const G1_CONTROL_PERIOD_MS = 1_000 / G1_CONTROL_HZ;
export const G1_WATCHDOG_TIMEOUT_MS = 1_000;
export const G1_DEPTH_NEAR_M = 0.1;
export const G1_DEPTH_FAR_M = 10;
/** Covers the configured 1280 x 736 RGB(A) frame while bounding tool output. */
export const G1_MAX_RAW_IMAGE_BYTES = 4 * 1024 * 1024;

/** Standing pose from LeggedLab's G1_CFG initial articulation state. */
export function standJointState(): JointStateMessage {
  const positions = G1_JOINT_NAMES.map((name) => {
    if (name.endsWith("hip_pitch")) return -0.2;
    if (name.endsWith("knee")) return 0.42;
    if (name.endsWith("ankle_pitch")) return -0.23;
    if (name.endsWith("elbow")) return 0.87;
    if (name === "left_shoulder_roll") return 0.18;
    if (name === "right_shoulder_roll") return -0.18;
    if (name.endsWith("shoulder_pitch")) return 0.35;
    return 0;
  });
  return {
    header: { frame_id: "base_link" },
    name: [...G1_JOINT_NAMES],
    position: positions,
    velocity: G1_JOINT_NAMES.map(() => 0),
    effort: G1_JOINT_NAMES.map(() => 0),
  };
}
