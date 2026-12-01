import { inflateSync } from "node:zlib";
import { expect, it } from "vitest";
import type { AttachmentStore } from "@clawspine/dsh-runtime/compat";
import { attachUnifiedSimFrame, depthVisualizationRange } from "../src/unified-image.js";
import type { ArenaFrame } from "../src/unified-contract.js";

function frame(bytes: Uint8Array, encoding: ArenaFrame["encoding"] = "32FC1", width = 6): ArenaFrame {
  return { kind: "depth", bytes, encoding, width, height: 1, sequence: 42, capturedAtMs: 123456,
    clock: { kind: "linux-monotonic", clockId: "test-clock", capturedMonotonicMs: 1000 }, frame: "test-head-depth", simTimeS: 12.5 };
}
function attachments() {
  const saved: Uint8Array[] = [];
  return { saved, store: { async saveImage(input: { data: Uint8Array }) { saved.push(input.data);
    return { id: "test-image", mediaType: "image/png" }; } } as unknown as AttachmentStore };
}
function rgbaScanline(png: Uint8Array, width: number): Buffer {
  const bytes = Buffer.from(png); expect(bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  expect(bytes.readUInt32BE(16)).toBe(width); expect(bytes.readUInt32BE(20)).toBe(1);
  const idat: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) { const length = bytes.readUInt32BE(offset), kind = bytes.toString("ascii", offset + 4, offset + 8);
    if (kind === "IDAT") idat.push(bytes.subarray(offset + 8, offset + 8 + length)); offset += length + 12; }
  const decoded = inflateSync(Buffer.concat(idat)); expect(decoded.length).toBe(1 + width * 4); expect(decoded[0]).toBe(0); return decoded;
}
it("production read_depth DTO decodes raw little-endian <f4 through the shared attachment toolkit", async () => {
  const raw = Buffer.alloc(24); [0.05, 0.5, 5, 10, Infinity, NaN].forEach((depth, index) => raw.writeFloatLE(depth, index * 4));
  const input = frame(raw), original = Buffer.from(raw), media = attachments();
  const result = await attachUnifiedSimFrame(input, media.store, new AbortController().signal);
  expect(media.saved).toHaveLength(1); expect(result.canonical).toMatchObject({ is_bigendian: 0, step: 24, encoding: "32FC1",
    capturedAtMs: 123456, simTimeS: 12.5, clock: input.clock,
    depth_interpretation: { quantity: "camera_optical_axis_Z_in_metres", requested_path_clearance: "not_computed" } });
  expect(result.canonical).not.toHaveProperty("raw_data_base64"); expect(raw).toEqual(original);
  const decoded = rgbaScanline(media.saved[0]!, 6);
  expect([decoded[1], decoded[5], decoded[9], decoded[13], decoded[17], decoded[21]]).toEqual([255, 24, 1, 0, 0, 0]);
});
it("uses correct 16-bit and RGBA row strides and numeric little-endian flags", async () => {
  const raw = Buffer.alloc(4); raw.writeUInt16LE(50, 0); raw.writeUInt16LE(5000, 2);
  const media = attachments();
  const depth = await attachUnifiedSimFrame(frame(raw, "16UC1", 2), media.store, new AbortController().signal);
  expect(depth.canonical).toMatchObject({ step: 4, is_bigendian: 0 });
  const depthPixels = rgbaScanline(media.saved[0]!, 2); expect([depthPixels[1], depthPixels[5]]).toEqual([255, 0]);
  const rgb = await attachUnifiedSimFrame({ ...frame(Buffer.from([20, 30, 40, 255]), "rgba8", 1), kind: "rgb" }, media.store, new AbortController().signal);
  expect(rgb.canonical).toMatchObject({ step: 4, is_bigendian: 0 });
  expect([...rgbaScanline(media.saved[1]!, 1).subarray(1)]).toEqual([20, 30, 40, 255]);
});
it("uses sampled positive finite metric depth percentiles for preview range, not outliers or scene oracles", () => {
  const raw = Buffer.alloc(101 * 4);
  Array.from({ length: 101 }, (_, i) => i === 100 ? 1000 : 0.5 + i / 100).forEach((value, index) => raw.writeFloatLE(value, index * 4));
  const before = Buffer.from(raw), range = depthVisualizationRange(frame(raw, "32FC1", 101));
  expect(range.near).toBeCloseTo(0.52); expect(range.far).toBeCloseTo(1.48); expect(range.sampleCount).toBe(101);
  expect(raw).toEqual(before);
});
it("pads uniform depth visibly and falls back only when no valid positive depth exists", async () => {
  const raw = Buffer.alloc(12); [2, 2, 2].forEach((value, index) => raw.writeFloatLE(value, index * 4));
  expect(depthVisualizationRange(frame(raw, "32FC1", 3))).toMatchObject({ near: 1.8, far: 2.2, sampleCount: 3 });
  const media = attachments(), result = await attachUnifiedSimFrame(frame(raw, "32FC1", 3), media.store, new AbortController().signal);
  const pixel = rgbaScanline(media.saved[0]!, 3)[1]!; expect(pixel).toBeGreaterThan(80); expect(pixel).toBeLessThan(180);
  expect(result.canonical).toMatchObject({ depthRangeM: { near: 1.8, far: 2.2 }, visualization_attachment: { near_m: 1.8, far_m: 2.2 } });
  [0, Infinity, NaN].forEach((value, index) => raw.writeFloatLE(value, index * 4));
  expect(depthVisualizationRange(frame(raw, "32FC1", 3))).toEqual({ near: 0.05, far: 10, sampleCount: 0, method: "fallback-no-positive-finite-depth" });
  expect(() => depthVisualizationRange(frame(raw.subarray(1), "32FC1", 3))).toThrow("LENGTH_INVALID");
});
it("rejects malformed buffers, wrong encoding/kind and cancelled conversion instead of inventing a depth frame", async () => {
  const media = attachments(), signal = new AbortController().signal;
  await expect(attachUnifiedSimFrame(frame(Buffer.alloc(23)), media.store, signal)).rejects.toThrow(/LENGTH_INVALID/);
  await expect(attachUnifiedSimFrame(frame(Buffer.alloc(18), "rgb8"), media.store, signal)).rejects.toThrow(/ENCODING_KIND/);
  const controller = new AbortController(); controller.abort(new Error("test cancelled"));
  await expect(attachUnifiedSimFrame(frame(Buffer.alloc(24)), media.store, controller.signal)).rejects.toThrow(/test cancelled/);
  expect(media.saved).toHaveLength(0);
});
