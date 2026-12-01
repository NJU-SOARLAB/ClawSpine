import type {
  CapabilityDescriptor,
  EventMessage,
  JsonObject,
  JsonValue,
  LegacyProtocolShim,
  MediaChunkMessage,
  MediaReferenceMessage,
  PeerDescriptor,
  Principal,
  ProtocolErrorMessage,
  StateDeltaMessage,
  StateSnapshotMessage,
  ToolCancelAckMessage,
  ToolProgressMessage,
  ToolResultPayload,
} from "@clawspine/adapter-protocol";
import type WebSocket from "ws";
import type { ClientOptions } from "ws";

export type ClientState =
  | "idle"
  | "connecting"
  | "negotiating"
  | "ready"
  | "reconnecting"
  | "closing"
  | "closed";

export type ReconnectPolicy = {
  enabled: boolean;
  initialDelayMs: number;
  maxDelayMs: number;
  multiplier: number;
  jitterRatio: number;
  maxAttempts: number;
};

export type AdapterClientAuth =
  | { token: string; credentialRef?: never }
  | { credentialRef: string; token?: never };

export type AdapterClientConfig = {
  url: string;
  client: PeerDescriptor;
  /** Default target; individual calls may override it. */
  robotId?: string;
  /** Authentication is sent only in hello and is never exposed via session/events. */
  auth?: AdapterClientAuth;
  capabilities?: CapabilityDescriptor[];
  requiredCapabilities?: string[];
  connectTimeoutMs?: number;
  helloTimeoutMs?: number;
  callTimeoutMs?: number;
  mediaFetchTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  reconnect?: Partial<ReconnectPolicy>;
  websocketOptions?: ClientOptions;
  websocketFactory?: (url: string, options?: ClientOptions) => WebSocket;
  protocolShims?: LegacyProtocolShim[];
};

export type NegotiatedSession = {
  protocolVersion: string;
  sessionId: string;
  server: PeerDescriptor;
  /** Server-established identity. Authentication credentials are deliberately absent. */
  principal: Principal;
  capabilities: readonly CapabilityDescriptor[];
};

export type CallOptions = {
  commandId?: string;
  runId?: string;
  robotId?: string;
  timeoutMs?: number;
  metadata?: JsonObject;
  signal?: AbortSignal;
  onProgress?: (message: ToolProgressMessage) => void;
};

export type CallHandle<TOutput extends JsonValue = JsonValue> = {
  requestId: string;
  commandId: string;
  runId: string;
  robotId: string;
  toolName: string;
  result: Promise<ToolResultPayload<TOutput>>;
  cancel: (reason?: string) => boolean;
};

export type MediaFetchOptions = {
  offset?: number;
  length?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type MediaFetchResult = {
  requestId: string;
  mediaId: string;
  data: Uint8Array;
  totalSizeBytes?: number;
  sha256?: string;
};

export type StateChange = {
  previous: ClientState;
  current: ClientState;
  reason?: string;
};

export type ClientEventMap = {
  state: StateChange;
  progress: ToolProgressMessage;
  event: EventMessage;
  cancelAck: ToolCancelAckMessage;
  stateSnapshot: StateSnapshotMessage;
  stateDelta: StateDeltaMessage;
  mediaReference: MediaReferenceMessage;
  mediaChunk: MediaChunkMessage;
  protocolError: Error;
  serverError: ProtocolErrorMessage;
  reconnected: NegotiatedSession;
};

export type ClientEventName = keyof ClientEventMap;
export type ClientEventListener<K extends ClientEventName> = (event: ClientEventMap[K]) => void;

export const DEFAULT_RECONNECT_POLICY: ReconnectPolicy = {
  enabled: true,
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  multiplier: 2,
  jitterRatio: 0.2,
  maxAttempts: Number.POSITIVE_INFINITY,
};

export type PendingCall = {
  requestId: string;
  commandId: string;
  runId: string;
  robotId: string;
  resolve: (payload: ToolResultPayload) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  onProgress?: (message: ToolProgressMessage) => void;
  abortCleanup?: () => void;
  lastProgressSequence: number;
};

export type PendingMediaFetch = {
  requestId: string;
  mediaId: string;
  startOffset: number;
  chunks: Map<number, Uint8Array>;
  eofOffset?: number;
  totalSizeBytes?: number;
  sha256?: string;
  resolve: (result: MediaFetchResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  abortCleanup?: () => void;
};
