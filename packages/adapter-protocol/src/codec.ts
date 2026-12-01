import {
  PROTOCOL_V2,
  type JsonObject,
  type MessageType,
  type ProtocolMessageV2,
} from "./types.js";

export type WireData = string | ArrayBuffer | Uint8Array;

export interface ProtocolCodec {
  readonly protocolVersion: string;
  encode(message: ProtocolMessageV2): string | Uint8Array;
  decode(data: WireData): ProtocolMessageV2;
}

export class ProtocolDecodeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProtocolDecodeError";
  }
}

const MESSAGE_TYPES: ReadonlySet<string> = new Set<MessageType>([
  "hello",
  "hello_ack",
  "tool.call",
  "tool.progress",
  "tool.result",
  "tool.cancel",
  "tool.cancel_ack",
  "state.snapshot",
  "state.delta",
  "media.reference",
  "media.fetch",
  "media.chunk",
  "heartbeat",
  "heartbeat_ack",
  "event",
  "error",
]);
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toText(data: WireData): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  return new TextDecoder().decode(data);
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new ProtocolDecodeError(`${key} must be a non-empty string`);
  }
  return value;
}

function requireRequestId(record: Record<string, unknown>): void {
  requireString(record, "request_id");
}

function requireNonNegativeInteger(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new ProtocolDecodeError(`${key} must be a non-negative integer`);
  }
  return value as number;
}

function validateMediaReference(value: unknown): void {
  if (!isObject(value)) throw new ProtocolDecodeError("media reference must be an object");
  requireString(value, "media_id");
  requireString(value, "mime_type");
  if (!["image", "audio", "video", "file"].includes(String(value.kind))) {
    throw new ProtocolDecodeError("media reference kind is invalid");
  }
  if ("data_base64" in value) {
    throw new ProtocolDecodeError("inline media is forbidden; use media.fetch");
  }
}

function validatePayload(type: MessageType, payload: Record<string, unknown>): void {
  switch (type) {
    case "hello": {
      if (!isObject(payload.client)) throw new ProtocolDecodeError("hello.client is required");
      const versions = payload.supported_protocol_versions;
      if (!Array.isArray(versions) || versions.length === 0 || versions.some((v) => typeof v !== "string")) {
        throw new ProtocolDecodeError("hello.supported_protocol_versions must be a non-empty string array");
      }
      if (!Array.isArray(payload.capabilities)) {
        throw new ProtocolDecodeError("hello.capabilities must be an array");
      }
      if (payload.auth !== undefined) {
        if (!isObject(payload.auth)) throw new ProtocolDecodeError("hello.auth must be an object");
        if (payload.auth.scheme === "bearer") {
          requireString(payload.auth, "token");
          if ("credential_ref" in payload.auth) {
            throw new ProtocolDecodeError("hello.auth cannot mix token and credential_ref");
          }
        }
        else if (payload.auth.scheme === "credential_ref") {
          requireString(payload.auth, "credential_ref");
          if ("token" in payload.auth) {
            throw new ProtocolDecodeError("hello.auth cannot mix token and credential_ref");
          }
        } else {
          throw new ProtocolDecodeError("hello.auth scheme is invalid");
        }
      }
      break;
    }
    case "hello_ack": {
      requireString(payload, "selected_protocol_version");
      requireString(payload, "session_id");
      if (!isObject(payload.server)) throw new ProtocolDecodeError("hello_ack.server is required");
      if (!Array.isArray(payload.capabilities)) {
        throw new ProtocolDecodeError("hello_ack.capabilities must be an array");
      }
      if (!isObject(payload.principal)) {
        throw new ProtocolDecodeError("hello_ack.principal is required");
      }
      requireString(payload.principal, "principal_id");
      if (!Array.isArray(payload.principal.roles) || payload.principal.roles.some((v) => typeof v !== "string")) {
        throw new ProtocolDecodeError("hello_ack.principal.roles must be a string array");
      }
      break;
    }
    case "tool.call":
      requireString(payload, "command_id");
      requireString(payload, "run_id");
      requireString(payload, "robot_id");
      requireString(payload, "tool_name");
      if (!isObject(payload.arguments)) {
        throw new ProtocolDecodeError("tool.call.arguments must be an object");
      }
      break;
    case "tool.progress":
      requireString(payload, "command_id");
      requireString(payload, "run_id");
      requireNonNegativeInteger(payload, "sequence");
      if (
        payload.progress !== undefined &&
        (typeof payload.progress !== "number" || payload.progress < 0 || payload.progress > 1)
      ) {
        throw new ProtocolDecodeError("tool.progress.progress must be between 0 and 1");
      }
      break;
    case "tool.result":
      requireString(payload, "command_id");
      requireString(payload, "run_id");
      if (payload.status !== "ok" && payload.status !== "error" && payload.status !== "cancelled") {
        throw new ProtocolDecodeError("tool.result.status is invalid");
      }
      if (payload.status === "error" && !isObject(payload.error)) {
        throw new ProtocolDecodeError("tool.result.error is required when status=error");
      }
      if (payload.media !== undefined) {
        if (!Array.isArray(payload.media)) throw new ProtocolDecodeError("tool.result.media must be an array");
        payload.media.forEach(validateMediaReference);
      }
      break;
    case "tool.cancel":
      requireString(payload, "command_id");
      requireString(payload, "run_id");
      break;
    case "tool.cancel_ack":
      requireString(payload, "command_id");
      requireString(payload, "run_id");
      if (typeof payload.accepted !== "boolean") {
        throw new ProtocolDecodeError("tool.cancel_ack.accepted must be a boolean");
      }
      break;
    case "state.snapshot":
      requireString(payload, "robot_id");
      requireNonNegativeInteger(payload, "revision");
      if (typeof payload.captured_at_ms !== "number" || !isObject(payload.state)) {
        throw new ProtocolDecodeError("state.snapshot captured_at_ms/state are required");
      }
      break;
    case "state.delta": {
      requireString(payload, "robot_id");
      const baseRevision = requireNonNegativeInteger(payload, "base_revision");
      const revision = requireNonNegativeInteger(payload, "revision");
      if (revision <= baseRevision) {
        throw new ProtocolDecodeError("state.delta revision must be greater than base_revision");
      }
      if (typeof payload.observed_at_ms !== "number" || !isObject(payload.changes)) {
        throw new ProtocolDecodeError("state.delta observed_at_ms/changes are required");
      }
      break;
    }
    case "media.reference":
      requireString(payload, "run_id");
      if (!Array.isArray(payload.references) || payload.references.length === 0) {
        throw new ProtocolDecodeError("media.reference.references must be a non-empty array");
      }
      payload.references.forEach(validateMediaReference);
      break;
    case "media.fetch":
      requireString(payload, "media_id");
      if (payload.offset !== undefined) requireNonNegativeInteger(payload, "offset");
      if (
        payload.length !== undefined &&
        (!Number.isInteger(payload.length) || (payload.length as number) <= 0)
      ) {
        throw new ProtocolDecodeError("media.fetch.length must be a positive integer");
      }
      break;
    case "media.chunk":
      requireString(payload, "media_id");
      requireNonNegativeInteger(payload, "offset");
      if (
        typeof payload.data_base64 !== "string" ||
        !BASE64_PATTERN.test(payload.data_base64) ||
        typeof payload.eof !== "boolean"
      ) {
        throw new ProtocolDecodeError("media.chunk data_base64/eof are required");
      }
      break;
    case "heartbeat":
    case "heartbeat_ack":
      requireString(payload, "heartbeat_id");
      break;
    case "event":
      requireString(payload, "event_id");
      requireString(payload, "run_id");
      requireString(payload, "name");
      if (!isObject(payload.source)) throw new ProtocolDecodeError("event.source is required");
      requireString(payload.source, "kind");
      requireString(payload.source, "id");
      if (typeof payload.timestamp_ms !== "number" || !Number.isFinite(payload.timestamp_ms)) {
        throw new ProtocolDecodeError("event.timestamp_ms must be a finite number");
      }
      if (!["debug", "info", "warning", "error", "critical"].includes(String(payload.severity))) {
        throw new ProtocolDecodeError("event.severity is invalid");
      }
      break;
    case "error":
      requireString(payload, "code");
      requireString(payload, "message");
      break;
  }
}

/** Parse and perform the minimum type-specific validation needed by clients. */
export function parseV2Message(value: unknown): ProtocolMessageV2 {
  if (!isObject(value)) throw new ProtocolDecodeError("message must be an object");
  if (value.protocol_version !== PROTOCOL_V2) {
    throw new ProtocolDecodeError(`unsupported envelope version: ${String(value.protocol_version)}`);
  }
  const type = requireString(value, "type");
  if (!MESSAGE_TYPES.has(type)) throw new ProtocolDecodeError(`unknown message type: ${type}`);
  requireString(value, "message_id");
  if (typeof value.timestamp_ms !== "number" || !Number.isFinite(value.timestamp_ms)) {
    throw new ProtocolDecodeError("timestamp_ms must be a finite number");
  }
  if (!isObject(value.payload)) throw new ProtocolDecodeError("payload must be an object");

  if (
    [
      "tool.call",
      "tool.progress",
      "tool.result",
      "tool.cancel",
      "tool.cancel_ack",
      "media.fetch",
      "media.chunk",
    ].includes(type)
  ) {
    requireRequestId(value);
  }
  validatePayload(type as MessageType, value.payload);
  return value as ProtocolMessageV2;
}

export function decodeV2Message(data: WireData): ProtocolMessageV2 {
  try {
    return parseV2Message(JSON.parse(toText(data)) as JsonObject);
  } catch (error) {
    if (error instanceof ProtocolDecodeError) throw error;
    throw new ProtocolDecodeError("invalid JSON message", { cause: error });
  }
}

export function encodeV2Message(message: ProtocolMessageV2): string {
  parseV2Message(message);
  return JSON.stringify(message);
}

export const V2_JSON_CODEC: ProtocolCodec = {
  protocolVersion: PROTOCOL_V2,
  encode: encodeV2Message,
  decode: decodeV2Message,
};
