import { describe, expect, it } from "vitest";
import { G1_MAX_RAW_IMAGE_BYTES } from "../src/g1-constants.js";
import { G1Platform } from "../src/platform.js";
import type { ImageMessage } from "../src/ros-port.js";
import { G1SensorStore, ImageFrameError } from "../src/sensor-store.js";
import { G1_TOPICS } from "../src/topics.js";
import { AdvancingClock, FakeRosPort, odometry } from "./helpers.js";

describe("G1 image tools", () => {
  it("returns bounded raw RGB bytes with explicit generic attachment metadata", () => {
    const clock = new AdvancingClock();
    clock.now = 1_234;
    const store = new G1SensorStore(clock);
    store.update("rgb_image", image({
      width: 2,
      height: 1,
      encoding: "rgb8",
      step: 6,
      data: [1, 2, 3, 4, 5, 6],
    }));

    const output = store.rgbImage();

    expect(output).toMatchObject({
      format: "ros_raw_image",
      width: 2,
      height: 1,
      encoding: "rgb8",
      step: 6,
      is_bigendian: 0,
      mime_type: "application/octet-stream",
      byte_length: 6,
      timestamp_ms: 1_234,
      attachment_suggestion: {
        media_type: "image",
        mime_type: "application/octet-stream",
        transfer_encoding: "base64",
        data_field: "data_base64",
        suggested_filename: "g1-rgb-1234-rgb8.raw",
      },
    });
    expect(Buffer.from(output.data_base64 as string, "base64")).toEqual(
      Buffer.from([1, 2, 3, 4, 5, 6]),
    );
  });

  it("decodes little-endian 16UC1 by row stride and excludes zero pixels", () => {
    const store = new G1SensorStore(new AdvancingClock());
    const bytes = Uint8Array.from([
      0xe8, 0x03, 0x00, 0x00, 0xaa, 0xbb, // 1m, invalid, padding
      0xc4, 0x09, 0xf4, 0x01, 0xcc, 0xdd, // 2.5m, 0.5m, padding
    ]);
    store.update("depth_image", image({
      width: 2,
      height: 2,
      encoding: "16UC1",
      step: 6,
      data: bytes,
    }));

    const output = store.depthImage();

    expect(output).toMatchObject({
      encoding: "16UC1",
      source_unit: "mm",
      unit: "m",
      near_m: 0.1,
      far_m: 10,
      raw_byte_length: 12,
      stats: {
        min_m: 0.5,
        max_m: 2.5,
        valid_count: 3,
        invalid_count: 1,
      },
      depth_mapping: {
        kind: "inverse_depth",
        output_range: [0, 1],
        near_value: 1,
        far_value: 0,
        invalid_value: 0,
      },
    });
    expect((output.stats as Record<string, number>).mean_m).toBeCloseTo(4 / 3);
    expect(Buffer.from(output.raw_data_base64 as string, "base64")).toEqual(Buffer.from(bytes));
  });

  it("decodes big-endian mono16 without treating row padding as pixels", () => {
    const store = new G1SensorStore(new AdvancingClock());
    store.update("depth_image", image({
      width: 2,
      height: 1,
      encoding: "mono16",
      is_bigendian: 1,
      step: 6,
      data: [0x03, 0xe8, 0x07, 0xd0, 0xff, 0xff],
    }));

    expect(store.depthImage()).toMatchObject({
      encoding: "mono16",
      is_bigendian: 1,
      stats: { min_m: 1, max_m: 2, mean_m: 1.5, valid_count: 2, invalid_count: 0 },
    });
  });

  it("decodes big-endian 32FC1 and excludes NaN, infinity and non-positive pixels", () => {
    const bytes = new Uint8Array(32);
    const view = new DataView(bytes.buffer);
    view.setFloat32(0, 0.25, false);
    view.setFloat32(4, Number.NaN, false);
    view.setFloat32(8, Number.POSITIVE_INFINITY, false);
    // bytes 12-15 are row padding
    view.setFloat32(16, 5.75, false);
    view.setFloat32(20, -1, false);
    view.setFloat32(24, 0, false);
    const store = new G1SensorStore(new AdvancingClock());
    store.update("depth_image", image({
      width: 3,
      height: 2,
      encoding: "32FC1",
      is_bigendian: 1,
      step: 16,
      data: bytes,
    }));

    expect(store.depthImage()).toMatchObject({
      encoding: "32FC1",
      source_unit: "m",
      raw_byte_length: 32,
      stats: {
        min_m: 0.25,
        max_m: 5.75,
        mean_m: 3,
        valid_count: 2,
        invalid_count: 4,
      },
    });
  });

  it("returns null metric statistics when a depth frame has no valid pixel", () => {
    const bytes = new Uint8Array(8);
    const view = new DataView(bytes.buffer);
    view.setFloat32(0, Number.NaN, true);
    view.setFloat32(4, 0, true);
    const store = new G1SensorStore(new AdvancingClock());
    store.update("depth_image", image({
      width: 2,
      encoding: "32FC1",
      step: 8,
      data: bytes,
    }));

    expect(store.depthImage()).toMatchObject({
      stats: {
        min_m: null,
        max_m: null,
        mean_m: null,
        valid_count: 0,
        invalid_count: 2,
      },
    });
  });

  it("fails fast for unknown encodings and malformed or oversized frames", () => {
    const store = new G1SensorStore(new AdvancingClock());

    store.update("depth_image", image({ encoding: "8UC1", data: [1, 2] }));
    expectFrameError(() => store.depthImage(), "UNSUPPORTED_DEPTH_ENCODING");

    store.update("depth_image", image({ width: 2, step: 2, data: [1, 2] }));
    expectFrameError(() => store.depthImage(), "INVALID_STEP");

    store.update("depth_image", image({ width: 2, step: 4, data: [1, 2] }));
    expectFrameError(() => store.depthImage(), "TRUNCATED_FRAME");

    store.update("depth_image", image({ is_bigendian: 2 as 0 | 1 }));
    expectFrameError(() => store.depthImage(), "INVALID_ENDIAN");

    store.update("rgb_image", image({
      width: 1,
      height: G1_MAX_RAW_IMAGE_BYTES + 1,
      encoding: "mono8",
      step: 1,
      data: [],
    }));
    expectFrameError(() => store.rgbImage(), "FRAME_TOO_LARGE");
  });

  it("replaces high-frequency frames instead of retaining a frame history", () => {
    const clock = new AdvancingClock();
    const store = new G1SensorStore(clock);

    for (let frame = 0; frame < 1_000; frame += 1) {
      clock.now = frame;
      store.update("rgb_image", image({
        encoding: "mono8",
        step: 1,
        data: [frame % 256],
      }));
    }

    const output = store.rgbImage();
    expect(output.timestamp_ms).toBe(999);
    expect(Buffer.from(output.data_base64 as string, "base64")).toEqual(Buffer.from([999 % 256]));
  });
});

describe("G1 topic freshness", () => {
  it("lists every missing topic, then reports fresh and stale topics from the profile limits", async () => {
    const ros = new FakeRosPort();
    const clock = new AdvancingClock();
    const platform = new G1Platform({ ros, shadow: true, clock });
    await platform.start();

    const initial = platform.topicHealthSnapshot();
    expect(initial.healthy).toBe(false);
    expect(initial.missingTopics).toEqual(Object.keys(platform.profile.topicFreshness));
    expect(initial.staleTopics).toEqual([]);

    clock.now = 10;
    emitEverySensor(ros);
    expect(platform.topicHealthSnapshot()).toMatchObject({
      checkedAtMs: 10,
      healthy: true,
      missingTopics: [],
      staleTopics: [],
    });

    // The configured maximum age is inclusive.
    clock.now = 260;
    expect(platform.topicHealthSnapshot().staleTopics).toEqual([]);
    clock.now = 261;
    const stale = platform.topicHealthSnapshot();
    expect(stale.healthy).toBe(false);
    expect(stale.missingTopics).toEqual([]);
    expect(stale.staleTopics).toEqual([
      G1_TOPICS.jointStates.name,
      G1_TOPICS.imu.name,
      G1_TOPICS.odometry.name,
    ]);
    expect(stale.topics.find(({ topic }) => topic === G1_TOPICS.jointStates.name)).toMatchObject({
      sensor: "joint_states",
      status: "stale",
      maxAgeMs: 250,
      lastReceivedAtMs: 10,
      ageMs: 251,
    });

    await platform.close();
  });
});

function image(overrides: Partial<ImageMessage> = {}): ImageMessage {
  return {
    width: 1,
    height: 1,
    encoding: "16UC1",
    is_bigendian: 0,
    step: 2,
    data: [0xe8, 0x03],
    ...overrides,
  };
}

function expectFrameError(operation: () => unknown, code: ImageFrameError["code"]): void {
  try {
    operation();
  } catch (error) {
    expect(error).toBeInstanceOf(ImageFrameError);
    expect((error as ImageFrameError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ImageFrameError ${code}`);
}

function emitEverySensor(ros: FakeRosPort): void {
  ros.emit(G1_TOPICS.jointStates, {
    name: ["left_knee"],
    position: [0],
    velocity: [0],
    effort: [0],
  });
  ros.emit(G1_TOPICS.imu, {
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    angular_velocity: { x: 0, y: 0, z: 0 },
    linear_acceleration: { x: 0, y: 0, z: 9.81 },
  });
  ros.emit(G1_TOPICS.battery, { percentage: 1, voltage: 48, current: 0 });
  ros.emit(G1_TOPICS.rgbImage, image({ encoding: "rgb8", step: 3, data: [1, 2, 3] }));
  ros.emit(G1_TOPICS.depthImage, image());
  ros.emit(G1_TOPICS.cameraInfo, {
    width: 1,
    height: 1,
    distortion_model: "plumb_bob",
    d: [],
    k: [],
    r: [],
    p: [],
  });
  ros.emit(G1_TOPICS.odometry, odometry(0, 0, 0));
}
