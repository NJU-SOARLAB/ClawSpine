/** JSON values permitted on the ClawSpine adapter wire protocol. */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export const PROTOCOL_V2 = "2.0" as const;
export const PROTOCOL_V1 = "1.0" as const;

/** Stable, host-neutral capability names. */
export const CAPABILITY_TOOL_CALLS = "adapter.tool-calls" as const;
/** @deprecated Use CAPABILITY_TOOL_CALLS. Kept as a source-compatible v1 boundary. */
export const CAPABILITY_CALLS = CAPABILITY_TOOL_CALLS;
export const CAPABILITY_PROGRESS = "adapter.progress" as const;
export const CAPABILITY_CANCEL = "adapter.cancel" as const;
export const CAPABILITY_HEARTBEAT = "adapter.heartbeat" as const;
export const CAPABILITY_EVENTS = "adapter.events" as const;
export const CAPABILITY_STATE_SNAPSHOT = "adapter.state.snapshot" as const;
export const CAPABILITY_STATE_DELTA = "adapter.state.delta" as const;
export const CAPABILITY_MEDIA_REFERENCE = "adapter.media.reference" as const;
export const CAPABILITY_MEDIA_FETCH = "adapter.media.fetch" as const;
/** @deprecated Use the reference and fetch capabilities separately. */
export const CAPABILITY_MEDIA = "adapter.media" as const;
export const CAPABILITY_V1_SHIM = "adapter.compat.v1-shim" as const;

export type CoreCapabilityName =
  | typeof CAPABILITY_TOOL_CALLS
  | typeof CAPABILITY_PROGRESS
  | typeof CAPABILITY_CANCEL
  | typeof CAPABILITY_HEARTBEAT
  | typeof CAPABILITY_EVENTS
  | typeof CAPABILITY_STATE_SNAPSHOT
  | typeof CAPABILITY_STATE_DELTA
  | typeof CAPABILITY_MEDIA_REFERENCE
  | typeof CAPABILITY_MEDIA_FETCH
  | typeof CAPABILITY_MEDIA
  | typeof CAPABILITY_V1_SHIM;

export type CapabilityName = CoreCapabilityName | (string & {});

export type CapabilityDescriptor = {
  name: CapabilityName;
  version?: string;
  required?: boolean;
  parameters?: JsonObject;
};

export type PeerDescriptor = {
  id: string;
  name: string;
  version?: string;
  metadata?: JsonObject;
};

export type HeartbeatPolicy = {
  interval_ms: number;
  timeout_ms: number;
};

/**
 * Authentication material is legal only in hello. Implementations must never
 * copy it into metadata, events, logs, errors, or negotiated-session objects.
 */
export type HelloAuth =
  | { scheme: "bearer"; token: string }
  | { scheme: "credential_ref"; credential_ref: string };

/** Identity established by the server after authenticating hello. */
export type Principal = {
  principal_id: string;
  display_name?: string;
  roles: readonly string[];
  attributes?: JsonObject;
  auth_method?: string;
};

export type HelloPayload = {
  client: PeerDescriptor;
  supported_protocol_versions: string[];
  capabilities: CapabilityDescriptor[];
  auth?: HelloAuth;
  /** Advertises an optional boundary; it does not imply a bundled v1 codec. */
  compatibility?: {
    v1_shim_available: boolean;
  };
};

export type HelloAckPayload = {
  server: PeerDescriptor;
  selected_protocol_version: string;
  session_id: string;
  /** Trusted identity for the session; only the server may establish it. */
  principal: Principal;
  capabilities: CapabilityDescriptor[];
  heartbeat?: HeartbeatPolicy;
};

export type ToolCallPayload = {
  command_id: string;
  run_id: string;
  robot_id: string;
  tool_name: string;
  arguments: JsonObject;
  metadata?: JsonObject;
  /** Absolute Unix epoch deadline. */
  deadline_ms?: number;
};

export type ToolProgressPayload = {
  command_id: string;
  run_id: string;
  sequence: number;
  progress?: number;
  message?: string;
  data?: JsonValue;
};

export type RemoteError = {
  code: string;
  message: string;
  retryable?: boolean;
  details?: JsonValue;
};

export type MediaReference = {
  media_id: string;
  kind: "image" | "audio" | "video" | "file";
  mime_type: string;
  name?: string;
  size_bytes?: number;
  sha256?: string;
  expires_at_ms?: number;
  metadata?: JsonObject;
};

export type ResultStatus = "ok" | "error" | "cancelled";

export type ToolResultPayload<TOutput extends JsonValue = JsonValue> = {
  command_id: string;
  run_id: string;
  status: ResultStatus;
  output?: TOutput;
  /** Binary content is fetched separately with media.fetch. */
  media?: MediaReference[];
  error?: RemoteError;
  metadata?: JsonObject;
};

export type ToolCancelPayload = {
  command_id: string;
  run_id: string;
  reason?: string;
};

export type ToolCancelAckPayload = {
  command_id: string;
  run_id: string;
  accepted: boolean;
  reason?: string;
};

export type StateSnapshotPayload = {
  robot_id: string;
  run_id?: string;
  revision: number;
  captured_at_ms: number;
  state: JsonObject;
};

export type StateDeltaPayload = {
  robot_id: string;
  run_id?: string;
  base_revision: number;
  revision: number;
  observed_at_ms: number;
  changes: JsonObject;
};

export type MediaReferencePayload = {
  run_id: string;
  command_id?: string;
  references: MediaReference[];
};

export type MediaFetchPayload = {
  media_id: string;
  offset?: number;
  length?: number;
};

/** Chunked transport keeps binary data out of tool.result. */
export type MediaChunkPayload = {
  media_id: string;
  offset: number;
  data_base64: string;
  eof: boolean;
  total_size_bytes?: number;
  sha256?: string;
};

export type HeartbeatPayload = {
  heartbeat_id: string;
};

export type EventSource = {
  kind: "robot" | "tool" | "adapter" | "system";
  id: string;
  component?: string;
};

export type EventSeverity = "debug" | "info" | "warning" | "error" | "critical";

export type EventPayload = {
  event_id: string;
  run_id: string;
  source: EventSource;
  timestamp_ms: number;
  severity: EventSeverity;
  name: string;
  data?: JsonValue;
  metadata?: JsonObject;
};

export type ProtocolErrorPayload = RemoteError;

export type MessageType =
  | "hello"
  | "hello_ack"
  | "tool.call"
  | "tool.progress"
  | "tool.result"
  | "tool.cancel"
  | "tool.cancel_ack"
  | "state.snapshot"
  | "state.delta"
  | "media.reference"
  | "media.fetch"
  | "media.chunk"
  | "heartbeat"
  | "heartbeat_ack"
  | "event"
  | "error";

export type EnvelopeV2<TType extends MessageType, TPayload> = {
  protocol_version: typeof PROTOCOL_V2;
  type: TType;
  message_id: string;
  timestamp_ms: number;
  session_id?: string;
  request_id?: string;
  payload: TPayload;
};

export type HelloMessage = EnvelopeV2<"hello", HelloPayload>;
export type HelloAckMessage = EnvelopeV2<"hello_ack", HelloAckPayload>;
export type ToolCallMessage = EnvelopeV2<"tool.call", ToolCallPayload> & { request_id: string };
export type ToolProgressMessage = EnvelopeV2<"tool.progress", ToolProgressPayload> & {
  request_id: string;
};
export type ToolResultMessage<TOutput extends JsonValue = JsonValue> =
  EnvelopeV2<"tool.result", ToolResultPayload<TOutput>> & { request_id: string };
export type ToolCancelMessage = EnvelopeV2<"tool.cancel", ToolCancelPayload> & { request_id: string };
export type ToolCancelAckMessage = EnvelopeV2<"tool.cancel_ack", ToolCancelAckPayload> & {
  request_id: string;
};
export type StateSnapshotMessage = EnvelopeV2<"state.snapshot", StateSnapshotPayload>;
export type StateDeltaMessage = EnvelopeV2<"state.delta", StateDeltaPayload>;
export type MediaReferenceMessage = EnvelopeV2<"media.reference", MediaReferencePayload>;
export type MediaFetchMessage = EnvelopeV2<"media.fetch", MediaFetchPayload> & { request_id: string };
export type MediaChunkMessage = EnvelopeV2<"media.chunk", MediaChunkPayload> & { request_id: string };
export type HeartbeatMessage = EnvelopeV2<"heartbeat", HeartbeatPayload>;
export type HeartbeatAckMessage = EnvelopeV2<"heartbeat_ack", HeartbeatPayload>;
export type EventMessage = EnvelopeV2<"event", EventPayload>;
export type ProtocolErrorMessage = EnvelopeV2<"error", ProtocolErrorPayload>;

export type ProtocolMessageV2 =
  | HelloMessage
  | HelloAckMessage
  | ToolCallMessage
  | ToolProgressMessage
  | ToolResultMessage
  | ToolCancelMessage
  | ToolCancelAckMessage
  | StateSnapshotMessage
  | StateDeltaMessage
  | MediaReferenceMessage
  | MediaFetchMessage
  | MediaChunkMessage
  | HeartbeatMessage
  | HeartbeatAckMessage
  | EventMessage
  | ProtocolErrorMessage;

/**
 * Server-side, non-wire context binding a tool call to the authenticated
 * session principal. A client cannot forge this field in tool.call.
 */
export type AuthorizedToolCall = {
  message: ToolCallMessage;
  principal: Principal;
};

export function bindPrincipalToToolCall(
  message: ToolCallMessage,
  principal: Principal,
): AuthorizedToolCall {
  return { message, principal };
}

/** Source aliases ease migration while v1 translation remains an external shim. */
export type CallMessage = ToolCallMessage;
export type ProgressMessage = ToolProgressMessage;
export type ResultMessage<TOutput extends JsonValue = JsonValue> = ToolResultMessage<TOutput>;
export type CancelMessage = ToolCancelMessage;
export type CancelAckMessage = ToolCancelAckMessage;
export type CallPayload = ToolCallPayload;
export type ProgressPayload = ToolProgressPayload;
export type ResultPayload<TOutput extends JsonValue = JsonValue> = ToolResultPayload<TOutput>;
export type CancelPayload = ToolCancelPayload;
export type CancelAckPayload = ToolCancelAckPayload;

export const DEFAULT_CLIENT_CAPABILITIES: readonly CapabilityDescriptor[] = [
  { name: CAPABILITY_TOOL_CALLS, version: "2" },
  { name: CAPABILITY_PROGRESS, version: "2" },
  { name: CAPABILITY_CANCEL, version: "2" },
  { name: CAPABILITY_HEARTBEAT, version: "1" },
  { name: CAPABILITY_EVENTS, version: "2" },
  { name: CAPABILITY_STATE_SNAPSHOT, version: "1" },
  { name: CAPABILITY_STATE_DELTA, version: "1" },
  { name: CAPABILITY_MEDIA_REFERENCE, version: "1" },
  { name: CAPABILITY_MEDIA_FETCH, version: "1" },
];

export function capabilityNames(capabilities: readonly CapabilityDescriptor[]): Set<string> {
  return new Set(capabilities.map((capability) => capability.name));
}

export function hasCapability(
  capabilities: readonly CapabilityDescriptor[],
  name: CapabilityName,
): boolean {
  return capabilities.some((capability) => capability.name === name);
}
