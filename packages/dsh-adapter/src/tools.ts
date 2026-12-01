import { createHash } from "node:crypto";
import type {
  AttachmentStore,
  ContentBlock,
  Context,
  ImageAttachmentRef,
  ImageMediaType,
  ToolDefinition,
  ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import type {
  JsonObject,
  JsonValue,
  MediaReference,
  ToolProgressMessage,
  ToolResultPayload,
} from "@clawspine/adapter-protocol";
import type {
  default as ClawSpineDshRuntime,
  DshToolCapabilityDescriptor,
} from "@clawspine/dsh-runtime";
import type { Principal as CorePrincipal } from "@clawspine/core";
import { Service } from "@clawspine/dsh-runtime/compat";
import type { ClawSpineAgentsService } from "./agents.js";
import type { ResolvedConfig } from "./config.js";
import type { ClawSpineEventsService } from "./events.js";
import { MissionStoreFacade, missionRecordJson } from "./mission-store.js";
import type { RuntimeConnection, ClawSpineRuntimeService } from "./runtime.js";
import type { ClawSpineSafetyService } from "./safety.js";

interface BridgeMediaValue {
  readonly reference: MediaReference;
  readonly attachment?: ImageAttachmentRef;
}

interface BridgeToolValue {
  readonly canonical: JsonValue;
  readonly media: readonly BridgeMediaValue[];
}

interface SemanticRoute {
  readonly remote: readonly string[];
  readonly passArguments: boolean;
}

const LEGACY_ROUTES: Readonly<Record<string, SemanticRoute>> = Object.freeze({
  read_safety_sensors: { remote: ["get_imu", "get_joint_states", "get_pose"], passArguments: false },
  emergency_stop: { remote: ["zero_and_stand"], passArguments: true },
  idle_robot: { remote: ["zero_and_stand"], passArguments: true },
  read_health_metrics: { remote: ["get_battery", "get_imu", "get_joint_states"], passArguments: false },
  read_camera: { remote: ["get_camera_rgb"], passArguments: true },
  read_depth: { remote: ["get_camera_depth"], passArguments: true },
  read_pose: { remote: ["get_pose"], passArguments: false },
  walk: { remote: ["walk_to"], passArguments: true },
  turn: { remote: ["turn_to"], passArguments: true },
});

const OPTIONAL_REMOTE_TOOLS = new Set(["run_diagnostics", "schedule_maintenance"]);

const HR_PROXY_ROUTES = Object.freeze({
  invoke_hr_safeguard: { pluginId: "hr-safeguard", entryTool: "read_safety_sensors" },
  invoke_hr_maintenance: { pluginId: "hr-maintenance", entryTool: "read_health_metrics" },
  invoke_hr_navigation: { pluginId: "hr-navigation", entryTool: "navigation_goal" },
  invoke_vision_observer: { pluginId: "vision-observer", entryTool: "read_camera" },
} as const);

const MISSION_DOMAIN_TOOLS = new Set(["read_mission_state", "update_mission_state"]);
const ACTUATION_SEMANTICS = new Set(["walk", "turn", "schedule_maintenance"]);
const CONCURRENCY_SAFE_READS = new Set([
  "read_safety_sensors",
  "read_health_metrics",
  "read_camera",
  "read_depth",
  "read_pose",
  "read_mission_state",
]);

const BUILTIN_TOOL_NAMES = Object.freeze([
  ...Object.keys(LEGACY_ROUTES),
  ...OPTIONAL_REMOTE_TOOLS,
  ...Object.keys(HR_PROXY_ROUTES),
  ...MISSION_DOMAIN_TOOLS,
]);

const INPUT_SCHEMA = Object.freeze({
  type: "object",
  additionalProperties: true,
});

const OUTPUT_SCHEMA: ToolDefinition["output"]["schema"] = {
  type: "object",
  properties: {
    canonical: {},
    media: {
      type: "array",
      items: {
        type: "object",
        properties: {
          reference: { type: "object", additionalProperties: true },
          attachment: { type: "object", additionalProperties: true },
        },
        required: ["reference"],
        additionalProperties: false,
      },
    },
  },
  required: ["canonical", "media"],
  additionalProperties: false,
};

const TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  read_safety_sensors: "Read and aggregate current IMU, joint, and pose safety evidence.",
  emergency_stop: "Request the deterministic remote zero-and-stand safety path.",
  idle_robot: "Request the deterministic remote zero-and-stand idle posture.",
  read_health_metrics: "Read and aggregate battery, IMU, and joint health metrics.",
  run_diagnostics: "Run an optional deployment-provided robot diagnostic.",
  schedule_maintenance: "Schedule maintenance through an optional deployment domain tool.",
  read_camera: "Read the current RGB camera frame.",
  read_depth: "Read the current depth camera frame.",
  read_pose: "Read the current robot pose.",
  walk: "Walk through the remote robot execution boundary.",
  turn: "Turn through the remote robot execution boundary.",
  invoke_hr_safeguard: "Dispatch a structured request to the DSH Safeguard Agent.",
  invoke_hr_maintenance: "Dispatch a structured request to the DSH Maintenance Agent.",
  invoke_hr_navigation: "Dispatch a structured request to the DSH Navigation Agent.",
  invoke_vision_observer: "Dispatch a structured request to the DSH Vision Observer Agent.",
  read_mission_state: "Read deployment mission state when a domain provider is installed.",
  update_mission_state: "Update deployment mission state when a domain provider is installed.",
});

/** Agent-identity-routed DSH tools; all robot execution crosses Protocol v2. */
export class ClawSpineToolsService extends Service {
  readonly _attachments: AttachmentStore;
  readonly _runtime: ClawSpineRuntimeService;
  readonly _agents: ClawSpineAgentsService;
  readonly _safety: ClawSpineSafetyService;
  readonly _events: ClawSpineEventsService;
  readonly _missions: MissionStoreFacade | undefined;
  readonly _config: ResolvedConfig;
  readonly _disposers: Array<() => void> = [];
  _disposed = false;

  constructor(
    ctx: Context,
    dshRuntime: Pick<ClawSpineDshRuntime, "registerTool">,
    runtime: ClawSpineRuntimeService,
    agents: ClawSpineAgentsService,
    safety: ClawSpineSafetyService,
    events: ClawSpineEventsService,
    config: ResolvedConfig,
    missions?: MissionStoreFacade,
  ) {
    super(ctx, "clawspineTools");
    this._attachments = ctx.attachments;
    this._runtime = runtime;
    this._agents = agents;
    this._safety = safety;
    this._events = events;
    this._missions = missions;
    this._config = config;
    const configuredNames = runtime.list().flatMap((connection) => Object.keys(connection.toolAliases));
    for (const name of new Set([...BUILTIN_TOOL_NAMES, ...configuredNames])) {
      const definition = this.definition(name);
      this._disposers.push(dshRuntime.registerTool(definition, this.capability(name)));
    }
  }

  listRegisteredNames(): readonly string[] {
    return Object.freeze([...new Set([...BUILTIN_TOOL_NAMES, ...this._runtime.list()
      .flatMap((connection) => Object.keys(connection.toolAliases))])].sort());
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    while (this._disposers.length > 0) this._disposers.pop()?.();
  }

  private definition(name: string): ToolDefinition {
    return {
      name,
      description: TOOL_DESCRIPTIONS[name] ?? `Call the configured remote ClawSpine tool ${name}.`,
      parameters: INPUT_SCHEMA,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderBridgeValue(value),
      },
      timeoutMs: this._config.toolTimeoutMs,
      // The Harness contract is opt-in. Unknown aliases, domain mutations,
      // Agent proxies, diagnostics, idle, emergency and actuation stay
      // exclusive even if an upstream default changes.
      isConcurrencySafe: () => this.isConcurrencySafeRead(name),
      execute: async (args, exec) => this.execute(name, requireJsonObject(args), exec),
    };
  }

  private isConcurrencySafeRead(name: string): boolean {
    if (!CONCURRENCY_SAFE_READS.has(name)) return false;
    if (name === "read_mission_state") return true;
    for (const connection of this._runtime.list()) {
      const override = connection.toolAliases[name];
      if (override === undefined) continue;
      const remote = typeof override === "string" ? [override] : override;
      if (!remote.every(isReadOnlyRemoteTool)) return false;
    }
    return true;
  }

  private capability(name: string): DshToolCapabilityDescriptor {
    if (this.isConcurrencySafeRead(name)) {
      return Object.freeze({ name, classification: "read", exclusiveResources: Object.freeze([]) });
    }
    if (name === "emergency_stop") {
      return Object.freeze({
        name,
        classification: "emergency",
        exclusiveResources: Object.freeze(["robot-actuators"]),
      });
    }
    if (name === "idle_robot") {
      return Object.freeze({
        name,
        classification: "idle",
        exclusiveResources: Object.freeze(["robot-actuators"]),
      });
    }
    // Unknown aliases, diagnostics, updates, HR proxies and physical motion
    // are deliberately non-read until their provider can prove otherwise.
    return Object.freeze({
      name,
      classification: "actuate",
      exclusiveResources: Object.freeze(["remote-state"]),
    });
  }

  private async execute(name: string, args: JsonObject, exec: ToolRunContext): Promise<BridgeToolValue> {
    if (this._disposed) throw new Error("ClawSpine tool service is disposed");
    const connection = this.connectionForExecution(exec);
    const spec = this._agents.pluginSpec(connection.pluginId);
    if (!spec.toolAllowlist.includes(name)) {
      throw new Error(`tool ${name} is outside trusted Agent ${connection.pluginId}'s allowlist`);
    }

    const proxy = HR_PROXY_ROUTES[name as keyof typeof HR_PROXY_ROUTES];
    if (proxy !== undefined) return this.executeHrProxy(connection, proxy, args, exec);
    if (MISSION_DOMAIN_TOOLS.has(name)) return this.executeMissionDomain(connection, name, args);
    const route = routeFor(connection, name);
    if (route === undefined) {
      const prefix = OPTIONAL_REMOTE_TOOLS.has(name)
        ? "REMOTE_TOOL_UNAVAILABLE"
        : "REMOTE_ALIAS_UNAVAILABLE";
      throw new Error(`${prefix}: no remote mapping for ${name}`);
    }
    if (!this._safety.isActuationAllowed(connection.robotId)
      && (ACTUATION_SEMANTICS.has(name) || !route.remote.every(isFailStopSafeRemoteTool))) {
      throw new Error(`SAFETY_STATE_BLOCKED: ${name} is unavailable until robot safety is ACTIVE`);
    }
    return this.executeRemote(connection, route, args, exec);
  }

  private async executeMissionDomain(
    connection: RuntimeConnection,
    name: string,
    args: JsonObject,
  ): Promise<BridgeToolValue> {
    if (this._missions === undefined) {
      throw new Error(`MISSION_STORE_UNAVAILABLE: ${name} requires a host-owned durable MissionDomainStore`);
    }
    if (name === "read_mission_state") {
      const missionRunId = args.missionRunId;
      if (missionRunId !== undefined) {
        if (typeof missionRunId !== "string" || missionRunId.trim() === "") {
          throw new TypeError("missionRunId must be a non-empty string");
        }
        const record = this._missions.read(connection.robotId, missionRunId);
        return Object.freeze({
          canonical: { mission: record === undefined ? null : missionRecordJson(record) },
          media: Object.freeze([]),
        });
      }
      const rawStates = args.states;
      let states: Array<"pending" | "running" | "completed" | "blocked" | "failed"> | undefined;
      if (rawStates !== undefined) {
        if (!Array.isArray(rawStates) || rawStates.length === 0
          || rawStates.some((state) => state !== "pending" && state !== "running"
            && state !== "completed" && state !== "blocked" && state !== "failed")) {
          throw new TypeError("states must be a non-empty array of mission states");
        }
        states = [...rawStates] as typeof states;
      }
      const records = this._missions.list(connection.robotId, states).map(missionRecordJson);
      return Object.freeze({ canonical: { missions: records }, media: Object.freeze([]) });
    }
    const record = this._missions.update(connection.robotId, args);
    return Object.freeze({
      canonical: { mission: missionRecordJson(record) },
      media: Object.freeze([]),
    });
  }

  private connectionForExecution(exec: ToolRunContext): RuntimeConnection {
    const sessionId = exec.agent?.id;
    if (sessionId === undefined) {
      throw new Error("ClawSpine remote tools require an agent-scoped DSH execution");
    }
    const connection = this._runtime.forAgentSession(String(sessionId));
    if (connection === undefined) {
      throw new Error("DSH Agent is not bound to a trusted ClawSpine principal/robot connection");
    }
    if (!connection.client.isReady || connection.session === null) {
      throw new Error(`Protocol v2 session for ${connection.pluginId}/${connection.robotId} is unavailable`);
    }
    return connection;
  }

  private async executeRemote(
    connection: RuntimeConnection,
    route: SemanticRoute,
    args: JsonObject,
    exec: ToolRunContext,
  ): Promise<BridgeToolValue> {
    const outputs: Array<{ name: string; payload: ToolResultPayload }> = [];
    const media: MediaReference[] = [];
    for (const [index, remoteName] of route.remote.entries()) {
      if (exec.signal.aborted) throw abortReason(exec.signal);
      const commandId = route.remote.length === 1
        ? String(exec.callId)
        : `${String(exec.callId)}:${index + 1}`;
      const handle = connection.client.startCall(
        remoteName,
        route.passArguments ? args : {},
        {
          commandId,
          runId: String(exec.rootCallId),
          robotId: connection.robotId,
          timeoutMs: this._config.toolTimeoutMs,
          onProgress: (message) => this.onProgress(connection, message),
        },
      );
      let cancellationSent = false;
      const cancel = (reason?: string): boolean => {
        if (cancellationSent) return false;
        cancellationSent = true;
        try { return handle.cancel(reason); } catch { return false; }
      };
      const untrack = this._safety.trackRemoteCall(connection.robotId, { cancel });
      const abort = (): void => {
        cancel("DSH tool execution aborted");
      };
      if (exec.signal.aborted) abort();
      else exec.signal.addEventListener("abort", abort, { once: true });
      try {
        // Manual cancellation deliberately keeps the client call pending until
        // the remote terminal result (or its absolute timeout) is observed.
        const payload = await handle.result;
        outputs.push({ name: remoteName, payload });
        media.push(...(payload.media ?? []));
      } finally {
        exec.signal.removeEventListener("abort", abort);
        untrack();
      }
    }

    const imageReferences = media.filter((reference) => reference.kind === "image");
    const spec = this._agents.pluginSpec(connection.pluginId);
    if (imageReferences.length > 0 && !spec.requiredModalities.includes("image")) {
      throw new Error(`MODEL_MODALITY_UNAVAILABLE: ${connection.pluginId} is text-only; image content was not submitted`);
    }
    const bridgeMedia = await Promise.all(media.map((reference) => this.fetchMedia(connection, reference, exec.signal)));
    const canonical: JsonValue = outputs.length === 1
      ? structuredClone(outputs[0]!.payload.output ?? null)
      : Object.fromEntries(outputs.map(({ name, payload }) => [name, structuredClone(payload.output ?? null)]));
    return Object.freeze({ canonical, media: Object.freeze(bridgeMedia) });
  }

  private async executeHrProxy(
    connection: RuntimeConnection,
    route: (typeof HR_PROXY_ROUTES)[keyof typeof HR_PROXY_ROUTES],
    args: JsonObject,
    exec: ToolRunContext,
  ): Promise<BridgeToolValue> {
    const active = this._agents.get(connection.robotId, route.pluginId);
    if (active === undefined) throw new Error(`HR_AGENT_UNAVAILABLE: ${route.pluginId} is not active`);
    const targetSpec = this._agents.pluginSpec(route.pluginId);
    const deadlineMs = Date.now() + this._config.toolTimeoutMs;
    const result = await this._agents.dispatch(
      connection.robotId,
      route.pluginId,
      {
        commandId: String(exec.callId),
        runId: `${String(exec.callId)}:${route.pluginId}`,
        robotId: connection.robotId,
        principal: protocolPrincipal(connection),
        toolName: route.entryTool,
        args,
        deadlineMs,
        sourceAgentId: connection.pluginId,
        sourceSessionId: String(exec.agent!.id),
        priorityTier: targetSpec.priorityTier,
      },
      { signal: exec.signal },
    );
    if (result.status !== "succeeded") {
      throw new Error(`HR_AGENT_FAILED: ${route.pluginId} returned ${result.status}: ${result.reason}`);
    }
    return Object.freeze({ canonical: structuredClone(result.canonicalJson), media: Object.freeze([]) });
  }

  private async fetchMedia(
    connection: RuntimeConnection,
    reference: MediaReference,
    signal: AbortSignal,
  ): Promise<BridgeMediaValue> {
    if (reference.kind !== "image") return Object.freeze({ reference: structuredClone(reference) });
    if (!isImageMediaType(reference.mime_type)) {
      throw new Error(`UNSUPPORTED_IMAGE_MEDIA_TYPE: ${reference.mime_type}`);
    }
    const fetched = await connection.client.fetchMedia(reference.media_id, { signal });
    if (reference.size_bytes !== undefined && fetched.data.byteLength !== reference.size_bytes) {
      throw new Error(`MEDIA_SIZE_MISMATCH: ${reference.media_id}`);
    }
    const expectedHash = reference.sha256 ?? fetched.sha256;
    if (expectedHash !== undefined) {
      const actualHash = createHash("sha256").update(fetched.data).digest("hex");
      if (actualHash.toLowerCase() !== expectedHash.toLowerCase()) {
        throw new Error(`MEDIA_DIGEST_MISMATCH: ${reference.media_id}`);
      }
    }
    const attachment = await this._attachments.saveImage({
      data: fetched.data,
      mediaType: reference.mime_type,
      ...(reference.name === undefined ? {} : { name: reference.name }),
    });
    return Object.freeze({ reference: structuredClone(reference), attachment });
  }

  private onProgress(connection: RuntimeConnection, message: ToolProgressMessage): void {
    this._events.acceptProgress(connection, message);
  }
}

function routeFor(connection: RuntimeConnection, semanticName: string): SemanticRoute | undefined {
  const override = connection.toolAliases[semanticName];
  if (override !== undefined) {
    const remote = typeof override === "string" ? [override] : [...override];
    if (remote.length === 0 || remote.some((name) => name.trim() === "")) {
      throw new TypeError(`tool alias ${semanticName} must contain remote names`);
    }
    return { remote, passArguments: !remote.every((name) => name.startsWith("get_")) };
  }
  return LEGACY_ROUTES[semanticName];
}

function isFailStopSafeRemoteTool(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === "zero_and_stand"
    || normalized === "emergency_stop"
    || normalized === "run_diagnostics"
    || normalized.startsWith("get_")
    || normalized.startsWith("read_")
    || normalized.startsWith("diagnos");
}

function isReadOnlyRemoteTool(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized.startsWith("get_") || normalized.startsWith("read_");
}

function requireJsonObject(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("ClawSpine tool arguments must be a JSON object");
  }
  return structuredClone(value) as JsonObject;
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(signal.reason === undefined ? "DSH tool execution aborted" : String(signal.reason));
}

function protocolPrincipal(connection: RuntimeConnection): CorePrincipal {
  const principal = connection.session?.principal;
  if (principal === undefined) throw new Error("Protocol v2 session principal is unavailable");
  return {
    id: principal.principal_id,
    kind: "agent",
    roles: [...principal.roles],
    ...(principal.attributes === undefined ? {} : { attributes: structuredClone(principal.attributes) }),
  };
}

function isImageMediaType(value: string): value is ImageMediaType {
  return value === "image/png" || value === "image/jpeg" || value === "image/webp" || value === "image/gif";
}

function renderBridgeValue(value: JsonValue): ContentBlock[] {
  const bridge = value as unknown as BridgeToolValue;
  const blocks: ContentBlock[] = [{ type: "text", text: JSON.stringify(bridge.canonical) }];
  for (const item of bridge.media ?? []) {
    if (item.attachment !== undefined) blocks.push({ type: "image", attachment: item.attachment });
  }
  return blocks;
}
