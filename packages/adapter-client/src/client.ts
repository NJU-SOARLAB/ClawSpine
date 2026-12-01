import { randomUUID } from "node:crypto";
import WebSocket, { type RawData } from "ws";
import {
  CAPABILITY_CANCEL,
  CAPABILITY_HEARTBEAT,
  CAPABILITY_MEDIA_FETCH,
  CAPABILITY_TOOL_CALLS,
  DEFAULT_CLIENT_CAPABILITIES,
  PROTOCOL_V1,
  PROTOCOL_V2,
  V2_JSON_CODEC,
  capabilityNames,
  indexProtocolShims,
  type CapabilityDescriptor,
  type HeartbeatAckMessage,
  type HeartbeatMessage,
  type HelloAckMessage,
  type HelloAuth,
  type HelloMessage,
  type JsonObject,
  type JsonValue,
  type LegacyProtocolShim,
  type MediaChunkMessage,
  type MediaFetchMessage,
  type ProtocolCodec,
  type ProtocolMessageV2,
  type ToolCallMessage,
  type ToolCancelMessage,
  type ToolProgressMessage,
  type ToolResultMessage,
  type ToolResultPayload,
  type WireData,
} from "@clawspine/adapter-protocol";
import {
  AdapterClientError,
  CallCancelledError,
  CallTimeoutError,
  ConnectionError,
  DisconnectedError,
  MediaFetchError,
  NegotiationError,
  RemoteCallError,
} from "./errors.js";
import {
  DEFAULT_RECONNECT_POLICY,
  type AdapterClientConfig,
  type CallHandle,
  type CallOptions,
  type ClientEventListener,
  type ClientEventMap,
  type ClientEventName,
  type ClientState,
  type MediaFetchOptions,
  type MediaFetchResult,
  type NegotiatedSession,
  type PendingCall,
  type PendingMediaFetch,
  type ReconnectPolicy,
} from "./types.js";

type HelloWaiter = {
  resolve: (message: HelloAckMessage) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const NORMAL_CLOSE = 1000;
const HEARTBEAT_TIMEOUT_CLOSE = 4000;

function mergeReconnectPolicy(input: Partial<ReconnectPolicy> | undefined): ReconnectPolicy {
  return { ...DEFAULT_RECONNECT_POLICY, ...input };
}

function rawDataToWireData(data: RawData): WireData {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return data;
}

function delayWithJitter(baseMs: number, jitterRatio: number): number {
  if (jitterRatio <= 0) return baseMs;
  const spread = baseMs * jitterRatio;
  return Math.max(0, Math.round(baseMs - spread + Math.random() * spread * 2));
}

function redactSecrets(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") {
    return secrets.reduce(
      (redacted, secret) => redacted.replaceAll(secret, "[REDACTED]"),
      value,
    );
  }
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item, secrets));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactSecrets(item, secrets)]),
    );
  }
  return value;
}

function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  if (typeof value === "string") return secrets.some((secret) => value.includes(secret));
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, secrets));
  if (value && typeof value === "object") {
    return Object.values(value).some((item) => containsSecret(item, secrets));
  }
  return false;
}

/**
 * Instance-scoped Protocol v2 client. It owns no agent-host state and imports
 * no OpenClaw or DeepSeek runtime APIs.
 */
export class ClawSpineAdapterClient {
  private readonly config: AdapterClientConfig;
  private readonly auth: HelloAuth | undefined;
  private readonly authSecrets: readonly string[];
  private readonly reconnectPolicy: ReconnectPolicy;
  private readonly capabilities: CapabilityDescriptor[];
  private readonly requiredCapabilities: string[];
  private readonly shims: ReadonlyMap<string, LegacyProtocolShim>;
  private readonly websocketFactory: NonNullable<AdapterClientConfig["websocketFactory"]>;

  private socket: WebSocket | null = null;
  private activeCodec: ProtocolCodec = V2_JSON_CODEC;
  private negotiatedSession: NegotiatedSession | null = null;
  private currentState: ClientState = "idle";
  private explicitClose = false;
  private connectPromise: Promise<NegotiatedSession> | null = null;
  private helloWaiter: HelloWaiter | null = null;
  private pendingCalls = new Map<string, PendingCall>();
  private pendingMediaFetches = new Map<string, PendingMediaFetch>();
  private listeners = new Map<ClientEventName, Set<(event: never) => void>>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private heartbeatAckTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingHeartbeatId: string | null = null;

  constructor(config: AdapterClientConfig) {
    if (!config.url) throw new TypeError("url is required");
    if (!config.client?.id || !config.client.name) {
      throw new TypeError("client.id and client.name are required");
    }

    const { auth, ...configWithoutAuth } = config;
    this.config = configWithoutAuth;
    if (auth && !("token" in auth) && !("credentialRef" in auth)) {
      throw new TypeError("auth must contain token or credentialRef");
    }
    if (auth && "token" in auth && "credentialRef" in auth) {
      throw new TypeError("auth must use exactly one of token or credentialRef");
    }
    if (auth && "token" in auth && (!auth.token || typeof auth.token !== "string")) {
      throw new TypeError("auth.token must be a non-empty string");
    }
    if (auth && "credentialRef" in auth && (!auth.credentialRef || typeof auth.credentialRef !== "string")) {
      throw new TypeError("auth.credentialRef must be a non-empty string");
    }
    this.auth = auth
      ? "token" in auth
        ? { scheme: "bearer", token: auth.token }
        : { scheme: "credential_ref", credential_ref: auth.credentialRef }
      : undefined;
    this.authSecrets = this.auth
      ? [this.auth.scheme === "bearer" ? this.auth.token : this.auth.credential_ref]
      : [];
    if (containsSecret(config.client.metadata, this.authSecrets)) {
      throw new TypeError("authentication credentials are forbidden in client metadata");
    }
    if (this.capabilitiesContainAuth(config.capabilities ?? DEFAULT_CLIENT_CAPABILITIES)) {
      throw new TypeError("authentication credentials are forbidden in capability parameters");
    }
    this.reconnectPolicy = mergeReconnectPolicy(config.reconnect);
    this.capabilities = [...(config.capabilities ?? DEFAULT_CLIENT_CAPABILITIES)];
    this.requiredCapabilities = [...(config.requiredCapabilities ?? [CAPABILITY_TOOL_CALLS])];
    this.shims = indexProtocolShims(config.protocolShims ?? []);
    this.websocketFactory = config.websocketFactory ?? ((url, options) => new WebSocket(url, options));
  }

  get state(): ClientState {
    return this.currentState;
  }

  get session(): NegotiatedSession | null {
    return this.negotiatedSession;
  }

  get isReady(): boolean {
    return this.currentState === "ready" && this.socket?.readyState === WebSocket.OPEN;
  }

  get pendingCallCount(): number {
    return this.pendingCalls.size;
  }

  get pendingMediaFetchCount(): number {
    return this.pendingMediaFetches.size;
  }

  on<K extends ClientEventName>(name: K, listener: ClientEventListener<K>): () => void {
    let listeners = this.listeners.get(name);
    if (!listeners) {
      listeners = new Set();
      this.listeners.set(name, listeners);
    }
    listeners.add(listener as (event: never) => void);
    return () => this.off(name, listener);
  }

  off<K extends ClientEventName>(name: K, listener: ClientEventListener<K>): void {
    this.listeners.get(name)?.delete(listener as (event: never) => void);
  }

  async connect(): Promise<NegotiatedSession> {
    if (this.isReady && this.negotiatedSession) return this.negotiatedSession;
    if (this.connectPromise) return this.connectPromise;

    this.explicitClose = false;
    this.clearReconnectTimer();
    this.connectPromise = this.openAndNegotiate(false).finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  async disconnect(reason = "client disconnect"): Promise<void> {
    this.explicitClose = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();
    this.transition("closing", reason);
    this.rejectHello(new DisconnectedError(reason));
    this.rejectAllPending(new DisconnectedError(reason));
    this.negotiatedSession = null;

    const socket = this.socket;
    this.socket = null;
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          socket.terminate();
          resolve();
        }, 500);
        timer.unref?.();
        socket.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        socket.close(NORMAL_CLOSE, reason);
      });
    }
    this.transition("closed", reason);
  }

  call<TOutput extends JsonValue = JsonValue>(
    toolName: string,
    args: JsonObject,
    options?: CallOptions,
  ): Promise<ToolResultPayload<TOutput>> {
    return this.startCall<TOutput>(toolName, args, options).result;
  }

  startCall<TOutput extends JsonValue = JsonValue>(
    toolName: string,
    args: JsonObject,
    options: CallOptions = {},
  ): CallHandle<TOutput> {
    this.assertReady();
    this.assertCapability(CAPABILITY_TOOL_CALLS);
    if (!toolName) throw new TypeError("toolName is required");
    const requestId = this.makeId("req");
    const commandId = options.commandId ?? this.makeId("cmd");
    const runId = options.runId ?? this.makeId("run");
    const robotId = options.robotId ?? this.config.robotId;
    if (!commandId) throw new TypeError("commandId must be a non-empty string");
    if (!runId) throw new TypeError("runId must be a non-empty string");
    if (!robotId) throw new TypeError("robotId is required in call options or client config");
    this.assertSafeMetadata(options.metadata);

    if (options.signal?.aborted) {
      return {
        requestId,
        commandId,
        runId,
        robotId,
        toolName,
        result: Promise.reject(new CallCancelledError(requestId, "call aborted before send")),
        cancel: () => false,
      };
    }

    const timeoutMs = options.timeoutMs ?? this.config.callTimeoutMs ?? 30_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError("timeoutMs must be a positive finite number");
    }
    const deadlineMs = Date.now() + timeoutMs;

    let resolvePromise!: (payload: ToolResultPayload<TOutput>) => void;
    let rejectPromise!: (error: Error) => void;
    const result = new Promise<ToolResultPayload<TOutput>>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });

    const timer = setTimeout(() => {
      const pending = this.takePending(requestId);
      if (!pending) return;
      this.sendCancelBestEffort(pending, "client timeout");
      pending.reject(new CallTimeoutError(requestId, timeoutMs));
    }, timeoutMs);
    timer.unref?.();

    const pending: PendingCall = {
      requestId,
      commandId,
      runId,
      robotId,
      resolve: resolvePromise as (payload: ToolResultPayload) => void,
      reject: rejectPromise,
      timer,
      lastProgressSequence: -1,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    };

    if (options.signal) {
      const onAbort = () => {
        const active = this.takePending(requestId);
        if (!active) return;
        this.sendCancelBestEffort(active, "abort signal");
        active.reject(new CallCancelledError(requestId, "call aborted"));
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      pending.abortCleanup = () => options.signal?.removeEventListener("abort", onAbort);
    }
    this.pendingCalls.set(requestId, pending);

    const payload = {
      command_id: commandId,
      run_id: runId,
      robot_id: robotId,
      tool_name: toolName,
      arguments: args,
      deadline_ms: deadlineMs,
      ...(options.metadata ? { metadata: options.metadata } : {}),
    };
    const message: ToolCallMessage = this.envelope("tool.call", payload, requestId);

    try {
      this.send(message);
    } catch (error) {
      const active = this.takePending(requestId);
      active?.reject(error instanceof Error ? error : new AdapterClientError(String(error)));
    }

    return {
      requestId,
      commandId,
      runId,
      robotId,
      toolName,
      result,
      cancel: (reason?: string) => this.cancel(requestId, reason),
    };
  }

  cancel(requestId: string, reason?: string): boolean {
    this.assertReady();
    this.assertCapability(CAPABILITY_CANCEL);
    const pending = this.pendingCalls.get(requestId);
    if (!pending) return false;
    const payload = {
      command_id: pending.commandId,
      run_id: pending.runId,
      ...(reason === undefined ? {} : { reason }),
    };
    const message: ToolCancelMessage = this.envelope("tool.cancel", payload, requestId);
    this.send(message);
    return true;
  }

  /** Fetches referenced media over the dedicated chunk stream. */
  fetchMedia(mediaId: string, options: MediaFetchOptions = {}): Promise<MediaFetchResult> {
    this.assertReady();
    this.assertCapability(CAPABILITY_MEDIA_FETCH);
    if (!mediaId) throw new TypeError("mediaId is required");
    const offset = options.offset ?? 0;
    if (!Number.isInteger(offset) || offset < 0) throw new TypeError("offset must be non-negative");
    if (options.length !== undefined && (!Number.isInteger(options.length) || options.length <= 0)) {
      throw new TypeError("length must be a positive integer");
    }

    const requestId = this.makeId("media_req");
    if (options.signal?.aborted) {
      return Promise.reject(new MediaFetchError(requestId, mediaId, "media fetch aborted before send"));
    }

    const timeoutMs = options.timeoutMs ?? this.config.mediaFetchTimeoutMs ?? 30_000;
    let resolvePromise!: (result: MediaFetchResult) => void;
    let rejectPromise!: (error: Error) => void;
    const result = new Promise<MediaFetchResult>((resolve, reject) => {
      resolvePromise = resolve;
      rejectPromise = reject;
    });
    const timer = setTimeout(() => {
      const pending = this.takePendingMediaFetch(requestId);
      pending?.reject(new MediaFetchError(requestId, mediaId, `media fetch timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    const pending: PendingMediaFetch = {
      requestId,
      mediaId,
      startOffset: offset,
      chunks: new Map(),
      resolve: resolvePromise,
      reject: rejectPromise,
      timer,
    };
    if (options.signal) {
      const onAbort = () => {
        const active = this.takePendingMediaFetch(requestId);
        active?.reject(new MediaFetchError(requestId, mediaId, "media fetch aborted"));
      };
      options.signal.addEventListener("abort", onAbort, { once: true });
      pending.abortCleanup = () => options.signal?.removeEventListener("abort", onAbort);
    }
    this.pendingMediaFetches.set(requestId, pending);

    const message: MediaFetchMessage = this.envelope(
      "media.fetch",
      {
        media_id: mediaId,
        ...(offset > 0 ? { offset } : {}),
        ...(options.length === undefined ? {} : { length: options.length }),
      },
      requestId,
    );
    try {
      this.send(message);
    } catch (error) {
      const active = this.takePendingMediaFetch(requestId);
      active?.reject(error instanceof Error ? error : new AdapterClientError(String(error)));
    }
    return result;
  }

  private async openAndNegotiate(isReconnect: boolean): Promise<NegotiatedSession> {
    this.stopHeartbeat();
    this.activeCodec = V2_JSON_CODEC;
    this.negotiatedSession = null;
    this.transition(isReconnect ? "reconnecting" : "connecting");

    const socket = this.websocketFactory(this.config.url, this.config.websocketOptions);
    this.socket = socket;
    this.attachSocketListeners(socket);

    try {
      await this.waitForOpen(socket);
      if (this.socket !== socket || this.explicitClose) {
        throw new DisconnectedError("connection superseded");
      }
      this.transition("negotiating");

      const ackPromise = this.waitForHelloAck();
      const hello = this.buildHello();
      socket.send(V2_JSON_CODEC.encode(hello));
      const ack = await ackPromise;
      const session = this.acceptHelloAck(ack);

      if (this.socket !== socket || this.explicitClose) {
        throw new DisconnectedError("connection closed during negotiation");
      }

      this.negotiatedSession = session;
      this.reconnectAttempts = 0;
      this.transition("ready");
      this.startHeartbeat(ack);
      if (isReconnect) this.emit("reconnected", session);
      return session;
    } catch (error) {
      const normalized = error instanceof Error ? error : new ConnectionError(String(error));
      this.rejectHello(normalized);
      if (this.socket === socket) this.socket = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        socket.terminate();
      }
      if (!this.explicitClose) this.scheduleReconnect(normalized.message);
      throw normalized;
    }
  }

  private waitForOpen(socket: WebSocket): Promise<void> {
    const timeoutMs = this.config.connectTimeoutMs ?? 10_000;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        socket.off("open", onOpen);
        socket.off("error", onError);
        socket.off("close", onClose);
      };
      const onOpen = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(new ConnectionError(`WebSocket connection failed: ${error.message}`, { cause: error }));
      };
      const onClose = () => {
        cleanup();
        reject(new ConnectionError("WebSocket closed before opening"));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new ConnectionError(`WebSocket open timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      socket.once("open", onOpen);
      socket.once("error", onError);
      socket.once("close", onClose);
    });
  }

  private waitForHelloAck(): Promise<HelloAckMessage> {
    const timeoutMs = this.config.helloTimeoutMs ?? 5_000;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.helloWaiter?.timer === timer) this.helloWaiter = null;
        reject(new NegotiationError(`hello negotiation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.helloWaiter = { resolve, reject, timer };
    });
  }

  private buildHello(): HelloMessage {
    const shimVersions = [...this.shims.keys()];
    return {
      protocol_version: PROTOCOL_V2,
      type: "hello",
      message_id: this.makeId("msg"),
      timestamp_ms: Date.now(),
      payload: {
        client: this.config.client,
        supported_protocol_versions: [PROTOCOL_V2, ...shimVersions],
        capabilities: this.capabilities,
        ...(this.auth ? { auth: this.auth } : {}),
        compatibility: {
          v1_shim_available: this.shims.has(PROTOCOL_V1),
        },
      },
    };
  }

  private acceptHelloAck(ack: HelloAckMessage): NegotiatedSession {
    const selectedVersion = ack.payload.selected_protocol_version;
    if (selectedVersion === PROTOCOL_V2) {
      this.activeCodec = V2_JSON_CODEC;
    } else {
      const shim = this.shims.get(selectedVersion);
      if (!shim) throw new NegotiationError(`server selected unsupported protocol ${selectedVersion}`);
      this.activeCodec = shim;
    }

    const serverCapabilityNames = capabilityNames(ack.payload.capabilities);
    const missing = this.requiredCapabilities.filter((name) => !serverCapabilityNames.has(name));
    if (missing.length > 0) {
      throw new NegotiationError(`server is missing required capabilities: ${missing.join(", ")}`);
    }

    return {
      protocolVersion: selectedVersion,
      sessionId: ack.payload.session_id,
      server: ack.payload.server,
      principal: Object.freeze({
        ...ack.payload.principal,
        roles: Object.freeze([...ack.payload.principal.roles]),
      }),
      capabilities: Object.freeze([...ack.payload.capabilities]),
    };
  }

  private attachSocketListeners(socket: WebSocket): void {
    socket.on("message", (data) => this.handleRawMessage(socket, data));
    socket.on("close", (code, reason) => this.handleSocketClose(socket, code, reason.toString()));
    socket.on("error", (error) => {
      if (this.socket === socket) this.emit("protocolError", error);
    });
  }

  private handleRawMessage(socket: WebSocket, data: RawData): void {
    if (this.socket !== socket) return;
    try {
      const codec = this.currentState === "negotiating" ? V2_JSON_CODEC : this.activeCodec;
      const decoded = codec.decode(rawDataToWireData(data));
      const message = (this.authSecrets.length > 0
        ? redactSecrets(decoded, this.authSecrets)
        : decoded) as ProtocolMessageV2;
      this.routeMessage(message);
    } catch (error) {
      this.emit("protocolError", error instanceof Error ? error : new Error(String(error)));
    }
  }

  private routeMessage(message: ProtocolMessageV2): void {
    switch (message.type) {
      case "hello_ack": {
        const waiter = this.helloWaiter;
        if (!waiter) {
          this.emit("protocolError", new NegotiationError("unexpected hello_ack"));
          return;
        }
        clearTimeout(waiter.timer);
        this.helloWaiter = null;
        waiter.resolve(message);
        return;
      }
      case "tool.progress":
        this.handleProgress(message);
        return;
      case "tool.result":
        this.handleResult(message);
        return;
      case "tool.cancel_ack": {
        const pending = this.pendingCalls.get(message.request_id);
        if (pending && !this.matchesPendingCall(message.payload, pending)) return;
        this.emit("cancelAck", message);
        return;
      }
      case "state.snapshot":
        this.emit("stateSnapshot", message);
        return;
      case "state.delta":
        this.emit("stateDelta", message);
        return;
      case "media.reference":
        this.emit("mediaReference", message);
        return;
      case "media.chunk":
        this.emit("mediaChunk", message);
        this.handleMediaChunk(message);
        return;
      case "heartbeat":
        this.sendHeartbeatAck(message);
        return;
      case "heartbeat_ack":
        this.acceptHeartbeatAck(message);
        return;
      case "event":
        this.emit("event", message);
        return;
      case "error": {
        this.emit("serverError", message);
        if (message.request_id) {
          const pendingCall = this.takePending(message.request_id);
          if (pendingCall) {
            pendingCall.reject(new RemoteCallError(message.request_id, message.payload));
            return;
          }
          const pendingMedia = this.takePendingMediaFetch(message.request_id);
          pendingMedia?.reject(
            new MediaFetchError(
              message.request_id,
              pendingMedia.mediaId,
              `${message.payload.code}: ${message.payload.message}`,
            ),
          );
        } else if (this.currentState === "negotiating") {
          this.rejectHello(new NegotiationError(`${message.payload.code}: ${message.payload.message}`));
        }
        return;
      }
      case "hello":
      case "tool.call":
      case "tool.cancel":
      case "media.fetch":
        this.emit("protocolError", new AdapterClientError(`unexpected inbound ${message.type}`));
    }
  }

  private handleProgress(message: ToolProgressMessage): void {
    const pending = this.pendingCalls.get(message.request_id);
    if (!pending) return;
    if (!this.matchesPendingCall(message.payload, pending)) return;
    if (message.payload.sequence <= pending.lastProgressSequence) return;
    pending.lastProgressSequence = message.payload.sequence;
    pending.onProgress?.(message);
    this.emit("progress", message);
  }

  private handleResult(message: ToolResultMessage): void {
    const candidate = this.pendingCalls.get(message.request_id);
    if (!candidate || !this.matchesPendingCall(message.payload, candidate)) return;
    const pending = this.takePending(message.request_id);
    if (!pending) return;
    if (message.payload.status === "ok") {
      pending.resolve(message.payload);
      return;
    }
    if (message.payload.status === "cancelled") {
      pending.reject(
        new CallCancelledError(
          message.request_id,
          message.payload.error?.message ?? "remote call cancelled",
        ),
      );
      return;
    }
    pending.reject(
      new RemoteCallError(
        message.request_id,
        message.payload.error ?? {
          code: "REMOTE_ERROR",
          message: "remote call failed without an error payload",
        },
      ),
    );
  }

  private matchesPendingCall(
    payload: { command_id: string; run_id: string },
    pending: PendingCall,
  ): boolean {
    if (payload.command_id === pending.commandId && payload.run_id === pending.runId) return true;
    this.emit(
      "protocolError",
      new AdapterClientError(`correlation mismatch for request ${pending.requestId}`),
    );
    return false;
  }

  private handleMediaChunk(message: MediaChunkMessage): void {
    const pending = this.pendingMediaFetches.get(message.request_id);
    if (!pending) return;
    if (message.payload.media_id !== pending.mediaId) {
      this.emit(
        "protocolError",
        new AdapterClientError(`media correlation mismatch for request ${pending.requestId}`),
      );
      return;
    }

    const chunk = Uint8Array.from(Buffer.from(message.payload.data_base64, "base64"));
    const existing = pending.chunks.get(message.payload.offset);
    if (existing && !Buffer.from(existing).equals(Buffer.from(chunk))) {
      const active = this.takePendingMediaFetch(message.request_id);
      active?.reject(
        new MediaFetchError(message.request_id, pending.mediaId, "conflicting media chunk offset"),
      );
      return;
    }
    pending.chunks.set(message.payload.offset, chunk);
    if (message.payload.total_size_bytes !== undefined) {
      pending.totalSizeBytes = message.payload.total_size_bytes;
    }
    if (message.payload.sha256 !== undefined) pending.sha256 = message.payload.sha256;
    if (message.payload.eof) pending.eofOffset = message.payload.offset + chunk.byteLength;
    this.tryCompleteMediaFetch(pending);
  }

  private tryCompleteMediaFetch(pending: PendingMediaFetch): void {
    if (pending.eofOffset === undefined) return;
    const ordered = [...pending.chunks.entries()].sort(([left], [right]) => left - right);
    let expectedOffset = pending.startOffset;
    const chunks: Uint8Array[] = [];
    for (const [offset, chunk] of ordered) {
      if (offset !== expectedOffset) return;
      chunks.push(chunk);
      expectedOffset += chunk.byteLength;
    }
    if (expectedOffset !== pending.eofOffset) return;

    const active = this.takePendingMediaFetch(pending.requestId);
    if (!active) return;
    const combined = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    active.resolve({
      requestId: active.requestId,
      mediaId: active.mediaId,
      data: Uint8Array.from(combined),
      ...(active.totalSizeBytes === undefined ? {} : { totalSizeBytes: active.totalSizeBytes }),
      ...(active.sha256 === undefined ? {} : { sha256: active.sha256 }),
    });
  }

  private handleSocketClose(socket: WebSocket, code: number, reason: string): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.stopHeartbeat();
    this.negotiatedSession = null;
    const detail = reason || `WebSocket closed with code ${code}`;
    const error = new DisconnectedError(detail);
    this.rejectHello(error);
    this.rejectAllPending(error);

    if (this.explicitClose) {
      this.transition("closed", detail);
      return;
    }
    this.scheduleReconnect(detail);
  }

  private scheduleReconnect(reason: string): void {
    if (this.explicitClose || !this.reconnectPolicy.enabled || this.reconnectTimer) {
      if (!this.reconnectPolicy.enabled) this.transition("closed", reason);
      return;
    }
    if (this.reconnectAttempts >= this.reconnectPolicy.maxAttempts) {
      this.transition("closed", "reconnect attempts exhausted");
      return;
    }

    const exponential = Math.min(
      this.reconnectPolicy.initialDelayMs * this.reconnectPolicy.multiplier ** this.reconnectAttempts,
      this.reconnectPolicy.maxDelayMs,
    );
    const waitMs = delayWithJitter(exponential, this.reconnectPolicy.jitterRatio);
    this.reconnectAttempts += 1;
    this.transition("reconnecting", reason);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.openAndNegotiate(true).catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.scheduleReconnect(message);
      });
    }, waitMs);
    this.reconnectTimer.unref?.();
  }

  private startHeartbeat(ack: HelloAckMessage): void {
    if (!this.sessionHasCapability(CAPABILITY_HEARTBEAT)) return;
    const intervalMs = ack.payload.heartbeat?.interval_ms ?? this.config.heartbeatIntervalMs ?? 10_000;
    const timeoutMs = ack.payload.heartbeat?.timeout_ms ?? this.config.heartbeatTimeoutMs ?? 3_000;
    if (intervalMs <= 0 || timeoutMs <= 0) return;

    this.heartbeatInterval = setInterval(() => {
      if (!this.isReady) return;
      if (this.pendingHeartbeatId) {
        this.failHeartbeat("previous heartbeat was not acknowledged");
        return;
      }
      const heartbeatId = this.makeId("hb");
      this.pendingHeartbeatId = heartbeatId;
      const message: HeartbeatMessage = this.envelope("heartbeat", {
        heartbeat_id: heartbeatId,
      });
      this.send(message);
      this.heartbeatAckTimer = setTimeout(() => {
        if (this.pendingHeartbeatId === heartbeatId) {
          this.failHeartbeat(`heartbeat ${heartbeatId} timed out`);
        }
      }, timeoutMs);
      this.heartbeatAckTimer.unref?.();
    }, intervalMs);
    this.heartbeatInterval.unref?.();
  }

  private sendHeartbeatAck(message: HeartbeatMessage): void {
    if (!this.isReady) return;
    const ack: HeartbeatAckMessage = this.envelope("heartbeat_ack", {
      heartbeat_id: message.payload.heartbeat_id,
    });
    this.send(ack);
  }

  private acceptHeartbeatAck(message: HeartbeatAckMessage): void {
    if (message.payload.heartbeat_id !== this.pendingHeartbeatId) return;
    this.pendingHeartbeatId = null;
    if (this.heartbeatAckTimer) clearTimeout(this.heartbeatAckTimer);
    this.heartbeatAckTimer = null;
  }

  private failHeartbeat(reason: string): void {
    this.emit("protocolError", new ConnectionError(reason));
    const socket = this.socket;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.close(HEARTBEAT_TIMEOUT_CLOSE, reason.slice(0, 120));
    }
  }

  private stopHeartbeat(): void {
    if (this.heartbeatInterval) clearInterval(this.heartbeatInterval);
    if (this.heartbeatAckTimer) clearTimeout(this.heartbeatAckTimer);
    this.heartbeatInterval = null;
    this.heartbeatAckTimer = null;
    this.pendingHeartbeatId = null;
  }

  private sendCancelBestEffort(pending: PendingCall, reason: string): void {
    if (!this.isReady || !this.sessionHasCapability(CAPABILITY_CANCEL)) return;
    try {
      const message: ToolCancelMessage = this.envelope(
        "tool.cancel",
        {
          command_id: pending.commandId,
          run_id: pending.runId,
          reason,
        },
        pending.requestId,
      );
      this.send(message);
    } catch {
      // The original timeout/abort error is more useful to the caller.
    }
  }

  private send(message: ProtocolMessageV2): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) throw new DisconnectedError();
    socket.send(this.activeCodec.encode(message));
  }

  private envelope<TType extends ProtocolMessageV2["type"], TPayload>(
    type: TType,
    payload: TPayload,
    requestId?: string,
  ): Extract<ProtocolMessageV2, { type: TType }> {
    const sessionId = this.negotiatedSession?.sessionId;
    return {
      protocol_version: PROTOCOL_V2,
      type,
      message_id: this.makeId("msg"),
      timestamp_ms: Date.now(),
      ...(sessionId ? { session_id: sessionId } : {}),
      ...(requestId ? { request_id: requestId } : {}),
      payload,
    } as unknown as Extract<ProtocolMessageV2, { type: TType }>;
  }

  private assertReady(): void {
    if (!this.isReady) throw new DisconnectedError("adapter client is not ready");
  }

  private assertCapability(name: string): void {
    if (!this.sessionHasCapability(name)) {
      throw new NegotiationError(`server did not negotiate capability ${name}`);
    }
  }

  private sessionHasCapability(name: string): boolean {
    return this.negotiatedSession?.capabilities.some((capability) => capability.name === name) ?? false;
  }

  private takePending(requestId: string): PendingCall | undefined {
    const pending = this.pendingCalls.get(requestId);
    if (!pending) return undefined;
    this.pendingCalls.delete(requestId);
    clearTimeout(pending.timer);
    pending.abortCleanup?.();
    return pending;
  }

  private takePendingMediaFetch(requestId: string): PendingMediaFetch | undefined {
    const pending = this.pendingMediaFetches.get(requestId);
    if (!pending) return undefined;
    this.pendingMediaFetches.delete(requestId);
    clearTimeout(pending.timer);
    pending.abortCleanup?.();
    return pending;
  }

  private rejectAllPending(error: Error): void {
    for (const requestId of [...this.pendingCalls.keys()]) {
      this.takePending(requestId)?.reject(error);
    }
    for (const requestId of [...this.pendingMediaFetches.keys()]) {
      this.takePendingMediaFetch(requestId)?.reject(error);
    }
  }

  private assertSafeMetadata(metadata: JsonObject | undefined): void {
    if (containsSecret(metadata, this.authSecrets)) {
      throw new TypeError("authentication credentials are forbidden in call metadata");
    }
  }

  private capabilitiesContainAuth(capabilities: readonly CapabilityDescriptor[]): boolean {
    return capabilities.some((capability) => containsSecret(capability.parameters, this.authSecrets));
  }

  private rejectHello(error: Error): void {
    const waiter = this.helloWaiter;
    if (!waiter) return;
    this.helloWaiter = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private transition(current: ClientState, reason?: string): void {
    const previous = this.currentState;
    if (previous === current && reason === undefined) return;
    this.currentState = current;
    this.emit("state", {
      previous,
      current,
      ...(reason === undefined ? {} : { reason }),
    });
  }

  private emit<K extends ClientEventName>(name: K, event: ClientEventMap[K]): void {
    for (const listener of this.listeners.get(name) ?? []) {
      try {
        listener(event as never);
      } catch {
        // Listener failures must not corrupt transport state.
      }
    }
  }

  private makeId(prefix: string): string {
    return `${prefix}_${randomUUID().replaceAll("-", "")}`;
  }
}
