import { deflate } from "node:zlib";
import type { JsonObject, JsonValue } from "@clawspine/core";
import type {
  AttachmentStore,
  ContentBlock,
  ImageAttachmentRef,
} from "@clawspine/dsh-runtime/compat";

export interface RawImageMedia {
  readonly mimeType: "application/octet-stream";
  readonly encoding: string;
  readonly dataBase64: string;
}

export interface G1DshToolValue {
  readonly canonical: JsonValue;
  readonly image?: ImageAttachmentRef;
  readonly rawMedia?: RawImageMedia;
}

/** Host-only projection used by the optional Robot View media service. */
export interface G1LiveImage {
  readonly kind: "rgb" | "depth";
  readonly mediaType: "image/png";
  readonly data: Uint8Array;
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
}

/** In-memory live preview; unlike a tool-call image this must not persist an attachment. */
export async function encodeG1LiveImage(physicalToolName: "get_camera_rgb" | "get_camera_depth", value: JsonValue,
  signal: AbortSignal): Promise<G1LiveImage> {
  signal.throwIfAborted();
  const source = requireObject(value, `${physicalToolName} result`);
  const converted = await (physicalToolName === "get_camera_rgb" ? convertRgb(source, signal) : convertDepth(source, signal));
  return { kind: converted.kind, mediaType: "image/png", data: converted.png, capturedAtMs: converted.capturedAtMs,
    width: converted.width, height: converted.height };
}

/** Convert raw platform image JSON only at the Harness boundary. */
export async function attachG1Image(
  physicalToolName: string,
  value: JsonValue,
  attachments: AttachmentStore,
  signal: AbortSignal,
  retainRawMedia: boolean,
  publishLiveImage?: (image: G1LiveImage) => void | Promise<void>,
): Promise<G1DshToolValue> {
  if (physicalToolName !== "get_camera_rgb" && physicalToolName !== "get_camera_depth") {
    return Object.freeze({ canonical: structuredClone(value) });
  }
  signal.throwIfAborted();
  const source = requireObject(value, `${physicalToolName} result`);
  const converted = await (physicalToolName === "get_camera_rgb"
    ? convertRgb(source, signal)
    : convertDepth(source, signal));
  const attachment = await attachments.saveImage({
    data: converted.png,
    mediaType: "image/png",
    name: converted.name,
  });
  signal.throwIfAborted();
  await publishLiveImage?.({
    kind: converted.kind,
    mediaType: "image/png",
    data: converted.png,
    capturedAtMs: converted.capturedAtMs,
    width: converted.width,
    height: converted.height,
  });
  signal.throwIfAborted();
  return Object.freeze({
    canonical: converted.canonical,
    image: attachment,
    ...(retainRawMedia ? { rawMedia: converted.rawMedia } : {}),
  });
}

export function renderG1DshToolValue(value: unknown): ContentBlock[] {
  const output = value as G1DshToolValue;
  const blocks: ContentBlock[] = [{
    type: "text",
    text: JSON.stringify(output.canonical),
  }];
  if (output.image !== undefined) {
    blocks.push({ type: "image", attachment: output.image });
  }
  return blocks;
}

interface ConvertedImage {
  readonly canonical: JsonObject;
  readonly png: Uint8Array;
  readonly name: string;
  readonly rawMedia: RawImageMedia;
  readonly kind: "rgb" | "depth";
  readonly capturedAtMs: number;
  readonly width: number;
  readonly height: number;
}

async function convertRgb(source: JsonObject, signal: AbortSignal): Promise<ConvertedImage> {
  const width = positiveInteger(source.width, "RGB width");
  const height = positiveInteger(source.height, "RGB height");
  const step = positiveInteger(source.step, "RGB step");
  const encoding = requiredString(source.encoding, "RGB encoding");
  const rawBase64 = requiredString(source.data_base64, "RGB data_base64");
  const raw = decodeBase64(rawBase64, "RGB frame");
  const rgba = rgbToRgba(raw, width, height, step, encoding, source.is_bigendian);
  signal.throwIfAborted();
  const png = await encodeRgbaPng(width, height, rgba, signal);
  signal.throwIfAborted();
  const canonical = withoutKeys(source, ["data_base64", "attachment_suggestion"]);
  canonical.attachment = {
    media_type: "image/png",
    width,
    height,
    source_encoding: encoding,
  };
  return {
    canonical,
    png,
    name: `g1-rgb-${timestamp(source)}.png`,
    kind: "rgb",
    capturedAtMs: timestamp(source),
    width,
    height,
    rawMedia: {
      mimeType: "application/octet-stream",
      encoding,
      dataBase64: rawBase64,
    },
  };
}

async function convertDepth(source: JsonObject, signal: AbortSignal): Promise<ConvertedImage> {
  const width = positiveInteger(source.width, "depth width");
  const height = positiveInteger(source.height, "depth height");
  const step = positiveInteger(source.step, "depth step");
  const encoding = requiredString(source.encoding, "depth encoding");
  const rawBase64 = requiredString(source.raw_data_base64, "depth raw_data_base64");
  const raw = decodeBase64(rawBase64, "depth frame");
  const nearM = positiveNumber(source.near_m, "depth near_m");
  const farM = positiveNumber(source.far_m, "depth far_m");
  if (farM <= nearM) throw new RangeError("depth far_m must be greater than near_m");
  const rgba = depthToRgba(
    raw,
    width,
    height,
    step,
    encoding,
    endianFlag(source.is_bigendian),
    nearM,
    farM,
  );
  signal.throwIfAborted();
  const png = await encodeRgbaPng(width, height, rgba, signal);
  signal.throwIfAborted();
  const canonical = withoutKeys(source, ["raw_data_base64", "raw_attachment_suggestion"]);
  // G1 depth statistics are computed over the unsegmented image. A minimum
  // axial Z is not the robot's forward travel distance or swept-path clearance.
  // Preserve the measurements and visualization exactly; clarify their scope.
  canonical.depth_interpretation = {
    quantity: "camera_optical_axis_Z_in_metres",
    stats_scope: "whole_image_all_positive_finite_pixels",
    may_include: ["floor", "peripheral_geometry"],
    requested_path_clearance: "not_computed",
    visualization_limits: "near_m/far_m affect grayscale only; statistics can include values beyond far_m",
  };
  canonical.visualization_attachment = {
    media_type: "image/png",
    width,
    height,
    encoding: "inverse_depth_grayscale",
    near_m: nearM,
    far_m: farM,
  };
  return {
    canonical,
    png,
    name: `g1-depth-${timestamp(source)}.png`,
    kind: "depth",
    capturedAtMs: timestamp(source),
    width,
    height,
    rawMedia: {
      mimeType: "application/octet-stream",
      encoding,
      dataBase64: rawBase64,
    },
  };
}

function rgbToRgba(
  raw: Uint8Array,
  width: number,
  height: number,
  step: number,
  inputEncoding: string,
  endianValue: JsonValue | undefined,
): Uint8Array {
  const encoding = inputEncoding.trim().toLowerCase();
  const bytesPerPixel = rgbBytesPerPixel(encoding);
  requireFrameLength(raw, step, height, width * bytesPerPixel, "RGB");
  const rgba = new Uint8Array(width * height * 4);
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const littleEndian = endianFlag(endianValue) === 0;
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const sourceOffset = row * step + column * bytesPerPixel;
      const targetOffset = (row * width + column) * 4;
      switch (encoding) {
        case "rgb8":
          rgba[targetOffset] = raw[sourceOffset]!;
          rgba[targetOffset + 1] = raw[sourceOffset + 1]!;
          rgba[targetOffset + 2] = raw[sourceOffset + 2]!;
          rgba[targetOffset + 3] = 255;
          break;
        case "bgr8":
          rgba[targetOffset] = raw[sourceOffset + 2]!;
          rgba[targetOffset + 1] = raw[sourceOffset + 1]!;
          rgba[targetOffset + 2] = raw[sourceOffset]!;
          rgba[targetOffset + 3] = 255;
          break;
        case "rgba8":
          rgba.set(raw.subarray(sourceOffset, sourceOffset + 4), targetOffset);
          break;
        case "bgra8":
          rgba[targetOffset] = raw[sourceOffset + 2]!;
          rgba[targetOffset + 1] = raw[sourceOffset + 1]!;
          rgba[targetOffset + 2] = raw[sourceOffset]!;
          rgba[targetOffset + 3] = raw[sourceOffset + 3]!;
          break;
        case "mono8":
        case "8uc1": {
          const grey = raw[sourceOffset]!;
          rgba[targetOffset] = grey;
          rgba[targetOffset + 1] = grey;
          rgba[targetOffset + 2] = grey;
          rgba[targetOffset + 3] = 255;
          break;
        }
        case "mono16":
        case "16uc1": {
          const grey = Math.round(view.getUint16(sourceOffset, littleEndian) / 257);
          rgba[targetOffset] = grey;
          rgba[targetOffset + 1] = grey;
          rgba[targetOffset + 2] = grey;
          rgba[targetOffset + 3] = 255;
          break;
        }
      }
    }
  }
  return rgba;
}

function depthToRgba(
  raw: Uint8Array,
  width: number,
  height: number,
  step: number,
  inputEncoding: string,
  bigEndian: 0 | 1,
  nearM: number,
  farM: number,
): Uint8Array {
  const encoding = canonicalDepthEncoding(inputEncoding);
  const bytesPerPixel = encoding === "32FC1" ? 4 : 2;
  requireFrameLength(raw, step, height, width * bytesPerPixel, "depth");
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const rgba = new Uint8Array(width * height * 4);
  const denominator = 1 / nearM - 1 / farM;
  for (let row = 0; row < height; row += 1) {
    for (let column = 0; column < width; column += 1) {
      const sourceOffset = row * step + column * bytesPerPixel;
      const depthM = encoding === "32FC1"
        ? view.getFloat32(sourceOffset, bigEndian === 0)
        : view.getUint16(sourceOffset, bigEndian === 0) / 1_000;
      const normalized = !Number.isFinite(depthM) || depthM <= 0
        ? 0
        : clamp((1 / depthM - 1 / farM) / denominator, 0, 1);
      const grey = Math.round(normalized * 255);
      const targetOffset = (row * width + column) * 4;
      rgba[targetOffset] = grey;
      rgba[targetOffset + 1] = grey;
      rgba[targetOffset + 2] = grey;
      rgba[targetOffset + 3] = 255;
    }
  }
  return rgba;
}

async function encodeRgbaPng(
  width: number,
  height: number,
  rgba: Uint8Array,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (rgba.byteLength !== width * height * 4) throw new RangeError("invalid RGBA buffer size");
  signal.throwIfAborted();
  const scanlines = Buffer.allocUnsafe(height * (1 + width * 4));
  for (let row = 0; row < height; row += 1) {
    const targetOffset = row * (1 + width * 4);
    scanlines[targetOffset] = 0;
    scanlines.set(rgba.subarray(row * width * 4, (row + 1) * width * 4), targetOffset + 1);
  }
  signal.throwIfAborted();
  const compressed = await deflateOffMainThread(scanlines, signal);
  signal.throwIfAborted();
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", compressed),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

/**
 * The callback zlib API queues compression in libuv's worker pool. Keeping the
 * Promise abort-aware lets a cancelled Harness tool return immediately while
 * the already-submitted native work finishes without publishing an attachment.
 */
function deflateOffMainThread(input: Uint8Array, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    deflate(input, (error, compressed) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (error !== null) {
        reject(error);
        return;
      }
      try {
        signal.throwIfAborted();
        resolve(compressed);
      } catch (abortError) {
        reject(abortError);
      }
    });
  });
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, "ascii");
  const output = Buffer.allocUnsafe(12 + data.byteLength);
  output.writeUInt32BE(data.byteLength, 0);
  typeBytes.copy(output, 4);
  output.set(data, 8);
  output.writeUInt32BE(crc32(Buffer.concat([typeBytes, Buffer.from(data)])), 8 + data.byteLength);
  return output;
}

const CRC_TABLE = Object.freeze(Array.from({ length: 256 }, (_, value) => {
  let crc = value;
  for (let bit = 0; bit < 8; bit += 1) crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
}));

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function rgbBytesPerPixel(encoding: string): number {
  switch (encoding) {
    case "rgb8":
    case "bgr8": return 3;
    case "rgba8":
    case "bgra8": return 4;
    case "mono8":
    case "8uc1": return 1;
    case "mono16":
    case "16uc1": return 2;
    default:
      throw new TypeError(
        `Unsupported RGB encoding '${encoding}'; expected rgb8, bgr8, rgba8, bgra8, mono8, 8UC1, mono16 or 16UC1`,
      );
  }
}

function canonicalDepthEncoding(encoding: string): "16UC1" | "mono16" | "32FC1" {
  switch (encoding.trim().toLowerCase()) {
    case "16uc1": return "16UC1";
    case "mono16": return "mono16";
    case "32fc1": return "32FC1";
    default: throw new TypeError(`Unsupported depth encoding '${encoding}'`);
  }
}

function withoutKeys(source: JsonObject, keys: readonly string[]): JsonObject {
  const output = structuredClone(source);
  for (const key of keys) delete output[key];
  return output;
}

function requireObject(value: JsonValue, name: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be a JSON object`);
  }
  return value;
}

function requiredString(value: JsonValue | undefined, name: string): string {
  if (typeof value !== "string" || value.length === 0) throw new TypeError(`${name} is required`);
  return value;
}

function positiveInteger(value: JsonValue | undefined, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function positiveNumber(value: JsonValue | undefined, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive finite number`);
  }
  return value;
}

function endianFlag(value: JsonValue | undefined): 0 | 1 {
  if (value !== 0 && value !== 1) throw new TypeError("image is_bigendian must be 0 or 1");
  return value;
}

function decodeBase64(value: string, name: string): Uint8Array {
  const decoded = Buffer.from(value, "base64");
  if (decoded.byteLength === 0) throw new TypeError(`${name} has no bytes`);
  return decoded;
}

function requireFrameLength(
  raw: Uint8Array,
  step: number,
  height: number,
  minimumStep: number,
  name: string,
): void {
  if (step < minimumStep) throw new RangeError(`${name} step is smaller than one pixel row`);
  if (raw.byteLength < step * height) throw new RangeError(`${name} frame is truncated`);
}

function timestamp(source: JsonObject): number {
  const value = source.timestamp_ms;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}
