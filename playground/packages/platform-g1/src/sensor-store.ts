import type { JsonObject } from "@clawspine/core";
import {
  G1_DEPTH_FAR_M,
  G1_DEPTH_NEAR_M,
  G1_MAX_RAW_IMAGE_BYTES,
} from "./g1-constants.js";
import { quaternionToRpy, quaternionToYaw } from "./math.js";
import type {
  BatteryStateMessage,
  CameraInfoMessage,
  Clock,
  ImageMessage,
  ImuMessage,
  JointStateMessage,
  OdometryMessage,
} from "./ros-port.js";

export type G1SensorKind =
  | "joint_states"
  | "imu"
  | "battery"
  | "rgb_image"
  | "depth_image"
  | "camera_info"
  | "odometry";

interface Reading<T> {
  readonly message: T;
  readonly receivedAtMs: number;
}

export class SensorUnavailableError extends Error {
  constructor(readonly sensor: G1SensorKind) {
    super(`No G1 ${sensor} reading is available`);
    this.name = "SensorUnavailableError";
  }
}

export type ImageFrameErrorCode =
  | "INVALID_DIMENSIONS"
  | "INVALID_ENDIAN"
  | "INVALID_STEP"
  | "INVALID_DATA"
  | "FRAME_TOO_LARGE"
  | "TRUNCATED_FRAME"
  | "UNSUPPORTED_DEPTH_ENCODING";

/** A malformed image is rejected instead of being guessed or partially decoded. */
export class ImageFrameError extends Error {
  constructor(readonly code: ImageFrameErrorCode, message: string) {
    super(message);
    this.name = "ImageFrameError";
  }
}

export class G1SensorStore {
  readonly #clock: Clock;
  readonly #readings = new Map<G1SensorKind, Reading<unknown>>();
  readonly #odomWaiters = new Set<(message: OdometryMessage) => void>();

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  update<T>(sensor: G1SensorKind, message: T): void {
    const cloned = cloneMessage(message);
    this.#readings.set(sensor, { message: cloned, receivedAtMs: this.#clock.nowMs() });
    if (sensor === "odometry") {
      for (const resolve of this.#odomWaiters) resolve(cloned as OdometryMessage);
      this.#odomWaiters.clear();
    }
  }

  ageMs(sensor: G1SensorKind): number | undefined {
    const reading = this.#readings.get(sensor);
    return reading === undefined ? undefined : Math.max(0, this.#clock.nowMs() - reading.receivedAtMs);
  }

  nowMs(): number {
    return this.#clock.nowMs();
  }

  receivedAtMs(sensor: G1SensorKind): number | undefined {
    return this.#readings.get(sensor)?.receivedAtMs;
  }

  jointStates(requested: readonly string[] = []): JsonObject {
    const reading = this.#require<JointStateMessage>("joint_states");
    const message = reading.message;
    const wanted = requested.length === 0 ? message.name : requested;
    const states: JsonObject = {};
    for (const name of wanted) {
      const index = message.name.indexOf(name);
      if (index < 0) continue;
      states[name] = {
        position_rad: message.position[index] ?? 0,
        velocity_rad_s: message.velocity[index] ?? 0,
        torque_nm: message.effort[index] ?? 0,
      };
    }
    return {
      joint_states: states,
      num_joints: Object.keys(states).length,
      timestamp_ms: reading.receivedAtMs,
    };
  }

  imu(): JsonObject {
    const reading = this.#require<ImuMessage>("imu");
    const message = reading.message;
    const rpy = quaternionToRpy(message.orientation);
    return {
      quaternion: vector4(message.orientation),
      angular_velocity: vector3(message.angular_velocity),
      linear_acceleration: vector3(message.linear_acceleration),
      rpy_rad: [...rpy],
      timestamp_ms: reading.receivedAtMs,
    };
  }

  battery(): JsonObject {
    const reading = this.#require<BatteryStateMessage>("battery");
    const message = reading.message;
    return {
      percentage: message.percentage <= 1 ? message.percentage * 100 : message.percentage,
      voltage: message.voltage,
      current: message.current,
      present: message.present ?? true,
      timestamp_ms: reading.receivedAtMs,
    };
  }

  pose(): JsonObject {
    const reading = this.#require<OdometryMessage>("odometry");
    const pose = reading.message.pose.pose;
    const yaw = quaternionToYaw(pose.orientation);
    return {
      x: pose.position.x,
      y: pose.position.y,
      z: pose.position.z,
      yaw_rad: yaw,
      yaw_deg: yaw * 180 / Math.PI,
      quaternion: vector4(pose.orientation),
      frame: "world",
      timestamp_ms: reading.receivedAtMs,
    };
  }

  odometry(): OdometryMessage {
    return cloneMessage(this.#require<OdometryMessage>("odometry").message);
  }

  async waitForOdometry(signal?: AbortSignal): Promise<OdometryMessage> {
    const current = this.#readings.get("odometry") as Reading<OdometryMessage> | undefined;
    if (current !== undefined) return cloneMessage(current.message);
    if (signal?.aborted === true) throw signal.reason;
    return new Promise<OdometryMessage>((resolve, reject) => {
      const complete = (message: OdometryMessage): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(cloneMessage(message));
      };
      const onAbort = (): void => {
        this.#odomWaiters.delete(complete);
        reject(signal?.reason);
      };
      this.#odomWaiters.add(complete);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Compatibility dispatcher; named readers expose the precise RGB/depth ABI. */
  image(kind: "rgb_image" | "depth_image"): JsonObject {
    return kind === "rgb_image" ? this.rgbImage() : this.depthImage();
  }

  rgbImage(): JsonObject {
    const reading = this.#require<ImageMessage>("rgb_image");
    const message = reading.message;
    const frame = rawFrame(message, rgbBytesPerPixel(message.encoding));
    const mimeType = "application/octet-stream";
    const suggestedFilename = `g1-rgb-${reading.receivedAtMs}-${safeEncoding(message.encoding)}.raw`;
    return {
      format: "ros_raw_image",
      width: message.width,
      height: message.height,
      encoding: message.encoding,
      step: message.step,
      is_bigendian: message.is_bigendian,
      mime_type: mimeType,
      byte_length: frame.byteLength,
      data_base64: frame.toString("base64"),
      attachment_suggestion: {
        media_type: "image",
        mime_type: mimeType,
        transfer_encoding: "base64",
        data_field: "data_base64",
        suggested_filename: suggestedFilename,
      },
      timestamp_ms: reading.receivedAtMs,
    };
  }

  depthImage(): JsonObject {
    const reading = this.#require<ImageMessage>("depth_image");
    const message = reading.message;
    const encoding = depthEncoding(message.encoding);
    const bytesPerPixel = encoding === "32FC1" ? 4 : 2;
    const frame = rawFrame(message, bytesPerPixel);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const littleEndian = message.is_bigendian === 0;
    const pixelCount = message.width * message.height;
    let validCount = 0;
    let minM = Number.POSITIVE_INFINITY;
    let maxM = Number.NEGATIVE_INFINITY;
    let meanM = 0;

    for (let row = 0; row < message.height; row += 1) {
      const rowOffset = row * message.step;
      for (let column = 0; column < message.width; column += 1) {
        const offset = rowOffset + column * bytesPerPixel;
        const depthM = encoding === "32FC1"
          ? view.getFloat32(offset, littleEndian)
          : view.getUint16(offset, littleEndian) / 1_000;
        if (!Number.isFinite(depthM) || depthM <= 0) continue;
        validCount += 1;
        minM = Math.min(minM, depthM);
        maxM = Math.max(maxM, depthM);
        // Online mean avoids overflowing a sum on malformed but finite float frames.
        meanM += (depthM - meanM) / validCount;
      }
    }

    const rawMimeType = "application/octet-stream";
    return {
      format: "ros_raw_depth",
      width: message.width,
      height: message.height,
      encoding,
      source_encoding: message.encoding,
      step: message.step,
      is_bigendian: message.is_bigendian,
      unit: "m",
      source_unit: encoding === "32FC1" ? "m" : "mm",
      near_m: G1_DEPTH_NEAR_M,
      far_m: G1_DEPTH_FAR_M,
      stats: {
        min_m: validCount === 0 ? null : minM,
        max_m: validCount === 0 ? null : maxM,
        mean_m: validCount === 0 ? null : meanM,
        valid_count: validCount,
        invalid_count: pixelCount - validCount,
      },
      depth_mapping: {
        kind: "inverse_depth",
        formula: "normalized = clamp((1/Z - 1/far) / (1/near - 1/far), 0, 1)",
        input_unit: "m",
        output_range: [0, 1],
        near_m: G1_DEPTH_NEAR_M,
        far_m: G1_DEPTH_FAR_M,
        near_value: 1,
        far_value: 0,
        invalid_value: 0,
      },
      raw_mime_type: rawMimeType,
      raw_byte_length: frame.byteLength,
      raw_data_base64: frame.toString("base64"),
      raw_attachment_suggestion: {
        media_type: "depth",
        mime_type: rawMimeType,
        transfer_encoding: "base64",
        data_field: "raw_data_base64",
        suggested_filename: `g1-depth-${reading.receivedAtMs}-${safeEncoding(encoding)}.raw`,
      },
      timestamp_ms: reading.receivedAtMs,
    };
  }

  cameraInfo(): JsonObject {
    const reading = this.#require<CameraInfoMessage>("camera_info");
    const message = reading.message;
    return {
      width: message.width,
      height: message.height,
      distortion_model: message.distortion_model ?? "",
      D: [...message.d],
      K: [...message.k],
      R: [...message.r],
      P: [...message.p],
      timestamp_ms: reading.receivedAtMs,
    };
  }

  /**
   * Narrow read-only view of the latest raw message.
   *
   * The named readers above return annotated JSON projections that base64 the
   * frame body; in-process geometry work must not pay that round trip. The
   * returned message is the stored instance and must be treated as immutable.
   */
  latest<T>(sensor: G1SensorKind): Reading<T> | undefined {
    return this.#readings.get(sensor) as Reading<T> | undefined;
  }

  #require<T>(sensor: G1SensorKind): Reading<T> {
    const reading = this.#readings.get(sensor) as Reading<T> | undefined;
    if (reading === undefined) throw new SensorUnavailableError(sensor);
    return reading;
  }
}

function vector3(value: { x: number; y: number; z: number }): number[] {
  return [value.x, value.y, value.z];
}

function vector4(value: { x: number; y: number; z: number; w: number }): number[] {
  return [value.x, value.y, value.z, value.w];
}

function cloneMessage<T>(message: T): T {
  return structuredClone(message);
}

type SupportedDepthEncoding = "16UC1" | "mono16" | "32FC1";

function depthEncoding(encoding: string): SupportedDepthEncoding {
  switch (encoding.trim().toLowerCase()) {
    case "16uc1": return "16UC1";
    case "mono16": return "mono16";
    case "32fc1": return "32FC1";
    default:
      throw new ImageFrameError(
        "UNSUPPORTED_DEPTH_ENCODING",
        `Unsupported G1 depth encoding '${encoding}'; expected 16UC1, mono16 or 32FC1`,
      );
  }
}

function rgbBytesPerPixel(encoding: string): number {
  switch (encoding.trim().toLowerCase()) {
    case "rgb8":
    case "bgr8": return 3;
    case "rgba8":
    case "bgra8": return 4;
    case "mono16":
    case "16uc1":
    case "yuv422":
    case "yuv422_yuy2": return 2;
    default: return 1;
  }
}

function rawFrame(message: ImageMessage, bytesPerPixel: number): Buffer {
  if (!Number.isSafeInteger(message.width) || message.width <= 0
    || !Number.isSafeInteger(message.height) || message.height <= 0) {
    throw new ImageFrameError(
      "INVALID_DIMENSIONS",
      `Image dimensions must be positive safe integers, got ${message.width}x${message.height}`,
    );
  }
  if (message.is_bigendian !== 0 && message.is_bigendian !== 1) {
    throw new ImageFrameError(
      "INVALID_ENDIAN",
      `Image is_bigendian must be 0 or 1, got ${String(message.is_bigendian)}`,
    );
  }
  const minimumStep = message.width * bytesPerPixel;
  if (!Number.isSafeInteger(message.step) || message.step < minimumStep) {
    throw new ImageFrameError(
      "INVALID_STEP",
      `Image step ${message.step} is smaller than the required ${minimumStep} bytes`,
    );
  }
  const requiredBytes = message.step * message.height;
  if (!Number.isSafeInteger(requiredBytes)) {
    throw new ImageFrameError("INVALID_DIMENSIONS", "Image byte length exceeds safe integer range");
  }
  if (requiredBytes > G1_MAX_RAW_IMAGE_BYTES) {
    throw new ImageFrameError(
      "FRAME_TOO_LARGE",
      `Image frame requires ${requiredBytes} bytes; limit is ${G1_MAX_RAW_IMAGE_BYTES}`,
    );
  }
  const bytes = imageBytes(message.data);
  if (bytes.byteLength < requiredBytes) {
    throw new ImageFrameError(
      "TRUNCATED_FRAME",
      `Image contains ${bytes.byteLength} bytes; step x height requires ${requiredBytes}`,
    );
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, requiredBytes);
}

function imageBytes(data: ImageMessage["data"]): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new ImageFrameError("INVALID_DATA", "Image data must contain only uint8 values");
  }
  return Uint8Array.from(data);
}

function safeEncoding(encoding: string): string {
  const safe = encoding.trim().replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
  return safe.length === 0 ? "unknown" : safe;
}
