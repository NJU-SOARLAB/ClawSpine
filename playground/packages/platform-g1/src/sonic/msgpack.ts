/**
 * Minimal deterministic MessagePack encoder.
 *
 * NVIDIA GEAR SONIC's ROS 2 input handler parses a msgpack map out of a
 * `std_msgs/ByteMultiArray`, so ClawSpine must produce that exact wire format.
 * Only the value shapes `ControlGoalMsg` uses are supported — every other input
 * throws rather than being coerced, because a silently mis-encoded field would
 * reach a whole-body controller as a plausible command.
 *
 * Encoding choices are fixed, not smallest-form-optimised, so the byte output is
 * reproducible and testable:
 *   - map: fixmap (<16 keys) or map16
 *   - string keys: fixstr / str8 with UTF-8 bytes
 *   - number: float64 always (SONIC reads every numeric field as a double)
 *   - boolean: true / false
 *   - array: fixarray (<16) or array16
 */

export type MsgpackValue =
  | boolean
  | number
  | string
  | readonly MsgpackValue[]
  | { readonly [key: string]: MsgpackValue };

export class MsgpackEncodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MsgpackEncodeError";
  }
}

const MAX_DEPTH = 8;
const MAX_ELEMENTS = 65_535;

class Writer {
  #bytes: number[] = [];

  byte(value: number): void {
    this.#bytes.push(value & 0xff);
  }

  bytes(values: Iterable<number>): void {
    for (const value of values) this.byte(value);
  }

  uint16(value: number): void {
    this.byte(value >>> 8);
    this.byte(value);
  }

  float64(value: number): void {
    const buffer = new DataView(new ArrayBuffer(8));
    buffer.setFloat64(0, value, false);
    for (let index = 0; index < 8; index++) this.byte(buffer.getUint8(index));
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.#bytes);
  }
}

function encodeString(writer: Writer, value: string): void {
  const utf8 = new TextEncoder().encode(value);
  if (utf8.byteLength < 32) {
    writer.byte(0xa0 | utf8.byteLength);
  } else if (utf8.byteLength < 256) {
    writer.byte(0xd9);
    writer.byte(utf8.byteLength);
  } else {
    throw new MsgpackEncodeError(`string of ${utf8.byteLength} bytes exceeds the SONIC field bound`);
  }
  writer.bytes(utf8);
}

function encodeValue(writer: Writer, value: MsgpackValue, depth: number): void {
  if (depth > MAX_DEPTH) throw new MsgpackEncodeError("value nesting exceeds the supported depth");
  if (typeof value === "boolean") {
    writer.byte(value ? 0xc3 : 0xc2);
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new MsgpackEncodeError("a non-finite number is never encoded into a robot command");
    }
    writer.byte(0xcb);
    writer.float64(value);
    return;
  }
  if (typeof value === "string") {
    encodeString(writer, value);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ELEMENTS) throw new MsgpackEncodeError("array exceeds the supported length");
    if (value.length < 16) writer.byte(0x90 | value.length);
    else {
      writer.byte(0xdc);
      writer.uint16(value.length);
    }
    for (const item of value) encodeValue(writer, item, depth + 1);
    return;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, MsgpackValue>);
    if (entries.length > MAX_ELEMENTS) throw new MsgpackEncodeError("map exceeds the supported size");
    if (entries.length < 16) writer.byte(0x80 | entries.length);
    else {
      writer.byte(0xde);
      writer.uint16(entries.length);
    }
    for (const [key, item] of entries) {
      encodeString(writer, key);
      encodeValue(writer, item, depth + 1);
    }
    return;
  }
  throw new MsgpackEncodeError(`unsupported msgpack value of type ${typeof value}`);
}

export function encodeMsgpack(value: MsgpackValue): Uint8Array {
  const writer = new Writer();
  encodeValue(writer, value, 0);
  return writer.finish();
}
