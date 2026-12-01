import { describe, expect, it } from "vitest";
import {
  OPTICAL_TO_BODY_TRANSFORM,
  PointCloudUnavailableError,
  projectDepthToPointCloud,
  resolveDepthIntrinsics,
} from "../src/point-cloud.js";
import type {
  CameraInfoMessage,
  ImageMessage,
  OdometryMessage,
} from "../src/ros-port.js";

const DEPTH_WIDTH = 8;
const DEPTH_HEIGHT = 4;

function cameraInfo(width: number, height: number, fx: number, cx: number, cy: number): CameraInfoMessage {
  return {
    width,
    height,
    d: [],
    k: [fx, 0, cx, 0, fx, cy, 0, 0, 1],
    r: [],
    p: [],
  };
}

/** 16UC1 millimetre depth, constant range unless a pixel override is given. */
function depthFrame(
  millimetres: number,
  overrides: Readonly<Record<string, number>> = {},
): ImageMessage {
  const data = new Uint8Array(DEPTH_WIDTH * DEPTH_HEIGHT * 2);
  const view = new DataView(data.buffer);
  for (let row = 0; row < DEPTH_HEIGHT; row++) {
    for (let column = 0; column < DEPTH_WIDTH; column++) {
      const value = overrides[`${column},${row}`] ?? millimetres;
      view.setUint16((row * DEPTH_WIDTH + column) * 2, value, true);
    }
  }
  return {
    width: DEPTH_WIDTH,
    height: DEPTH_HEIGHT,
    encoding: "16UC1",
    is_bigendian: 0,
    step: DEPTH_WIDTH * 2,
    data,
  };
}

function odometry(
  position: readonly [number, number, number] = [0, 0, 0],
  orientation: readonly [number, number, number, number] = [0, 0, 0, 1],
): OdometryMessage {
  return {
    header: { frame_id: "odom" },
    pose: {
      pose: {
        position: { x: position[0], y: position[1], z: position[2] },
        orientation: { x: orientation[0], y: orientation[1], z: orientation[2], w: orientation[3] },
      },
    },
  };
}

function readPoints(data: Uint8Array, count: number): Array<[number, number, number]> {
  const view = new DataView(data.buffer, data.byteOffset, count * 12);
  return Array.from({ length: count }, (_unused, index) => [
    view.getFloat32(index * 12, true),
    view.getFloat32(index * 12 + 4, true),
    view.getFloat32(index * 12 + 8, true),
  ]);
}

describe("depth to world point projection", () => {
  it("places a centre pixel straight ahead of the odometry pose", () => {
    // Centre of an 8×4 frame with cx=4, cy=2 is exactly the optical axis, and
    // the optical axis maps onto body +X (forward) under REP-103.
    const frame = projectDepthToPointCloud({
      depth: depthFrame(2_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry([1, 2, 0.5]),
      capturedAtMs: 42,
    }, { stride: 1, color: false });
    const points = readPoints(frame.data, frame.pointCount);
    const centre = points[2 * DEPTH_WIDTH + 4];

    expect(frame.pointCount).toBe(DEPTH_WIDTH * DEPTH_HEIGHT);
    expect(frame.hasColor).toBe(false);
    expect(frame.frame).toBe("odom");
    expect(frame.capturedAtMs).toBe(42);
    expect(frame.data.byteLength).toBe(frame.pointCount * 12);
    expect(centre?.[0]).toBeCloseTo(1 + 2, 5);
    expect(centre?.[1]).toBeCloseTo(2, 5);
    expect(centre?.[2]).toBeCloseTo(0.5, 5);
  });

  it("maps camera right onto body -Y and camera down onto body -Z", () => {
    const frame = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    }, { stride: 1, color: false });
    const points = readPoints(frame.data, frame.pointCount);
    const left = points[2 * DEPTH_WIDTH + 0]!;
    const right = points[2 * DEPTH_WIDTH + 7]!;
    const top = points[0 * DEPTH_WIDTH + 4]!;
    const bottom = points[3 * DEPTH_WIDTH + 4]!;

    // Image left is body +Y (robot left); image top is body +Z (up).
    expect(left[1]).toBeGreaterThan(right[1]);
    expect(top[2]).toBeGreaterThan(bottom[2]);
  });

  it("applies an explicit camera mount translation before the odometry pose", () => {
    const frame = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    }, {
      stride: 1,
      color: false,
      opticalFromOdometry: {
        translation: [0.1, 0, 1.1],
        rotation: OPTICAL_TO_BODY_TRANSFORM.rotation,
      },
    });
    const centre = readPoints(frame.data, frame.pointCount)[2 * DEPTH_WIDTH + 4]!;

    expect(centre[0]).toBeCloseTo(1.1, 5);
    expect(centre[2]).toBeCloseTo(1.1, 5);
  });

  it("rescales RGB intrinsics onto the depth frame instead of mirroring the cloud", () => {
    // The real G1 stack publishes 1280×736 RGB CameraInfo for 224×128 depth.
    const rescaled = resolveDepthIntrinsics(cameraInfo(1_280, 736, 369.504, 640, 368), 224, 128);

    expect(rescaled.rescaled).toBe(true);
    expect(rescaled.fx).toBeCloseTo(64.663, 2);
    expect(rescaled.cx).toBeCloseTo(112, 4);
    expect(rescaled.cy).toBeCloseTo(64, 4);

    const frame = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH * 4, DEPTH_HEIGHT * 4, 16, 16, 8),
      odometry: odometry(),
      capturedAtMs: 1,
    }, { stride: 1, color: false });
    const points = readPoints(frame.data, frame.pointCount);

    expect(frame.intrinsicsRescaled).toBe(true);
    // With a rescaled principal point the centre pixel is still on the optical
    // axis, so it lands on body +X with no lateral offset. An un-rescaled RGB
    // cx would have pushed the whole cloud to one side.
    const centre = points[2 * DEPTH_WIDTH + 4]!;
    expect(centre[0]).toBeCloseTo(1, 5);
    expect(centre[1]).toBeCloseTo(0, 5);
    expect(centre[2]).toBeCloseTo(0, 5);
  });

  it("refuses intrinsics from a differently shaped sensor", () => {
    expect(() => resolveDepthIntrinsics(cameraInfo(640, 640, 320, 320, 320), 224, 128))
      .toThrow(PointCloudUnavailableError);
    expect(() => resolveDepthIntrinsics(cameraInfo(640, 640, 320, 320, 320), 224, 128))
      .toThrow(/aspect/);
  });

  it("rotates points by the odometry orientation", () => {
    // A 90° yaw turns body-forward into world +Y.
    const halfRoot = Math.SQRT1_2;
    const frame = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry([0, 0, 0], [0, 0, halfRoot, halfRoot]),
      capturedAtMs: 1,
    }, { stride: 1, color: false });
    const centre = readPoints(frame.data, frame.pointCount)[2 * DEPTH_WIDTH + 4]!;

    expect(centre[0]).toBeCloseTo(0, 5);
    expect(centre[1]).toBeCloseTo(1, 5);
    expect(centre[2]).toBeCloseTo(0, 5);
  });

  it("drops pixels outside the configured range and reports the count", () => {
    const frame = projectDepthToPointCloud({
      depth: depthFrame(0, { "0,0": 1_000, "1,0": 30_000 }),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    }, { stride: 1, color: false, minRangeM: 0.15, maxRangeM: 12 });

    expect(frame.pointCount).toBe(1);
    expect(frame.rejectedPixels).toBe(DEPTH_WIDTH * DEPTH_HEIGHT - 1);
  });

  it("fails closed when no pixel is in range rather than emitting an empty cloud", () => {
    expect(() => projectDepthToPointCloud({
      depth: depthFrame(0),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    }, { stride: 1, color: false })).toThrow(/No depth pixel/);
  });

  it("honours stride and the point ceiling", () => {
    const strided = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    }, { stride: 2, color: false });
    const capped = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    }, { stride: 1, color: false, maxPoints: 5 });

    expect(strided.pointCount).toBe(8);
    expect(strided.stride).toBe(2);
    expect(capped.pointCount).toBe(5);
    expect(capped.data.byteLength).toBe(60);
  });

  it("appends sensor RGB after the positions when the frames are compatible", () => {
    const rgb: ImageMessage = {
      width: DEPTH_WIDTH,
      height: DEPTH_HEIGHT,
      encoding: "bgr8",
      is_bigendian: 0,
      step: DEPTH_WIDTH * 3,
      data: new Uint8Array(DEPTH_WIDTH * DEPTH_HEIGHT * 3).fill(0).map((_unused, index) =>
        index % 3 === 0 ? 10 : index % 3 === 1 ? 20 : 30),
    };
    const frame = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      rgb,
      capturedAtMs: 1,
    }, { stride: 1 });

    expect(frame.hasColor).toBe(true);
    expect(frame.data.byteLength).toBe(frame.pointCount * 15);
    // bgr8 is swapped into RGB order on the wire.
    expect([...frame.data.subarray(frame.pointCount * 12, frame.pointCount * 12 + 3)])
      .toEqual([30, 20, 10]);
  });

  it("declines colour from an incompatible RGB frame instead of sampling it wrong", () => {
    const rgb: ImageMessage = {
      width: 9,
      height: 3,
      encoding: "rgb8",
      is_bigendian: 0,
      step: 27,
      data: new Uint8Array(81).fill(7),
    };
    const frame = projectDepthToPointCloud({
      depth: depthFrame(1_000),
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      rgb,
      capturedAtMs: 1,
    }, { stride: 1 });

    expect(frame.hasColor).toBe(false);
    expect(frame.data.byteLength).toBe(frame.pointCount * 12);
  });

  it("rejects an unsupported depth encoding and a truncated frame", () => {
    expect(() => projectDepthToPointCloud({
      depth: { ...depthFrame(1_000), encoding: "rgb8" },
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    })).toThrow(/Unsupported G1 depth encoding/);
    expect(() => projectDepthToPointCloud({
      depth: { ...depthFrame(1_000), data: new Uint8Array(4) },
      cameraInfo: cameraInfo(DEPTH_WIDTH, DEPTH_HEIGHT, 4, 4, 2),
      odometry: odometry(),
      capturedAtMs: 1,
    })).toThrow(/truncated/);
  });
});
