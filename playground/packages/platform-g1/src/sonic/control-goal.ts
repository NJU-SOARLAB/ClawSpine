import {
  G1_MAX_ANGULAR_SPEED_RAD_S,
  G1_MAX_LINEAR_SPEED_M_S,
} from "../g1-constants.js";
import type { TwistMessage } from "../ros-port.js";
import { encodeMsgpack, type MsgpackValue } from "./msgpack.js";

/**
 * NVIDIA GEAR SONIC `ControlGoalMsg` construction.
 *
 * SONIC is a whole-body behaviour policy: its C++ deployment owns the encoder,
 * decoder, kinematic planner, PD loop and joint limits. ClawSpine's role at this
 * boundary is exactly the role it had with a velocity controller — publish a
 * validated, bounded intent — so the same last-line Twist validation still gates
 * every message and nothing here computes joint targets.
 *
 * Wire contract (`ControlPolicy/upper_body_pose`, `std_msgs/ByteMultiArray`
 * carrying msgpack), from `gear_sonic_deploy` `ros2_input_handler.hpp`:
 *
 *   navigate_cmd          double[3]  [lin_vel_x, lin_vel_y, ang_vel_z]
 *   wrist_pose            double[14] left + right [x,y,z,qw,qx,qy,qz]
 *   left_wrist_after_ik   double[16] row-major 4x4
 *   right_wrist_after_ik  double[16] row-major 4x4
 *   head_after_ik         double[16] row-major 4x4
 *   left_wrist            double[16] row-major 4x4 (non-IK)
 *   right_wrist           double[16] row-major 4x4 (non-IK)
 *   left_hand_joint       double[7]
 *   right_hand_joint      double[7]
 *   base_height_command   double     selects WALK / SQUAT / KNEEL
 *   toggle_policy_action  bool       edge-triggered start/stop
 *   locomotion_mode       int        0 = slow walk at commanded speed,
 *                                    1 = fast walk at SONIC's default speed
 *   ros_timestamp         double     seconds
 *   valid                 bool
 */

/** SONIC base height bands, from the deployment handler's documented table. */
export const SONIC_HEIGHT_BANDS = Object.freeze({
  walk: Object.freeze({ minM: 0.72, maxM: 0.88 }),
  squat: Object.freeze({ minM: 0.5, maxM: 0.72 }),
  kneel: Object.freeze({ minM: 0.1, maxM: 0.5 }),
});

/** Nominal standing height inside the WALK band; also the stop posture. */
export const SONIC_DEFAULT_BASE_HEIGHT_M = 0.78;

export type SonicPosture = "walk" | "squat" | "kneel";

export type SonicLocomotionMode = "commanded-speed" | "default-speed";

const IDENTITY_MATRIX_4X4: readonly number[] = Object.freeze([
  1, 0, 0, 0,
  0, 1, 0, 0,
  0, 0, 1, 0,
  0, 0, 0, 1,
]);
const NEUTRAL_WRIST_POSE: readonly number[] = Object.freeze([
  0, 0, 0, 1, 0, 0, 0,
  0, 0, 0, 1, 0, 0, 0,
]);
const CLOSED_HAND: readonly number[] = Object.freeze([0, 0, 0, 0, 0, 0, 0]);

export class SonicCommandValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SonicCommandValidationError";
  }
}

export interface SonicControlGoal {
  /** Base velocity intent; the same bounds a Twist command must satisfy. */
  readonly linearXMs: number;
  readonly linearYMs: number;
  readonly angularZRadS: number;
  readonly baseHeightM: number;
  readonly locomotionMode: SonicLocomotionMode;
  /** Edge-triggered request to start or stop SONIC's control loop. */
  readonly togglePolicyAction: boolean;
  readonly rosTimestampSeconds: number;
  /**
   * Optional upper-body targets for mobile manipulation. Absent means the
   * neutral identity pose, which SONIC treats as "no upper-body request";
   * ClawSpine never synthesises a wrist target it was not given.
   */
  readonly leftWristMatrix?: readonly number[];
  readonly rightWristMatrix?: readonly number[];
  readonly headMatrix?: readonly number[];
  readonly wristPose?: readonly number[];
  readonly leftHandJoints?: readonly number[];
  readonly rightHandJoints?: readonly number[];
}

function assertFinite(name: string, value: number): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SonicCommandValidationError(`${name} must be finite`);
  }
}

function assertVector(name: string, value: readonly number[] | undefined, length: number): void {
  if (value === undefined) return;
  if (value.length !== length) {
    throw new SonicCommandValidationError(`${name} must have exactly ${length} values`);
  }
  for (const [index, entry] of value.entries()) assertFinite(`${name}[${index}]`, entry);
}

export function postureForHeight(baseHeightM: number): SonicPosture | undefined {
  for (const [posture, band] of Object.entries(SONIC_HEIGHT_BANDS)) {
    if (baseHeightM >= band.minM && baseHeightM <= band.maxM) return posture as SonicPosture;
  }
  return undefined;
}

/**
 * Last-line validation before a whole-body controller sees the intent. The
 * velocity bounds are the platform's existing G1 limits, so switching the
 * low-level controller cannot widen what a principal may command.
 */
export function assertValidSonicControlGoal(goal: SonicControlGoal): void {
  assertFinite("linearXMs", goal.linearXMs);
  assertFinite("linearYMs", goal.linearYMs);
  assertFinite("angularZRadS", goal.angularZRadS);
  assertFinite("baseHeightM", goal.baseHeightM);
  assertFinite("rosTimestampSeconds", goal.rosTimestampSeconds);
  if (Math.abs(goal.linearXMs) > G1_MAX_LINEAR_SPEED_M_S
    || Math.abs(goal.linearYMs) > G1_MAX_LINEAR_SPEED_M_S) {
    throw new SonicCommandValidationError(
      `linear x/y must not exceed ${G1_MAX_LINEAR_SPEED_M_S} m/s`,
    );
  }
  if (Math.abs(goal.angularZRadS) > G1_MAX_ANGULAR_SPEED_RAD_S) {
    throw new SonicCommandValidationError(
      `angular z must not exceed ${G1_MAX_ANGULAR_SPEED_RAD_S} rad/s`,
    );
  }
  if (postureForHeight(goal.baseHeightM) === undefined) {
    throw new SonicCommandValidationError(
      `baseHeightM ${goal.baseHeightM} is outside every SONIC posture band`,
    );
  }
  if (goal.rosTimestampSeconds < 0) {
    throw new SonicCommandValidationError("rosTimestampSeconds must not be negative");
  }
  // A static posture cannot also be a base velocity request: SONIC would track
  // a squat/kneel reference while the planner is asked to translate.
  const posture = postureForHeight(goal.baseHeightM);
  const moving = goal.linearXMs !== 0 || goal.linearYMs !== 0 || goal.angularZRadS !== 0;
  if (posture !== "walk" && moving) {
    throw new SonicCommandValidationError(
      `base velocity is only valid in the WALK height band, not ${posture}`,
    );
  }
  assertVector("leftWristMatrix", goal.leftWristMatrix, 16);
  assertVector("rightWristMatrix", goal.rightWristMatrix, 16);
  assertVector("headMatrix", goal.headMatrix, 16);
  assertVector("wristPose", goal.wristPose, 14);
  assertVector("leftHandJoints", goal.leftHandJoints, 7);
  assertVector("rightHandJoints", goal.rightHandJoints, 7);
}

/** Build the msgpack map exactly as SONIC's ROS 2 input handler parses it. */
export function sonicControlGoalMap(goal: SonicControlGoal): Record<string, MsgpackValue> {
  assertValidSonicControlGoal(goal);
  const leftWrist = goal.leftWristMatrix ?? IDENTITY_MATRIX_4X4;
  const rightWrist = goal.rightWristMatrix ?? IDENTITY_MATRIX_4X4;
  const head = goal.headMatrix ?? IDENTITY_MATRIX_4X4;
  return {
    navigate_cmd: [goal.linearXMs, goal.linearYMs, goal.angularZRadS],
    wrist_pose: [...(goal.wristPose ?? NEUTRAL_WRIST_POSE)],
    left_wrist_after_ik: [...leftWrist],
    right_wrist_after_ik: [...rightWrist],
    head_after_ik: [...head],
    left_wrist: [...leftWrist],
    right_wrist: [...rightWrist],
    left_hand_joint: [...(goal.leftHandJoints ?? CLOSED_HAND)],
    right_hand_joint: [...(goal.rightHandJoints ?? CLOSED_HAND)],
    base_height_command: goal.baseHeightM,
    toggle_policy_action: goal.togglePolicyAction,
    locomotion_mode: goal.locomotionMode === "default-speed" ? 1 : 0,
    ros_timestamp: goal.rosTimestampSeconds,
    valid: true,
  };
}

export function encodeSonicControlGoal(goal: SonicControlGoal): Uint8Array {
  return encodeMsgpack(sonicControlGoalMap(goal));
}

export interface SonicGoalFromTwistOptions {
  readonly baseHeightM?: number;
  readonly locomotionMode?: SonicLocomotionMode;
  readonly togglePolicyAction?: boolean;
  readonly rosTimestampSeconds: number;
}

/**
 * Translate a validated G1 Twist into a SONIC goal. `linear.z` and angular
 * x/y stay unsupported exactly as on the velocity path, so a caller cannot gain
 * new degrees of freedom by the controller swap alone.
 */
export function sonicGoalFromTwist(
  twist: TwistMessage,
  options: SonicGoalFromTwistOptions,
): SonicControlGoal {
  for (const [name, value] of [
    ["linear.x", twist?.linear?.x],
    ["linear.y", twist?.linear?.y],
    ["linear.z", twist?.linear?.z],
    ["angular.x", twist?.angular?.x],
    ["angular.y", twist?.angular?.y],
    ["angular.z", twist?.angular?.z],
  ] as const) {
    assertFinite(name, value as number);
  }
  if (twist.linear.z !== 0 || twist.angular.x !== 0 || twist.angular.y !== 0) {
    throw new SonicCommandValidationError(
      "G1 base commands only support linear x/y and angular z",
    );
  }
  return {
    linearXMs: twist.linear.x,
    linearYMs: twist.linear.y,
    angularZRadS: twist.angular.z,
    baseHeightM: options.baseHeightM ?? SONIC_DEFAULT_BASE_HEIGHT_M,
    locomotionMode: options.locomotionMode ?? "commanded-speed",
    togglePolicyAction: options.togglePolicyAction ?? false,
    rosTimestampSeconds: options.rosTimestampSeconds,
  };
}

/** The zero-velocity nominal-stand goal used by every stop path. */
export function sonicStopGoal(rosTimestampSeconds: number): SonicControlGoal {
  return {
    linearXMs: 0,
    linearYMs: 0,
    angularZRadS: 0,
    baseHeightM: SONIC_DEFAULT_BASE_HEIGHT_M,
    locomotionMode: "commanded-speed",
    togglePolicyAction: false,
    rosTimestampSeconds,
  };
}
