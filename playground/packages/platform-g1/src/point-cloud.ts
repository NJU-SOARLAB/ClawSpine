import type {
  CameraInfoMessage,
  ImageMessage,
  OdometryMessage,
} from "./ros-port.js";

/**
 * Depth → world point projection for the Robot View.
 *
 * This is a presentation-only Low Reflex: nothing here participates in safety,
 * arbitration, or actuation. It exists so bulk geometry is projected once, in
 * the package that already owns the ROS frames, instead of shipping raw depth
 * plus intrinsics to a browser.
 *
 * Frames follow ROS conventions exactly:
 *   - depth pixel → camera optical frame: X right, Y down, Z forward
 *   - optical → world: the odometry pose, optionally composed with a static
 *     optical-frame extrinsic
 */

export type PointCloudRejection =
  | "DEPTH_UNAVAILABLE"
  | "CAMERA_INFO_UNAVAILABLE"
  | "ODOMETRY_UNAVAILABLE"
  | "UNSUPPORTED_DEPTH_ENCODING"
  | "INVALID_DEPTH_FRAME"
  | "INVALID_INTRINSICS"
  | "INCOMPATIBLE_INTRINSICS"
  | "NO_VALID_POINTS";

export class PointCloudUnavailableError extends Error {
  constructor(readonly code: PointCloudRejection, message: string) {
    super(message);
    this.name = "PointCloudUnavailableError";
  }
}

export interface StaticTransform {
  /** Optical frame origin in the odometry frame, metres. */
  readonly translation: readonly [number, number, number];
  /** Odometry → optical rotation as xyzw. */
  readonly rotation: readonly [number, number, number, number];
}

/**
 * REP-103 camera-optical → body rotation.
 *
 * Optical frames are X right, Y down, Z forward; ROS body frames are X forward,
 * Y left, Z up. This is the correct default because `/odin1/odometry` and the
 * Isaac bridge both publish a body-frame pose.
 */
export const OPTICAL_TO_BODY_TRANSFORM: StaticTransform = Object.freeze({
  translation: Object.freeze([0, 0, 0]) as unknown as readonly [number, number, number],
  rotation: Object.freeze([-0.5, 0.5, -0.5, 0.5]) as unknown as readonly [number, number, number, number],
});

/**
 * Use only for a deployment whose odometry pose already describes the camera
 * optical frame rather than the robot body. Picking this by mistake tips the
 * whole cloud onto its side, so it is never the default.
 */
export const IDENTITY_TRANSFORM: StaticTransform = Object.freeze({
  translation: Object.freeze([0, 0, 0]) as unknown as readonly [number, number, number],
  rotation: Object.freeze([0, 0, 0, 1]) as unknown as readonly [number, number, number, number],
});

export interface PointCloudProjectionOptions {
  /** Pixel decimation in both axes; 1 keeps every pixel. */
  readonly stride?: number;
  readonly maxPoints?: number;
  readonly minRangeM?: number;
  readonly maxRangeM?: number;
  /** Sample the RGB frame for per-point colour when the frames are compatible. */
  readonly color?: boolean;
  /**
   * Pose of the depth camera optical frame in the odometry frame. Defaults to
   * {@link OPTICAL_TO_BODY_TRANSFORM} with no mount offset; a deployment that
   * knows its camera mount supplies the real translation.
   */
  readonly opticalFromOdometry?: StaticTransform;
}

export interface PointCloudFrame {
  /** `pointCount * 12` bytes of XYZ float32 LE, then RGB uint8 when coloured. */
  readonly data: Uint8Array;
  readonly pointCount: number;
  readonly hasColor: boolean;
  readonly stride: number;
  readonly frame: string;
  readonly capturedAtMs: number;
  /** True when depth intrinsics were derived from a differently sized frame. */
  readonly intrinsicsRescaled: boolean;
  /** Pixels skipped because depth was zero, non-finite, or out of range. */
  readonly rejectedPixels: number;
}

const DEFAULT_STRIDE = 2;
const DEFAULT_MAX_POINTS = 60_000;
const DEFAULT_MIN_RANGE_M = 0.15;
const DEFAULT_MAX_RANGE_M = 12;
/**
 * Depth and RGB come from one optical path at different resolutions, so their
 * aspect ratios must agree to reuse intrinsics or sample colour. 2% absorbs the
 * G1 sensor's 1280×736 / 224×128 rounding without admitting a different lens.
 */
const ASPECT_TOLERANCE = 0.02;
const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;

type DepthEncoding = "16UC1" | "mono16" | "32FC1";

function depthEncoding(encoding: string): DepthEncoding {
  switch (encoding.trim().toLowerCase()) {
    case "16uc1": return "16UC1";
    case "mono16": return "mono16";
    case "32fc1": return "32FC1";
    default:
      throw new PointCloudUnavailableError(
        "UNSUPPORTED_DEPTH_ENCODING",
        `Unsupported G1 depth encoding '${encoding}' for point projection`,
      );
  }
}

interface Intrinsics {
  readonly fx: number;
  readonly fy: number;
  readonly cx: number;
  readonly cy: number;
  readonly rescaled: boolean;
}

/**
 * Resolve intrinsics for this exact depth frame.
 *
 * The G1 stack publishes RGB `CameraInfo` (cx≈640) on the camera topic while
 * depth frames are 224×128 (cx≈112). Using the RGB principal point on depth
 * pixels flips `(u - cx)` and mirrors the whole cloud left/right while still
 * looking plausible, so a mismatch is either rescaled after an explicit
 * same-aspect check or refused.
 */
export function resolveDepthIntrinsics(
  info: CameraInfoMessage,
  depthWidth: number,
  depthHeight: number,
): Intrinsics {
  const fx = info.k[0];
  const fy = info.k[4];
  const cx = info.k[2];
  const cy = info.k[5];
  if (fx === undefined || fy === undefined || cx === undefined || cy === undefined
    || !Number.isFinite(fx) || !Number.isFinite(fy)
    || !Number.isFinite(cx) || !Number.isFinite(cy)
    || fx <= 0 || fy <= 0) {
    throw new PointCloudUnavailableError("INVALID_INTRINSICS", "CameraInfo K is not a usable pinhole matrix");
  }
  const infoWidth = info.width;
  const infoHeight = info.height;
  if (!Number.isFinite(infoWidth) || !Number.isFinite(infoHeight) || infoWidth <= 0 || infoHeight <= 0) {
    throw new PointCloudUnavailableError("INVALID_INTRINSICS", "CameraInfo has no usable frame size");
  }
  if (infoWidth === depthWidth && infoHeight === depthHeight) {
    return { fx, fy, cx, cy, rescaled: false };
  }
  const infoAspect = infoWidth / infoHeight;
  const depthAspect = depthWidth / depthHeight;
  if (Math.abs(infoAspect - depthAspect) / infoAspect > ASPECT_TOLERANCE) {
    throw new PointCloudUnavailableError(
      "INCOMPATIBLE_INTRINSICS",
      `CameraInfo ${infoWidth}×${infoHeight} does not share the depth frame aspect ${depthWidth}×${depthHeight}`,
    );
  }
  const scaleX = depthWidth / infoWidth;
  const scaleY = depthHeight / infoHeight;
  return {
    fx: fx * scaleX,
    fy: fy * scaleY,
    cx: cx * scaleX,
    cy: cy * scaleY,
    rescaled: true,
  };
}

function rgbBytesPerPixel(encoding: string): number | undefined {
  switch (encoding.trim().toLowerCase()) {
    case "rgb8":
    case "bgr8":
      return 3;
    case "rgba8":
    case "bgra8":
      return 4;
    default:
      return undefined;
  }
}

function rgbIsBgr(encoding: string): boolean {
  const normalized = encoding.trim().toLowerCase();
  return normalized === "bgr8" || normalized === "bgra8";
}

/** Rotate a vector by an xyzw quaternion without allocating a matrix. */
function rotate(
  q: readonly [number, number, number, number],
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  const [qx, qy, qz, qw] = q;
  // t = 2 * (q_vec × v)
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  return [
    x + qw * tx + (qy * tz - qz * ty),
    y + qw * ty + (qz * tx - qx * tz),
    z + qw * tz + (qx * ty - qy * tx),
  ];
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export interface ProjectPointCloudInput {
  readonly depth: ImageMessage;
  readonly cameraInfo: CameraInfoMessage;
  readonly odometry: OdometryMessage;
  readonly rgb?: ImageMessage;
  readonly capturedAtMs: number;
  readonly frame?: string;
}

/**
 * Project one depth frame into a bounded world-frame point block. Throws
 * `PointCloudUnavailableError` rather than emitting a partial or guessed cloud.
 */
export function projectDepthToPointCloud(
  input: ProjectPointCloudInput,
  options: PointCloudProjectionOptions = {},
): PointCloudFrame {
  const depth = input.depth;
  const encoding = depthEncoding(depth.encoding);
  const bytesPerPixel = encoding === "32FC1" ? 4 : 2;
  if (!Number.isSafeInteger(depth.width) || !Number.isSafeInteger(depth.height)
    || depth.width <= 0 || depth.height <= 0) {
    throw new PointCloudUnavailableError("INVALID_DEPTH_FRAME", "Depth frame has invalid dimensions");
  }
  const step = depth.step >= depth.width * bytesPerPixel
    ? depth.step
    : depth.width * bytesPerPixel;
  const bytes = depth.data instanceof Uint8Array ? depth.data : Uint8Array.from(depth.data);
  if (bytes.byteLength < step * depth.height) {
    throw new PointCloudUnavailableError("INVALID_DEPTH_FRAME", "Depth frame is truncated");
  }
  const intrinsics = resolveDepthIntrinsics(input.cameraInfo, depth.width, depth.height);

  const stride = positiveInteger(options.stride, DEFAULT_STRIDE);
  const maxPoints = positiveInteger(options.maxPoints, DEFAULT_MAX_POINTS);
  const minRangeM = options.minRangeM ?? DEFAULT_MIN_RANGE_M;
  const maxRangeM = options.maxRangeM ?? DEFAULT_MAX_RANGE_M;
  const extrinsic = options.opticalFromOdometry ?? OPTICAL_TO_BODY_TRANSFORM;

  const odomPose = input.odometry.pose.pose;
  const odomRotation: readonly [number, number, number, number] = [
    odomPose.orientation.x,
    odomPose.orientation.y,
    odomPose.orientation.z,
    odomPose.orientation.w,
  ];
  if (!odomRotation.every((value) => Number.isFinite(value))
    || ![odomPose.position.x, odomPose.position.y, odomPose.position.z].every((value) => Number.isFinite(value))) {
    throw new PointCloudUnavailableError("ODOMETRY_UNAVAILABLE", "Odometry pose is not finite");
  }

  const rgb = options.color === false ? undefined : input.rgb;
  const rgbChannels = rgb === undefined ? undefined : rgbBytesPerPixel(rgb.encoding);
  const rgbUsable = rgb !== undefined
    && rgbChannels !== undefined
    && rgb.width > 0
    && rgb.height > 0
    && Math.abs((rgb.width / rgb.height) - (depth.width / depth.height))
      / (rgb.width / rgb.height) <= ASPECT_TOLERANCE
    && (rgb.data instanceof Uint8Array ? rgb.data.byteLength : rgb.data.length)
      >= Math.max(rgb.step, rgb.width * rgbChannels) * rgb.height;
  const rgbBytes = rgbUsable
    ? (rgb.data instanceof Uint8Array ? rgb.data : Uint8Array.from(rgb.data))
    : undefined;
  const rgbStep = rgb === undefined || rgbChannels === undefined
    ? 0
    : Math.max(rgb.step, rgb.width * rgbChannels);
  const rgbSwap = rgb === undefined ? false : rgbIsBgr(rgb.encoding);
  const hasColor = rgbBytes !== undefined;

  const depthView = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const littleEndian = depth.is_bigendian === 0;
  const columns = Math.ceil(depth.width / stride);
  const rows = Math.ceil(depth.height / stride);
  const capacity = Math.min(maxPoints, columns * rows);
  const positions = new Float32Array(capacity * 3);
  const colors = hasColor ? new Uint8Array(capacity * 3) : undefined;

  let count = 0;
  let rejected = 0;
  for (let row = 0; row < depth.height && count < capacity; row += stride) {
    const rowOffset = row * step;
    for (let column = 0; column < depth.width && count < capacity; column += stride) {
      const offset = rowOffset + column * bytesPerPixel;
      const metres = encoding === "32FC1"
        ? depthView.getFloat32(offset, littleEndian)
        : depthView.getUint16(offset, littleEndian) / 1_000;
      if (!Number.isFinite(metres) || metres < minRangeM || metres > maxRangeM) {
        rejected++;
        continue;
      }
      const opticalX = (column - intrinsics.cx) * metres / intrinsics.fx;
      const opticalY = (row - intrinsics.cy) * metres / intrinsics.fy;
      const opticalZ = metres;
      const [ex, ey, ez] = rotate(extrinsic.rotation, opticalX, opticalY, opticalZ);
      const [wx, wy, wz] = rotate(
        odomRotation,
        ex + extrinsic.translation[0],
        ey + extrinsic.translation[1],
        ez + extrinsic.translation[2],
      );
      const base = count * 3;
      positions[base] = wx + odomPose.position.x;
      positions[base + 1] = wy + odomPose.position.y;
      positions[base + 2] = wz + odomPose.position.z;
      if (colors !== undefined && rgbBytes !== undefined && rgbChannels !== undefined && rgb !== undefined) {
        const sampleColumn = Math.min(rgb.width - 1, Math.floor(column * rgb.width / depth.width));
        const sampleRow = Math.min(rgb.height - 1, Math.floor(row * rgb.height / depth.height));
        const sample = sampleRow * rgbStep + sampleColumn * rgbChannels;
        const red = rgbBytes[sample] ?? 0;
        const green = rgbBytes[sample + 1] ?? 0;
        const blue = rgbBytes[sample + 2] ?? 0;
        colors[base] = rgbSwap ? blue : red;
        colors[base + 1] = green;
        colors[base + 2] = rgbSwap ? red : blue;
      }
      count++;
    }
  }
  if (count === 0) {
    throw new PointCloudUnavailableError(
      "NO_VALID_POINTS",
      `No depth pixel fell inside ${minRangeM}–${maxRangeM} m`,
    );
  }

  const data = new Uint8Array(count * 12 + (colors === undefined ? 0 : count * 3));
  if (HOST_IS_LITTLE_ENDIAN) {
    data.set(new Uint8Array(positions.buffer, 0, count * 12), 0);
  } else {
    // The wire format is little-endian regardless of host byte order.
    const view = new DataView(data.buffer, 0, count * 12);
    for (let index = 0; index < count * 3; index++) {
      view.setFloat32(index * 4, positions[index]!, true);
    }
  }
  if (colors !== undefined) data.set(colors.subarray(0, count * 3), count * 12);
  return Object.freeze({
    data,
    pointCount: count,
    hasColor: colors !== undefined,
    stride,
    frame: input.frame ?? input.odometry.header?.frame_id ?? "odom",
    capturedAtMs: input.capturedAtMs,
    intrinsicsRescaled: intrinsics.rescaled,
    rejectedPixels: rejected,
  });
}
