import type { AttachmentStore } from "@clawspine/dsh-runtime/compat";
import { attachG1Image, type G1DshToolValue } from "@clawspine/platform-g1-dsh";
import type { ArenaFrame } from "./unified-contract.js";

/** Preview contrast only: metric sensor bytes, point geometry and control do not change.
 * The shared G1 converter still honors explicit near_m/far_m from other platforms. */
export function depthVisualizationRange(frame: ArenaFrame): { near: number; far: number; method: string; sampleCount: number } {
  const fallback = { near: 0.05, far: 10, method: "fallback-no-positive-finite-depth", sampleCount: 0 };
  if (frame.kind !== "depth" || !["32FC1", "16UC1"].includes(frame.encoding)) return fallback;
  const count = frame.width * frame.height, stride = frame.encoding === "16UC1" ? 2 : 4;
  if (!Number.isSafeInteger(count) || count < 1 || frame.bytes.byteLength !== count * stride) throw new Error("SIM_PACKED_IMAGE_LENGTH_INVALID");
  const view = new DataView(frame.bytes.buffer, frame.bytes.byteOffset, frame.bytes.byteLength), sample: number[] = [];
  const step = Math.max(1, Math.ceil(count / 4096));
  for (let pixel = 0; pixel < count; pixel += step) {
    const depth = stride === 2 ? view.getUint16(pixel * stride, true) / 1000 : view.getFloat32(pixel * stride, true);
    if (Number.isFinite(depth) && depth > 0) sample.push(depth);
  }
  if (!sample.length) return fallback;
  sample.sort((left, right) => left - right);
  let near = sample[Math.floor((sample.length - 1) * 0.02)]!, far = sample[Math.ceil((sample.length - 1) * 0.98)]!;
  // A flat visible surface still deserves a visible shade, not division by zero
  // or an all-black frame. The padding is explicitly visualization, not noise.
  if (far - near < Math.max(0.0001, near * 0.001)) {
    const padding = Math.max(0.01, near * 0.1);
    near = Math.max(near / 2, near - padding); far += padding;
  }
  return { near, far, method: "sampled-positive-finite-p02-p98", sampleCount: sample.length };
}

/** Unified body wire contract: packed raw RGB bytes or little-endian depth (<f4 / <u2).
 * This is transport decoding, not inferred scene geometry or a clearance judgment.
 */
export async function attachUnifiedSimFrame(frame: ArenaFrame, attachments: AttachmentStore,
  signal: AbortSignal): Promise<G1DshToolValue> {
  signal.throwIfAborted();
  const canonical = { kind: frame.kind, encoding: frame.encoding, width: frame.width, height: frame.height,
    capturedAtMs: frame.capturedAtMs, clock: { ...frame.clock }, sequence: frame.sequence,
    simTimeS: frame.simTimeS ?? null, frame: frame.frame,
    ...(frame.intrinsics ? { intrinsics: frame.intrinsics } : {}), ...(frame.cameraPose ? { cameraPose: frame.cameraPose } : {}),
    ...(frame.eye ? { eye: frame.eye } : {}), ...(frame.sensorId ? { sensorId: frame.sensorId } : {}),
    ...(frame.resolution ? { resolution: frame.resolution } : {}), ...(frame.fov ? { fov: frame.fov } : {}),
    ...(frame.stereoBaselineM !== undefined ? { stereoBaselineM: frame.stereoBaselineM } : {}),
    ...(frame.sampling ? { sampling: frame.sampling } : {}), ...(frame.depthSource ? { depthSource: frame.depthSource } : {}) };
  if (frame.encoding === "png") return { canonical,
    image: await attachments.saveImage({ data: frame.bytes, mediaType: "image/png", name: `sim-${frame.kind}-${frame.sequence}.png` }) };
  const depth = frame.kind === "depth";
  if (depth && !["32FC1", "16UC1"].includes(frame.encoding)
    || !depth && !["rgb8", "rgba8"].includes(frame.encoding)) throw new Error("SIM_IMAGE_ENCODING_KIND_MISMATCH");
  const bytesPerPixel = frame.encoding === "16UC1" ? 2 : frame.encoding === "rgb8" ? 3 : 4;
  if (frame.bytes.length !== frame.width * frame.height * bytesPerPixel) throw new Error("SIM_PACKED_IMAGE_LENGTH_INVALID");
  const depthRangeM = depth ? depthVisualizationRange(frame) : undefined;
  return attachG1Image(depth ? "get_camera_depth" : "get_camera_rgb", {
    ...canonical, timestamp_ms: frame.capturedAtMs, step: frame.width * bytesPerPixel,
    // Shared image decoding follows the ROS numeric flag ABI, never boolean or absent.
    is_bigendian: 0,
    ...(depth ? { raw_data_base64: Buffer.from(frame.bytes).toString("base64"), near_m: depthRangeM!.near, far_m: depthRangeM!.far, depthRangeM: depthRangeM! }
      : { data_base64: Buffer.from(frame.bytes).toString("base64") }),
  }, attachments, signal, false);
}
