import { once } from "node:events";
import type { AddressInfo } from "node:net";
import {
  CAPABILITY_CANCEL,
  CAPABILITY_EVENTS,
  CAPABILITY_HEARTBEAT,
  CAPABILITY_MEDIA_FETCH,
  CAPABILITY_MEDIA_REFERENCE,
  CAPABILITY_PROGRESS,
  CAPABILITY_STATE_DELTA,
  CAPABILITY_STATE_SNAPSHOT,
  CAPABILITY_TOOL_CALLS,
  PROTOCOL_V2,
  V2_JSON_CODEC,
  type EventMessage,
  type JsonObject,
  type MediaReference,
  type ProtocolMessageV2,
  type StateDeltaMessage,
  type StateSnapshotMessage,
  type ToolCallMessage,
  type ToolProgressMessage,
  type ToolResultMessage,
} from "@clawspine/adapter-protocol";
import type {
  ActiveAgentView,
  AgentEventSubscription,
  AgentMessageInput,
  AgentOpenOptions,
  DispatchInvocation,
  DispatchOptions,
  DshAgentPluginSpec,
} from "@clawspine/dsh-runtime";
import { stableAgentSessionId } from "@clawspine/dsh-runtime";
import { InMemoryMissionDomainStore, type MissionDomainStore } from "@clawspine/core";
import type {
  Context as DshContext,
  ImageAttachmentRef,
  SaveImageAttachment,
  ToolDefinition,
  ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import { Context } from "@clawspine/dsh-runtime/compat";
import WebSocket, { WebSocketServer } from "ws";
import ClawSpineDshAdapter, { type Config } from "../src/index.js";

export const TEST_TOKEN_ENV = "CLAWSPINE_DSH_ADAPTER_TEST_TOKEN";
process.env[TEST_TOKEN_ENV] ??= "adapter-test-token";

export type CallHandler = (
  message: ToolCallMessage,
  socket: WebSocket,
  server: FakeProtocolServer,
) => void | Promise<void>;

export class FakeProtocolServer {
  readonly wss = new WebSocketServer({ port: 0 });
  readonly calls: ToolCallMessage[] = [];
  readonly cancels: ProtocolMessageV2[] = [];
  readonly hellos: ProtocolMessageV2[] = [];
  readonly media = new Map<string, Uint8Array>();
  readonly sockets = new Set<WebSocket>();
  readonly clientIds = new Map<WebSocket, string>();
  readonly callClientIds = new WeakMap<ToolCallMessage, string>();
  onCall: CallHandler | undefined;
  principalForClient: (clientId: string) => string = (clientId) => clientId;
  acknowledgeHeartbeats = true;
  heartbeatIntervalMs = 40;
  heartbeatTimeoutMs = 30;

  async start(): Promise<string> {
    if (!this.wss.address()) await once(this.wss, "listening");
    this.wss.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => {
        this.sockets.delete(socket);
        this.clientIds.delete(socket);
      });
      socket.on("message", (raw) => this.handle(socket, raw));
    });
    const address = this.wss.address() as AddressInfo;
    return `ws://127.0.0.1:${address.port}`;
  }

  send(socket: WebSocket, message: ProtocolMessageV2): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(V2_JSON_CODEC.encode(message));
  }

  progress(socket: WebSocket, call: ToolCallMessage, sequence: number, progress: number): void {
    this.send(socket, {
      protocol_version: PROTOCOL_V2,
      type: "tool.progress",
      message_id: `progress-${sequence}`,
      request_id: call.request_id,
      timestamp_ms: Date.now(),
      payload: {
        command_id: call.payload.command_id,
        run_id: call.payload.run_id,
        sequence,
        progress,
      },
    } satisfies ToolProgressMessage);
  }

  result(
    socket: WebSocket,
    call: ToolCallMessage,
    output: ProtocolMessageV2 extends never ? never : unknown,
    media?: MediaReference[],
  ): void {
    this.send(socket, {
      protocol_version: PROTOCOL_V2,
      type: "tool.result",
      message_id: `result-${call.message_id}`,
      request_id: call.request_id,
      timestamp_ms: Date.now(),
      payload: {
        command_id: call.payload.command_id,
        run_id: call.payload.run_id,
        status: "ok",
        output: output as never,
        ...(media === undefined ? {} : { media }),
      },
    } satisfies ToolResultMessage);
  }

  event(message: EventMessage): void {
    for (const socket of this.sockets) this.send(socket, message);
  }

  snapshot(message: StateSnapshotMessage): void {
    for (const socket of this.sockets) this.send(socket, message);
  }

  delta(message: StateDeltaMessage): void {
    for (const socket of this.sockets) this.send(socket, message);
  }

  closeConnections(code = 1012, reason = "test reconnect"): void {
    for (const socket of this.sockets) socket.close(code, reason);
  }

  clientIdForCall(call: ToolCallMessage): string | undefined {
    return this.callClientIds.get(call);
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }

  private handle(socket: WebSocket, raw: WebSocket.RawData): void {
    const message = V2_JSON_CODEC.decode(raw instanceof Buffer ? raw : Buffer.from(raw as never));
    if (message.type === "hello") {
      this.hellos.push(message);
      this.clientIds.set(socket, message.payload.client.id);
      this.send(socket, {
        protocol_version: PROTOCOL_V2,
        type: "hello_ack",
        message_id: `hello-ack-${this.hellos.length}`,
        timestamp_ms: Date.now(),
        payload: {
          server: { id: "fake-server", name: "Fake ClawSpine" },
          selected_protocol_version: PROTOCOL_V2,
          session_id: `session-${this.hellos.length}`,
          principal: {
            principal_id: this.principalForClient(message.payload.client.id),
            roles: ["trusted-agent"],
          },
          capabilities: [
            CAPABILITY_TOOL_CALLS,
            CAPABILITY_PROGRESS,
            CAPABILITY_CANCEL,
            CAPABILITY_HEARTBEAT,
            CAPABILITY_EVENTS,
            CAPABILITY_STATE_SNAPSHOT,
            CAPABILITY_STATE_DELTA,
            CAPABILITY_MEDIA_REFERENCE,
            CAPABILITY_MEDIA_FETCH,
          ].map((name) => ({ name })),
          heartbeat: {
            interval_ms: this.heartbeatIntervalMs,
            timeout_ms: this.heartbeatTimeoutMs,
          },
        },
      });
      return;
    }
    if (message.type === "heartbeat") {
      if (this.acknowledgeHeartbeats) {
        this.send(socket, {
          protocol_version: PROTOCOL_V2,
          type: "heartbeat_ack",
          message_id: `ack-${message.message_id}`,
          timestamp_ms: Date.now(),
          payload: message.payload,
        });
      }
      return;
    }
    if (message.type === "tool.call") {
      this.calls.push(message);
      const clientId = this.clientIds.get(socket);
      if (clientId !== undefined) this.callClientIds.set(message, clientId);
      if (this.onCall !== undefined) void this.onCall(message, socket, this);
      else this.result(socket, message, { tool: message.payload.tool_name, args: message.payload.arguments });
      return;
    }
    if (message.type === "tool.cancel") {
      this.cancels.push(message);
      return;
    }
    if (message.type === "media.fetch") {
      const data = this.media.get(message.payload.media_id) ?? new Uint8Array();
      this.send(socket, {
        protocol_version: PROTOCOL_V2,
        type: "media.chunk",
        message_id: `chunk-${message.message_id}`,
        request_id: message.request_id,
        timestamp_ms: Date.now(),
        payload: {
          media_id: message.payload.media_id,
          offset: message.payload.offset ?? 0,
          data_base64: Buffer.from(data).toString("base64"),
          eof: true,
          total_size_bytes: data.byteLength,
        },
      });
    }
  }
}

export class FakeSubscription implements AgentEventSubscription {
  readonly stats = {
    capacity: 32,
    size: 0,
    waitingConsumers: 0,
    enqueued: 0,
    delivered: 0,
    coalesced: 0,
    dropped: 0,
    criticalOverflows: 0,
  };
  readonly robotId: string;
  readonly pluginId: string;
  closed = false;

  constructor(robotId: string, pluginId: string) {
    this.robotId = robotId;
    this.pluginId = pluginId;
  }

  next(signal?: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      const abort = () => reject(signal?.reason ?? new Error("closed"));
      if (this.closed || signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  drain(): readonly never[] { return []; }
  close(): void { this.closed = true; }
}

export class FakeSupervisor {
  readonly opens: AgentOpenOptions[] = [];
  readonly active = new Map<string, ActiveAgentView>();
  readonly followups: Array<{ robotId: string; pluginId: string; input: AgentMessageInput }> = [];
  readonly steers: Array<{ robotId: string; pluginId: string; input: AgentMessageInput }> = [];
  readonly disposed: string[] = [];
  readonly subscriptions: FakeSubscription[] = [];
  readonly dispatches: Array<{
    robotId: string;
    pluginId: string;
    input: DispatchInvocation;
    options?: DispatchOptions;
  }> = [];
  dispatchHandler: ((
    robotId: string,
    pluginId: string,
    input: DispatchInvocation,
    options?: DispatchOptions,
  ) => Promise<any>) | undefined;

  async open(options: AgentOpenOptions): Promise<ActiveAgentView> {
    this.opens.push(options);
    const key = `${options.robotId}/${options.pluginId}`;
    let view = this.active.get(key);
    if (view === undefined) {
      view = {
        robotId: options.robotId,
        pluginId: options.pluginId,
        sessionId: stableAgentSessionId(options.robotId, options.pluginId),
        status: "idle",
      };
      this.active.set(key, view);
    }
    return view;
  }

  get(robotId: string, pluginId: string): ActiveAgentView | undefined {
    return this.active.get(`${robotId}/${pluginId}`);
  }

  list(): readonly ActiveAgentView[] { return [...this.active.values()]; }

  dispatch(robotId: string, pluginId: string, input: DispatchInvocation, options?: DispatchOptions) {
    this.dispatches.push({ robotId, pluginId, input, ...(options === undefined ? {} : { options }) });
    if (this.dispatchHandler === undefined) {
      return Promise.resolve({
        status: "succeeded",
        canonicalJson: { ok: true },
        commandId: input.commandId,
        runId: input.runId,
        robotId,
        toolName: input.toolName,
        mediaRefs: [],
        startedAtMs: Date.now(),
        completedAtMs: Date.now(),
        durationMs: 0,
        finalResources: [],
      });
    }
    return this.dispatchHandler(robotId, pluginId, input, options);
  }

  followup(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.followups.push({ robotId, pluginId, input });
  }

  steer(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.steers.push({ robotId, pluginId, input });
  }

  inject(): void {}
  whenIdle(): Promise<void> { return Promise.resolve(); }
  subscribe(robotId: string, pluginId: string): AgentEventSubscription {
    const subscription = new FakeSubscription(robotId, pluginId);
    this.subscriptions.push(subscription);
    return subscription;
  }
  async disposeAgent(robotId: string, pluginId: string): Promise<void> {
    this.active.delete(`${robotId}/${pluginId}`);
    this.disposed.push(`${robotId}/${pluginId}`);
  }
}

export class FakeToolRuntime {
  readonly definitions = new Map<string, ToolDefinition>();

  register(definition: ToolDefinition): () => void {
    if (this.definitions.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
    this.definitions.set(definition.name, definition);
    return () => {
      if (this.definitions.get(definition.name) === definition) this.definitions.delete(definition.name);
    };
  }

  definition(name: string): ToolDefinition {
    const definition = this.definitions.get(name);
    if (definition === undefined) throw new Error(`missing tool ${name}`);
    return definition;
  }
}

export class FakeAttachmentStore {
  readonly saved: SaveImageAttachment[] = [];
  readonly imageLimits = {
    maxImageBytes: 10_000_000,
    maxImagesPerMessage: 10,
    maxMessageImageBytes: 10_000_000,
    maxImagePixels: 10_000_000,
    mediaTypes: ["image/png", "image/jpeg", "image/webp", "image/gif"] as const,
  };

  validateImage(): Promise<void> { return Promise.resolve(); }

  saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    this.saved.push(input);
    return Promise.resolve({
      attachmentId: `attachment-${this.saved.length}` as ImageAttachmentRef["attachmentId"],
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...(input.name === undefined ? {} : { name: input.name }),
    });
  }

  readImage(): Promise<never> { return Promise.reject(new Error("not implemented")); }
}

export const DEFAULT_SPECS: Readonly<Record<string, DshAgentPluginSpec>> = Object.freeze({
  "hr-safeguard": {
    id: "hr-safeguard",
    preset: "safeguard",
    subscriptions: ["sensor.safety", "robot.*", "intent_event.*"],
    toolAllowlist: ["read_safety_sensors", "emergency_stop", "idle_robot"],
    requiredModalities: ["text"],
    interactionMode: "request-response",
    priorityTier: "safety",
    publishes: [],
    modelRole: "fast-safety",
    terminalResult: "safety-verdict",
  },
  "hr-navigation": {
    id: "hr-navigation",
    preset: "navigation",
    subscriptions: ["sensor.camera", "sensor.depth", "robot.pose", "navigation.progress", "navigation.requested"],
    toolAllowlist: ["read_camera", "read_depth", "read_pose", "walk", "turn", "idle_robot"],
    dispatchAllowlist: ["navigation_goal"],
    requiredModalities: ["text", "image"],
    interactionMode: "request-response",
    priorityTier: "high-reflex",
    publishes: [],
    modelRole: "vision",
    terminalResult: "navigation-complete",
  },
  "hr-maintenance": {
    id: "hr-maintenance",
    preset: "maintenance",
    subscriptions: ["robot.health", "maintenance.requested"],
    toolAllowlist: ["read_health_metrics", "run_diagnostics", "schedule_maintenance", "idle_robot"],
    requiredModalities: ["text"],
    interactionMode: "request-response",
    priorityTier: "low-reflex",
    publishes: [],
    modelRole: "maintenance",
    terminalResult: "hr-result",
  },
  "mission-agent": {
    id: "mission-agent",
    preset: "mission",
    subscriptions: ["mission.requested", "mission.updated"],
    toolAllowlist: [
      "read_mission_state",
      "update_mission_state",
      "invoke_hr_safeguard",
      "invoke_hr_navigation",
      "invoke_hr_maintenance",
      "invoke_vision_observer",
    ],
    requiredModalities: ["text"],
    interactionMode: "request-response",
    priorityTier: "mission",
    publishes: [],
    modelRole: "reasoning",
    terminalResult: "mission-commit",
  },
  "vision-observer": {
    id: "vision-observer",
    preset: "vision",
    subscriptions: ["sensor.camera"],
    toolAllowlist: ["read_camera", "read_depth", "read_pose"],
    requiredModalities: ["text", "image"],
    interactionMode: "request-response",
    priorityTier: "high-reflex",
    publishes: [],
    modelRole: "vision",
    terminalResult: "vision-observation",
  },
});

export interface AdapterHarness {
  readonly ctx: Context;
  readonly fiber: Awaited<ReturnType<Context["plugin"]>>;
  readonly adapter: ClawSpineDshAdapter;
  readonly supervisor: FakeSupervisor;
  readonly tools: FakeToolRuntime;
  readonly attachments: FakeAttachmentStore;
  readonly missionStore?: MissionDomainStore;
  dispose(): Promise<void>;
}

export async function createHarness(
  config: Config,
  specs: Readonly<Record<string, DshAgentPluginSpec>> = DEFAULT_SPECS,
  options: { readonly missionStore?: MissionDomainStore | null } = {},
): Promise<AdapterHarness> {
  const ctx = new Context();
  const supervisor = new FakeSupervisor();
  const tools = new FakeToolRuntime();
  const attachments = new FakeAttachmentStore();
  const missionStore = options.missionStore === null
    ? undefined
    : options.missionStore ?? new InMemoryMissionDomainStore();
  const dshRuntime = {
    registerTool: (
      definition: ToolDefinition,
      _descriptor: unknown,
    ) => tools.register(definition),
    supervisor,
    agentPlugins: {
      get: (id: string) => specs[id],
      require: (id: string) => {
        const spec = specs[id];
        if (spec === undefined) throw new Error(`unknown plugin ${id}`);
        return spec;
      },
    },
  };
  const disposers = [
    ctx.provide("clawspineDsh", dshRuntime as never),
    ctx.provide("tools", tools as never),
    ctx.provide("attachments", attachments as never),
  ];
  if (missionStore !== undefined) {
    disposers.push(ctx.provide("clawspineMissionStore", missionStore));
  }
  const fiber = ctx.plugin(ClawSpineDshAdapter, config);
  try {
    await fiber;
  } catch (error) {
    await fiber.dispose();
    for (const dispose of disposers.reverse()) await dispose();
    throw error;
  }
  const adapter = ctx.get("clawspineRuntime") as ClawSpineDshAdapter;
  return {
    ctx,
    fiber,
    adapter,
    supervisor,
    tools,
    attachments,
    ...(missionStore === undefined ? {} : { missionStore }),
    async dispose() {
      await fiber.dispose();
      for (const dispose of disposers.reverse()) await dispose();
    },
  };
}

export function toolExecution(sessionId: string, signal = new AbortController().signal): ToolRunContext {
  return {
    callId: `call-${Math.random()}`,
    rootCallId: `root-${Math.random()}`,
    name: "test",
    arguments: {},
    token: Symbol("tool") as ToolRunContext["token"],
    signal,
    agent: { id: sessionId } as ToolRunContext["agent"],
    deferContext() {},
    concludeTurn() {},
  } as unknown as ToolRunContext;
}

export async function eventually(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition did not become true");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export function eventMessage(
  eventId: string,
  name: string,
  data: JsonObject,
  severity: EventMessage["payload"]["severity"] = "info",
  runId = `run-${eventId}`,
): EventMessage {
  return {
    protocol_version: PROTOCOL_V2,
    type: "event",
    message_id: `message-${eventId}`,
    timestamp_ms: Date.now(),
    payload: {
      event_id: eventId,
      run_id: runId,
      source: { kind: "robot", id: "robot-1" },
      timestamp_ms: Date.now(),
      severity,
      name,
      data,
    },
  };
}
