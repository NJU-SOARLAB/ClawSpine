import { inflateSync } from "node:zlib";
import type { JsonObject } from "@clawspine/core";
import type { AttachmentStore } from "@clawspine/dsh-runtime/compat";
import { describe, expect, it } from "vitest";
import { attachG1Image } from "../src/image-attachments.js";
import { FakeAttachments } from "./helpers.js";

const LARGE_WIDTH = 1_280;
const LARGE_HEIGHT = 736;

describe("G1 PNG encoding responsiveness", () => {
  it.each([
    ["RGB", "get_camera_rgb", largeRgbFrame()],
    ["depth", "get_camera_depth", largeDepthFrame()],
  ] as const)(
    "keeps a safety probe responsive while converting a 1280x736 %s frame",
    async (_label, toolName, frame) => {
      const attachments = new FakeAttachments();
      const signal = new AbortController().signal;
      const startedAt = performance.now();
      let conversionFinished = false;
      const conversion = attachG1Image(
        toolName,
        frame,
        attachments as unknown as AttachmentStore,
        signal,
        false,
      ).finally(() => {
        conversionFinished = true;
      });

      // This models asynchronous Safety HR/watchdog work sharing Node's loop.
      // A synchronous deflate keeps this zero-delay timer waiting behind PNG
      // compression; the callback zlib API yields before doing native work.
      const probe = await new Promise<{ readonly elapsedMs: number; readonly conversionFinished: boolean }>(
        (resolve) => setTimeout(() => resolve({
          elapsedMs: performance.now() - startedAt,
          conversionFinished,
        }), 0),
      );
      expect(probe.elapsedMs).toBeLessThan(100);
      expect(probe.conversionFinished).toBe(false);

      const result = await conversion;
      expect(result.canonical).not.toHaveProperty("data_base64");
      expect(result.canonical).not.toHaveProperty("raw_data_base64");
      expect(result.rawMedia).toBeUndefined();
      expect(result.image).toMatchObject({
        mediaType: "image/png",
        width: LARGE_WIDTH,
        height: LARGE_HEIGHT,
      });
      expect(attachments.saved).toHaveLength(1);
      assertValidRgbaPng(attachments.saved[0]!.data, LARGE_WIDTH, LARGE_HEIGHT);
    },
    10_000,
  );

  it("rejects an abort during native compression without persisting an attachment", async () => {
    const attachments = new FakeAttachments();
    const controller = new AbortController();
    const reason = new Error("Safety preempted image conversion");
    const conversion = attachG1Image(
      "get_camera_rgb",
      largeRgbFrame(),
      attachments as unknown as AttachmentStore,
      controller.signal,
      false,
    );
    controller.abort(reason);

    await expect(conversion).rejects.toBe(reason);
    expect(attachments.saved).toHaveLength(0);
  }, 10_000);

  it("labels whole-image axial depth without inventing path clearance or changing measurements/pixels", async () => {
    const attachments = new FakeAttachments();
    const raw = Buffer.alloc(16);
    [0.75, 2, 20, Number.NaN].forEach((depth, index) => raw.writeFloatLE(depth, index * 4));
    const stats = { min_m: 0.75, max_m: 20, mean_m: 22.75 / 3, valid_count: 3, invalid_count: 1 };
    const source: JsonObject = {
      width: 4, height: 1, step: 16, encoding: "32FC1", is_bigendian: 0,
      timestamp_ms: 123, unit: "m", near_m: 0.1, far_m: 10,
      stats, raw_data_base64: raw.toString("base64"),
    };
    const result = await attachG1Image("get_camera_depth", source,
      attachments as unknown as AttachmentStore, new AbortController().signal, false);
    expect(result.canonical).toMatchObject({
      stats, near_m: 0.1, far_m: 10,
      depth_interpretation: {
        quantity: "camera_optical_axis_Z_in_metres",
        stats_scope: "whole_image_all_positive_finite_pixels",
        may_include: ["floor", "peripheral_geometry"],
        requested_path_clearance: "not_computed",
        visualization_limits: "near_m/far_m affect grayscale only; statistics can include values beyond far_m",
      },
    });
    expect(source).not.toHaveProperty("depth_interpretation");
    expect(result.canonical).not.toHaveProperty("raw_data_base64");
    const scanlines = assertValidRgbaPng(attachments.saved[0]!.data, 4, 1);
    expect([scanlines[1], scanlines[5], scanlines[9], scanlines[13]]).toEqual([32, 10, 0, 0]);
  });
});

function largeRgbFrame(): JsonObject {
  const bytes = pseudoRandomBytes(LARGE_WIDTH * LARGE_HEIGHT * 3);
  return {
    width: LARGE_WIDTH,
    height: LARGE_HEIGHT,
    step: LARGE_WIDTH * 3,
    encoding: "rgb8",
    is_bigendian: 0,
    timestamp_ms: 1_723_456_789,
    data_base64: Buffer.from(bytes).toString("base64"),
    attachment_suggestion: "must-not-leak",
  };
}

function largeDepthFrame(): JsonObject {
  const bytes = Buffer.allocUnsafe(LARGE_WIDTH * LARGE_HEIGHT * 4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let state = 0x6d2b79f5;
  for (let pixel = 0; pixel < LARGE_WIDTH * LARGE_HEIGHT; pixel += 1) {
    state = xorshift32(state);
    const depthM = 0.2 + ((state >>> 0) / 0xffffffff) * 9.8;
    view.setFloat32(pixel * 4, depthM, true);
  }
  return {
    width: LARGE_WIDTH,
    height: LARGE_HEIGHT,
    step: LARGE_WIDTH * 4,
    encoding: "32FC1",
    is_bigendian: 0,
    timestamp_ms: 1_723_456_790,
    near_m: 0.2,
    far_m: 10,
    stats: { min_m: 0.2, max_m: 10, valid_count: LARGE_WIDTH * LARGE_HEIGHT },
    depth_mapping: { kind: "inverse_depth" },
    raw_data_base64: bytes.toString("base64"),
    raw_attachment_suggestion: "must-not-leak",
  };
}

function pseudoRandomBytes(length: number): Uint8Array {
  const output = new Uint8Array(length);
  let state = 0x12345678;
  for (let index = 0; index < output.length; index += 1) {
    state = xorshift32(state);
    output[index] = state & 0xff;
  }
  return output;
}

function xorshift32(value: number): number {
  let result = value | 0;
  result ^= result << 13;
  result ^= result >>> 17;
  result ^= result << 5;
  return result | 0;
}

function assertValidRgbaPng(data: Uint8Array, width: number, height: number): Buffer {
  const png = Buffer.from(data);
  expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat: Buffer[] = [];
  let offset = 8;
  let sawHeader = false;
  let sawEnd = false;
  while (offset < png.byteLength) {
    const length = png.readUInt32BE(offset);
    const typeOffset = offset + 4;
    const dataOffset = typeOffset + 4;
    const crcOffset = dataOffset + length;
    expect(crcOffset + 4).toBeLessThanOrEqual(png.byteLength);
    const type = png.toString("ascii", typeOffset, dataOffset);
    const payload = png.subarray(dataOffset, crcOffset);
    expect(png.readUInt32BE(crcOffset)).toBe(crc32(png.subarray(typeOffset, crcOffset)));
    if (type === "IHDR") {
      sawHeader = true;
      expect(payload.readUInt32BE(0)).toBe(width);
      expect(payload.readUInt32BE(4)).toBe(height);
      expect([...payload.subarray(8, 13)]).toEqual([8, 6, 0, 0, 0]);
    } else if (type === "IDAT") {
      idat.push(payload);
    } else if (type === "IEND") {
      sawEnd = true;
    }
    offset = crcOffset + 4;
  }
  expect(sawHeader).toBe(true);
  expect(sawEnd).toBe(true);
  expect(idat.length).toBeGreaterThan(0);
  const scanlines = inflateSync(Buffer.concat(idat));
  expect(scanlines.byteLength).toBe(height * (1 + width * 4));
  for (let row = 0; row < height; row += 1) {
    expect(scanlines[row * (1 + width * 4)]).toBe(0);
  }
  return scanlines;
}

const CRC_TABLE = Object.freeze(Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return crc >>> 0;
}));

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
