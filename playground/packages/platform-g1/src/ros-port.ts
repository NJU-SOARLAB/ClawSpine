import { performance } from "node:perf_hooks";

export type RosReliability = "best_effort" | "reliable";
export type RosDurability = "volatile" | "transient_local";

export interface RosQosProfile {
  readonly reliability: RosReliability;
  readonly durability: RosDurability;
  readonly history: "keep_last";
  readonly depth: number;
}

export interface RosTopic<T> {
  readonly name: string;
  readonly type: string;
  readonly qos: RosQosProfile;
  /** Compile-time carrier only. */
  readonly __message?: T;
}

export interface RosSubscription {
  close(): void | Promise<void>;
}

export interface RosPublisher<T> {
  readonly topic: RosTopic<T>;
  publish(message: T): void | Promise<void>;
  close(): void | Promise<void>;
}

/** Injectable boundary used by tests and by the production rclnodejs adapter. */
export interface RosPort {
  start(): Promise<void>;
  subscribe<T>(topic: RosTopic<T>, listener: (message: T) => void): Promise<RosSubscription>;
  createPublisher<T>(topic: RosTopic<T>): Promise<RosPublisher<T>>;
  close(): Promise<void>;
}

export interface Vector3 {
  x: number;
  y: number;
  z: number;
}

export interface Quaternion {
  x: number;
  y: number;
  z: number;
  w: number;
}

export interface Header {
  stamp?: { sec: number; nanosec: number };
  frame_id?: string;
}

export interface JointStateMessage {
  header?: Header;
  name: string[];
  position: number[];
  velocity: number[];
  effort: number[];
}

export interface ImuMessage {
  header?: Header;
  orientation: Quaternion;
  angular_velocity: Vector3;
  linear_acceleration: Vector3;
}

export interface BatteryStateMessage {
  header?: Header;
  percentage: number;
  voltage: number;
  current: number;
  present?: boolean;
}

export interface ImageMessage {
  header?: Header;
  width: number;
  height: number;
  encoding: string;
  /** ROS sensor_msgs/Image byte order: 0 = little endian, 1 = big endian. */
  is_bigendian: 0 | 1;
  /** Full row stride in bytes, including any row padding. */
  step: number;
  data: Uint8Array | readonly number[];
}

export interface CameraInfoMessage {
  header?: Header;
  width: number;
  height: number;
  distortion_model?: string;
  d: number[];
  k: number[];
  r: number[];
  p: number[];
}

export interface OdometryMessage {
  header?: Header;
  child_frame_id?: string;
  pose: { pose: { position: Vector3; orientation: Quaternion } };
  twist?: { twist: { linear: Vector3; angular: Vector3 } };
}

export interface TwistMessage {
  linear: Vector3;
  angular: Vector3;
}

/**
 * `std_msgs/ByteMultiArray`. The layout stays a single unlabelled dimension:
 * SONIC's input handler reads `data` as one opaque msgpack blob and ignores the
 * multiarray metadata.
 */
export interface ByteMultiArrayMessage {
  layout?: {
    dim?: Array<{ label: string; size: number; stride: number }>;
    data_offset?: number;
  };
  data: Uint8Array | readonly number[];
}

export function zeroTwist(): TwistMessage {
  return {
    linear: { x: 0, y: 0, z: 0 },
    angular: { x: 0, y: 0, z: 0 },
  };
}

export interface Clock {
  nowMs(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export class SystemClock implements Clock {
  nowMs(): number {
    // Anchor a monotonic process clock to an epoch once. NTP/wall-clock
    // rollback must not make a stale sensor or watchdog lease look fresh.
    return Math.floor(performance.timeOrigin + performance.now());
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(abortReason(signal));
    return new Promise<void>((resolve, reject) => {
      const complete = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const timer = setTimeout(complete, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(signal === undefined ? new Error("Operation aborted") : abortReason(signal));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Operation aborted", "AbortError");
}
