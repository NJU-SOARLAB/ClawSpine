import type {
  AgentPluginSpec,
  ExecutionResult,
  JsonObject,
  JsonValue,
  MissionDomainStore,
  MissionState,
  Principal,
} from "@clawspine/core";
import type {
  ActiveAgentView,
  DispatchInvocation,
  DispatchOptions,
  DshAgentPluginSpec,
  DshToolCapabilityDescriptor,
} from "@clawspine/dsh-runtime";
import type {
  ContentBlock,
  Context,
  ToolDefinition,
  ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import { MissionStoreFacade, missionRecordJson } from "./mission-store.js";
import { boundedJsonObservation, observationPagingProperties } from "@clawspine/dsh-runtime";

export const DOMAIN_TOOL_NAMES = Object.freeze([
  "read_mission_state",
  "update_mission_state",
  "invoke_hr_safeguard",
  "invoke_hr_maintenance",
  "invoke_hr_navigation",
  "invoke_vision_observer",
  "run_diagnostics",
  "schedule_maintenance",
] as const);

export const MANIPULATION_PROXY_TOOL = "invoke_hr_manipulation" as const;
export const WHOLE_BODY_PROXY_TOOL = "invoke_hr_whole_body" as const;
export type DomainToolName = (typeof DOMAIN_TOOL_NAMES)[number] | typeof MANIPULATION_PROXY_TOOL | typeof WHOLE_BODY_PROXY_TOOL;

const HR_PROXY_ROUTES = Object.freeze({
  invoke_hr_safeguard: { pluginId: "hr-safeguard", entryTool: "safety_review" },
  invoke_hr_maintenance: { pluginId: "hr-maintenance", entryTool: "read_health_metrics" },
  invoke_hr_navigation: { pluginId: "hr-navigation", entryTool: "navigation_goal" },
  invoke_hr_manipulation: { pluginId: "hr-manipulation", entryTool: "manipulation_goal" },
  invoke_hr_whole_body: { pluginId: "hr-whole-body", entryTool: "whole_body_goal" },
  invoke_vision_observer: { pluginId: "vision-observer", entryTool: "read_camera" },
} as const);

type ProxyToolName = keyof typeof HR_PROXY_ROUTES;

export interface DomainDshRuntimePort {
  readonly agentPlugins: {
    require(pluginId: string): Readonly<DshAgentPluginSpec>;
  };
  readonly supervisor: {
    list(): readonly ActiveAgentView[];
    get(robotId: string, pluginId: string): ActiveAgentView | undefined;
    dispatch(
      robotId: string,
      pluginId: string,
      input: DispatchInvocation,
      options?: DispatchOptions,
    ): Promise<ExecutionResult>;
  };
}

/** Runtime registration surface used only by the domain-tools Cordis host. */
export interface DomainDshToolRegistrationPort extends DomainDshRuntimePort {
  registerTool(
    definition: ToolDefinition,
    descriptor: DshToolCapabilityDescriptor,
  ): () => void;
}

/** Provider-owned security facts paired atomically with each DSH definition. */
export function domainToolCapability(name: DomainToolName): DshToolCapabilityDescriptor {
  if (name === "read_mission_state" || name === "run_diagnostics") {
    return Object.freeze({ name, classification: "read", exclusiveResources: Object.freeze([]) });
  }
  if (name === "update_mission_state" || name === "schedule_maintenance") {
    return Object.freeze({
      name,
      classification: "actuate",
      exclusiveResources: Object.freeze(["domain-store"]),
    });
  }
  return Object.freeze({
    name,
    classification: "actuate",
    exclusiveResources: Object.freeze(["agent-dispatch"]),
  });
}

export interface TelemetrySnapshotPort {
  readonly robotId: string;
  readonly state: JsonObject;
  readonly capturedAtMs: number;
  readonly observedAtMs: number;
  readonly synchronized: boolean;
}

export interface TelemetryPort {
  getSnapshot(robotId: string): TelemetrySnapshotPort | undefined;
}

export interface DomainToolValue {
  readonly canonical: JsonValue;
}

export interface DomainToolHost {
  get(name: DomainToolName): ToolDefinition;
  dispose(): void;
}

export interface DomainToolRegistryOptions {
  readonly proxyTimeoutMs: number;
  readonly enableManipulation?: boolean;
  readonly enableWholeBody?: boolean;
  readonly unifiedSkills?: boolean;
  readonly now?: () => number;
}

interface Caller {
  readonly view: ActiveAgentView;
  readonly spec: Readonly<AgentPluginSpec>;
}

const OUTPUT_SCHEMA: ToolDefinition["output"]["schema"] = {
  type: "object",
  properties: { canonical: {} },
  required: ["canonical"],
  additionalProperties: false,
};

/** Typed delegation identity is data, never an instruction buried in prose. */
export const manipulationProxyParameters: ToolDefinition["parameters"] = {
  type: "object",
  properties: {
    goal: {
      type: "object",
      description: "Mandatory exact current scene goal copied unchanged from read_manipulation_state.description.goals.",
      properties: Object.fromEntries(["taskId", "objectId", "sourceId", "destinationId"].map((field) => [field, {
        type: "string", minLength: 1, maxLength: 256, pattern: "^[^\\u0000-\\u001f\\u007f]+$",
      }])),
      required: ["taskId", "objectId", "sourceId", "destinationId"], additionalProperties: false,
    },
    request: { type: "string", minLength: 1, maxLength: 8192,
      description: "Optional narrative objective/failure policy. It cannot replace the mandatory top-level goal object." },
    context: { type: "string", minLength: 1, maxLength: 8192,
      description: "Optional narrative observations; no host authority, identity, policy override or actuator commands." },
  },
  required: ["goal"], additionalProperties: false,
};

/** Defense in depth for non-native callers too; never parse or repair free text. */
export function assertManipulationProxyArguments(args: JsonObject): void {
  const goal = jsonRecord(args.goal);
  const fields = ["taskId", "objectId", "sourceId", "destinationId"];
  if (Object.keys(args).some((key) => !["goal", "request", "context"].includes(key))
    || goal === undefined || Object.keys(goal).length !== fields.length
    || fields.some((key) => typeof goal[key] !== "string" || !(goal[key] as string).trim()
      || (goal[key] as string).length > 256 || /[\u0000-\u001f\u007f]/u.test(goal[key] as string))) {
    throw new Error("MANIPULATION_STRUCTURED_GOAL_REQUIRED: pass exact top-level goal {taskId,objectId,sourceId,destinationId}; text is not a typed goal and host authority fields are forbidden");
  }
  for (const key of ["request", "context"]) {
    const value = args[key];
    if (value !== undefined && (typeof value !== "string" || !value.trim() || value.length > 8192
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))) {
      throw new Error("MANIPULATION_NARRATIVE_INVALID: request/context are optional bounded narrative strings");
    }
  }
}

export const unifiedManipulationProxyParameters: ToolDefinition["parameters"] = {
  type: "object", properties: {
    intent: { type: "string", minLength: 1, maxLength: 4000,
      description: "Bounded manipulation purpose in ordinary language; the HR observes and chooses its own action sequence." },
    objectId: { type: "string", minLength: 1, maxLength: 256 },
    destinationId: { type: "string", minLength: 1, maxLength: 256 },
    context: { type: "string", minLength: 1, maxLength: 8192 },
  }, required: ["intent"], additionalProperties: false,
};
export function assertUnifiedManipulationProxyArguments(args: JsonObject): void {
  if (Object.keys(args).some(key => !["intent", "objectId", "destinationId", "context"].includes(key))
    || typeof args.intent !== "string" || !args.intent.trim() || args.intent.length > 4000
    || Object.entries(args).some(([key, value]) => typeof value !== "string" || !value.trim()
      || value.length > (key === "context" ? 8192 : key === "intent" ? 4000 : 256)
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))) {
    throw new Error("UNIFIED_MANIPULATION_INTENT_INVALID: bounded intent and optional observed references only; no authority, task predicates or actuator data");
  }
}

export const wholeBodyProxyParameters: ToolDefinition["parameters"] = {
  type: "object", properties: {
    intent: { type: "string", minLength: 1, maxLength: 4000,
      description: "Ordinary-language bounded whole-body goal. The HR reads the robot and chooses joint targets and base velocity itself." },
    context: { type: "string", minLength: 1, maxLength: 8192 },
  }, required: ["intent"], additionalProperties: false,
};
export function assertWholeBodyProxyArguments(args: JsonObject): void {
  if (Object.keys(args).some(key => !["intent", "context"].includes(key))
    || typeof args.intent !== "string" || !args.intent.trim() || args.intent.length > 4000
    || Object.entries(args).some(([key, value]) => typeof value !== "string" || !value.trim()
      || value.length > (key === "context" ? 8192 : 4000)
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value))) {
    throw new Error("WHOLE_BODY_INTENT_INVALID: bounded intent/context only; no host authority or joint commands in the proxy");
  }
}

const TOOL_PARAMETERS: Readonly<Record<DomainToolName, ToolDefinition["parameters"]>> = Object.freeze({
  read_mission_state: {
    type: "object",
    properties: {
      missionRunId: { type: "string" },
      states: {
        type: "array",
        minItems: 1,
        items: { type: "string", enum: ["pending", "running", "completed", "blocked", "failed"] },
      },
    },
    additionalProperties: false,
  },
  update_mission_state: {
    type: "object",
    properties: {
      missionRunId: { type: "string" },
      expectedRevision: { type: "integer", minimum: 1 },
      state: { type: "string", enum: ["pending", "running", "completed", "blocked", "failed"] },
      summary: { type: "string" },
      payload: { type: "object", additionalProperties: true },
    },
    required: ["missionRunId", "expectedRevision"],
    additionalProperties: false,
  },
  invoke_hr_safeguard: openObjectSchema(),
  invoke_hr_maintenance: openObjectSchema(),
  invoke_hr_navigation: openObjectSchema(),
  invoke_hr_manipulation: manipulationProxyParameters,
  invoke_hr_whole_body: wholeBodyProxyParameters,
  invoke_vision_observer: openObjectSchema(),
  run_diagnostics: {
    type: "object",
    properties: {
      checks: { type: "array", items: { type: "string" } },
      ...observationPagingProperties,
    },
    additionalProperties: false,
  },
  schedule_maintenance: {
    type: "object",
    properties: {
      scheduleId: { type: "string" },
      expectedRevision: { type: "integer", minimum: 0 },
      state: { type: "string", enum: ["pending", "running", "completed", "blocked", "failed"] },
      summary: { type: "string" },
      scheduledForMs: { type: "integer", minimum: 0 },
      details: { type: "object", additionalProperties: true },
    },
    required: ["scheduleId", "expectedRevision"],
    additionalProperties: false,
  },
});

const TOOL_DESCRIPTIONS: Readonly<Record<DomainToolName, string>> = Object.freeze({
  read_mission_state: "Read durable mission state for this robot.",
  update_mission_state: "CAS-update durable mission state for this robot.",
  invoke_hr_safeguard: "Dispatch a terminal request to the active Safeguard Agent.",
  invoke_hr_maintenance: "Dispatch a terminal request to the active Maintenance Agent.",
  invoke_hr_whole_body: "Delegate a Safeguard-reviewed whole-body intention to Whole Body HR. It observes actual joint positions, limits and cameras and chooses bounded upper-body joint-position/lower-body velocity segments. No VLA fallback. Supply intent/context only; execution receipts are not task-success judgments.",
  invoke_hr_navigation: "Delegate the complete Safeguard-approved bounded navigation objective, motion sequence, limits, and failure policy to Navigation HR. It collects its own baseline pose and fresh camera/depth/pose before each motion and returns navigation_complete. This is not a pose getter or read-only preflight query.",
  invoke_hr_manipulation: "Delegate one complete Safeguard-approved bounded mobile-manipulation objective (approach, pick, carry, place) to Manipulation HR. REQUIRED top-level goal:{taskId,objectId,sourceId,destinationId} must be copied from the current scene catalog; a goal written inside request/context text is not accepted. Optional request/context are narrative strings only. The backend owns one VLA episode with chassis, arms, and hands reserved together. Returns receipt-verified manipulation_complete; never pass host authority fields, actuator chunks or assume success from prose.",
  invoke_vision_observer: "Dispatch a terminal request to the active Vision Observer Agent.",
  run_diagnostics: "Read current synchronized telemetry. Large results return complete JSON pages: follow pagination.nextOffset or observationReference.path with this tool. checks labels the request; it does not fabricate a diagnostic test result. No host-file access.",
  schedule_maintenance: "Create or CAS-update a durable maintenance work record.",
});

export class DomainToolRegistry implements DomainToolHost {
  readonly #definitions = new Map<DomainToolName, ToolDefinition>();
  readonly #controller = new AbortController();
  readonly #now: () => number;
  #disposed = false;

  constructor(
    readonly ctx: Context,
    readonly runtime: DomainDshRuntimePort,
    readonly options: DomainToolRegistryOptions,
  ) {
    if (!Number.isSafeInteger(options.proxyTimeoutMs) || options.proxyTimeoutMs <= 0) {
      throw new RangeError("proxyTimeoutMs must be a positive safe integer");
    }
    this.#now = options.now ?? Date.now;
    for (const name of DOMAIN_TOOL_NAMES) this.#definitions.set(name, this.#definition(name));
    if (options.enableManipulation === true) {
      this.#definitions.set(MANIPULATION_PROXY_TOOL, this.#definition(MANIPULATION_PROXY_TOOL));
    }
    if (options.enableWholeBody === true) this.#definitions.set(WHOLE_BODY_PROXY_TOOL, this.#definition(WHOLE_BODY_PROXY_TOOL));
  }

  get(name: DomainToolName): ToolDefinition {
    const definition = this.#definitions.get(name);
    if (definition === undefined) throw new Error(`Unknown in-process domain tool ${name}`);
    return definition;
  }

  list(): readonly ToolDefinition[] {
    return Object.freeze([...this.#definitions.values()]);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#controller.abort(new Error("ClawSpine in-process domain tools unloaded"));
  }

  #definition(name: DomainToolName): ToolDefinition {
    return {
      name,
      description: this.options.unifiedSkills && name === "invoke_hr_manipulation"
        ? "Delegate a scene-neutral manipulation intent to Manipulation HR. It observes the scene and may call multiple bounded generic skills. Supply intent and optional observed objectId/destinationId; no approved-goal catalog or task predicates exist. Returns an execution report, NOT a benchmark success verdict."
        : this.options.unifiedSkills && name === "invoke_hr_navigation"
          ? "Delegate a bounded navigation purpose to the scene-independent Navigation HR. It observes current geometry and pose, plans its own targets and may execute multiple sequential navigation skills. Returns navigation_report with measured facts and uncertainty, NOT a task-success verdict."
        : TOOL_DESCRIPTIONS[name],
      parameters: this.options.unifiedSkills && name === "invoke_hr_manipulation"
        ? unifiedManipulationProxyParameters : TOOL_PARAMETERS[name],
      output: {
        schema: OUTPUT_SCHEMA,
        render: (_args, value) => renderDomainValue(value),
      },
      timeoutMs: this.options.proxyTimeoutMs,
      isConcurrencySafe: () => name === "read_mission_state" || name === "run_diagnostics",
      execute: async (args, exec) => this.#execute(name, requireJsonObject(args), exec),
    };
  }

  async #execute(name: DomainToolName, args: JsonObject, exec: ToolRunContext): Promise<DomainToolValue> {
    if (this.#disposed) throw new Error("ClawSpine in-process domain tools are disposed");
    const caller = this.#caller(exec);
    if (!caller.spec.toolAllowlist.includes(name)) {
      throw new Error(`TOOL_SCOPE_VIOLATION: ${name} is outside Agent ${caller.view.pluginId}'s allowlist`);
    }
    if (name === "read_mission_state") return this.#readMission(caller.view.robotId, args);
    if (name === "update_mission_state") {
      if (caller.view.pluginId === "mission-agent" && caller.view.activeRunId === args.missionRunId
        && ["completed", "blocked", "failed"].includes(String(args.state))) {
        throw new Error("MISSION_TERMINAL_COMMIT_REQUIRED: keep the active mission running; only mission_commit may finalize its state and summary");
      }
      return this.#updateMission(caller.view.robotId, args);
    }
    if (name === "run_diagnostics") return this.#diagnostics(caller.view.robotId, args);
    if (name === "schedule_maintenance") return this.#schedule(caller.view.robotId, args);
    return this.#proxy(caller, name, args, exec);
  }

  #caller(exec: ToolRunContext): Caller {
    const sessionId = exec.agent?.id;
    if (sessionId === undefined) {
      throw new Error("AGENT_SCOPE_REQUIRED: domain tools require an Agent-scoped execution");
    }
    const view = this.runtime.supervisor.list().find(
      (candidate) => String(candidate.sessionId) === String(sessionId),
    );
    if (view === undefined) {
      throw new Error("AGENT_SCOPE_UNBOUND: the DSH session is not an active ClawSpine Agent");
    }
    return { view, spec: this.runtime.agentPlugins.require(view.pluginId) };
  }

  #missionStore(): MissionStoreFacade {
    const store = this.ctx.get("clawspineMissionStore") as MissionDomainStore | undefined;
    if (store === undefined) {
      throw new Error("MISSION_STORE_UNAVAILABLE: a host-owned durable MissionDomainStore is required");
    }
    return new MissionStoreFacade(store);
  }

  #readMission(robotId: string, args: JsonObject): DomainToolValue {
    const missions = this.#missionStore();
    if (args.missionRunId !== undefined) {
      const missionRunId = requiredString(args.missionRunId, "missionRunId");
      const record = missions.read(robotId, missionRunId);
      return value({ mission: record === undefined ? null : missionRecordJson(record) });
    }
    const states = args.states === undefined ? undefined : missionStates(args.states);
    return value({ missions: missions.list(robotId, states).map(missionRecordJson) });
  }

  #updateMission(robotId: string, args: JsonObject): DomainToolValue {
    return value({ mission: missionRecordJson(this.#missionStore().update(robotId, args)) });
  }

  #diagnostics(robotId: string, args: JsonObject): DomainToolValue {
    const telemetry = this.ctx.get("clawspineTelemetry") as TelemetryPort | undefined;
    if (telemetry === undefined || typeof telemetry.getSnapshot !== "function") {
      throw new Error("TELEMETRY_UNAVAILABLE: run_diagnostics requires synchronized host telemetry");
    }
    const snapshot = telemetry.getSnapshot(robotId);
    if (snapshot === undefined || !snapshot.synchronized) {
      throw new Error("TELEMETRY_UNAVAILABLE: no synchronized snapshot exists for this robot");
    }
    const checks = args.checks === undefined ? [] : stringArray(args.checks, "checks");
    return value(boundedJsonObservation({
      robotId,
      checks,
      capturedAtMs: checkedEpoch(snapshot.capturedAtMs, "telemetry capturedAtMs"),
      observedAtMs: checkedEpoch(snapshot.observedAtMs, "telemetry observedAtMs"),
      synchronized: true,
      state: structuredClone(snapshot.state),
    }, { path: args.path, offset: args.offset, limit: args.limit }));
  }

  #schedule(robotId: string, args: JsonObject): DomainToolValue {
    const store = this.#missionStore().store;
    const scheduleId = requiredString(args.scheduleId, "scheduleId");
    const expectedRevision = safeInteger(args.expectedRevision, "expectedRevision", 0);
    const missionRunId = `maintenance:${scheduleId}`;
    const state = optionalMissionState(args.state);
    const summary = optionalString(args.summary, "summary");
    const scheduledForMs = args.scheduledForMs === undefined
      ? undefined
      : safeInteger(args.scheduledForMs, "scheduledForMs", 0);
    const details = args.details === undefined ? undefined : requireJsonObject(args.details);
    if (expectedRevision === 0) {
      if (state !== undefined && state !== "pending") {
        throw new TypeError("a new maintenance schedule must start pending");
      }
      const record = store.create({
        robotId,
        missionRunId,
        state: "pending",
        summary: summary ?? `Scheduled maintenance ${scheduleId}`,
        payload: {
          domain: "maintenance",
          scheduleId,
          ...(scheduledForMs === undefined ? {} : { scheduledForMs }),
          ...(details === undefined ? {} : { details: structuredClone(details) }),
        },
      });
      return value({ maintenance: missionRecordJson(record) });
    }
    const current = store.read(robotId, missionRunId);
    if (current?.payload.domain !== "maintenance") {
      throw new Error(`MAINTENANCE_RECORD_UNAVAILABLE: ${missionRunId} is absent or belongs to another domain`);
    }
    const payloadChanged = scheduledForMs !== undefined || details !== undefined;
    if (state === undefined && summary === undefined && !payloadChanged) {
      throw new TypeError("maintenance schedule update must contain a change");
    }
    const record = store.update({
      robotId,
      missionRunId,
      expectedRevision,
      ...(state === undefined ? {} : { state }),
      ...(summary === undefined ? {} : { summary }),
      ...(payloadChanged
        ? {
            payload: {
              ...structuredClone(current.payload),
              ...(scheduledForMs === undefined ? {} : { scheduledForMs }),
              ...(details === undefined ? {} : { details: structuredClone(details) }),
            },
          }
        : {}),
    });
    return value({ maintenance: missionRecordJson(record) });
  }

  async #proxy(
    caller: Caller,
    name: ProxyToolName,
    args: JsonObject,
    exec: ToolRunContext,
  ): Promise<DomainToolValue> {
    if (name === "invoke_hr_whole_body") assertWholeBodyProxyArguments(args);
    if (name === "invoke_hr_manipulation") {
      if (this.options.unifiedSkills) assertUnifiedManipulationProxyArguments(args);
      else assertManipulationProxyArguments(args);
    }
    const route = HR_PROXY_ROUTES[name];
    if (this.runtime.supervisor.get(caller.view.robotId, route.pluginId) === undefined) {
      throw new Error(`HR_AGENT_UNAVAILABLE: ${route.pluginId} is not active`);
    }
    const targetSpec = this.runtime.agentPlugins.require(route.pluginId);
    const dispatchArgs = name === "invoke_hr_safeguard"
      ? this.#safeguardProxyArgs(caller.view.robotId, args)
      : args;
    const linked = linkedAbortSignal(exec.signal, this.#controller.signal);
    const deadlineMs = this.#now() + this.options.proxyTimeoutMs;
    try {
      const result = await this.runtime.supervisor.dispatch(
        caller.view.robotId,
        route.pluginId,
        {
          commandId: String(exec.callId),
          runId: `${String(exec.callId)}:${route.pluginId}`,
          robotId: caller.view.robotId,
          principal: agentPrincipal(caller.view),
          toolName: route.entryTool,
          args: dispatchArgs,
          deadlineMs,
          sourceAgentId: caller.view.pluginId,
          sourceSessionId: String(caller.view.sessionId),
          priorityTier: targetSpec.priorityTier,
        },
        { signal: linked.signal },
      );
      if (result.status !== "succeeded") {
        throw new Error(`HR_AGENT_FAILED: ${route.pluginId} returned ${result.status}: ${result.reason}`);
      }
      return value(structuredClone(result.canonicalJson));
    } finally {
      linked.dispose();
    }
  }

  #safeguardProxyArgs(robotId: string, args: JsonObject): JsonObject {
    const telemetry = this.ctx.get("clawspineTelemetry") as TelemetryPort | undefined;
    const snapshot = telemetry?.getSnapshot(robotId);
    if (snapshot === undefined || !snapshot.synchronized) {
      throw new Error("SAFETY_EVIDENCE_UNAVAILABLE: synchronized telemetry is required");
    }
    const state = snapshot.state;
    const blackboard = jsonRecord(state.blackboard);
    const topicValues = Array.isArray(state.simulatorStreams) ? state.simulatorStreams
      : Array.isArray(state.topicHealth) ? state.topicHealth : [];
    const topicHealth = topicValues.map((value) => jsonRecord(value));
    const topicsHealthy = topicHealth.length > 0 && topicHealth.every((topic) =>
      topic?.status === "healthy" || topic?.status === "fresh");
    return {
      ...structuredClone(args),
      sensorEvidence: {
        capturedAtMs: snapshot.capturedAtMs,
        observedAtMs: snapshot.observedAtMs,
        imu: structuredClone(blackboard?.imu ?? null),
        battery: structuredClone(blackboard?.battery ?? null),
        pose: structuredClone(state.pose ?? null),
        jointSummary: compactTelemetryJoints(state.joints),
        // Optional provider-owned simulation facts. Absence stays absent; this
        // never fabricates battery, IMU, or collision measurements for Arena.
        ...(blackboard?.arena === undefined ? {} : { arena: structuredClone(blackboard.arena) }),
        topicHealth: {
          healthy: topicsHealthy,
          topics: structuredClone(topicValues),
        },
      },
    };
  }
}

function openObjectSchema(): ToolDefinition["parameters"] {
  return { type: "object", additionalProperties: true };
}

function jsonRecord(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as JsonObject
    : undefined;
}

function compactTelemetryJoints(value: JsonValue | undefined): JsonObject {
  const joints = jsonRecord(value);
  if (joints === undefined) return { numJoints: 0, nonFiniteValues: 1 };
  let nonFiniteValues = 0;
  let maxAbsVelocityRadS = 0;
  let maxAbsTorqueNm = 0;
  let measuredEffortValues = 0;
  let missingEffortValues = 0;
  let minPositionRad = Number.POSITIVE_INFINITY;
  let maxPositionRad = Number.NEGATIVE_INFINITY;
  for (const raw of Object.values(joints)) {
    const joint = jsonRecord(raw);
    if (joint === undefined) {
      nonFiniteValues += 1;
      continue;
    }
    const position = joint.position;
    const velocity = joint.velocity;
    const effort = joint.effort;
    for (const candidate of [position, velocity]) {
      if (typeof candidate !== "number" || !Number.isFinite(candidate)) nonFiniteValues += 1;
    }
    // Effort is optional in the provider-neutral joint contract. Missing
    // measurements are explicitly unavailable, not NaN and never zero torque.
    if (effort === undefined || effort === null) missingEffortValues += 1;
    else if (typeof effort !== "number" || !Number.isFinite(effort)) nonFiniteValues += 1;
    if (typeof position === "number" && Number.isFinite(position)) {
      minPositionRad = Math.min(minPositionRad, position);
      maxPositionRad = Math.max(maxPositionRad, position);
    }
    if (typeof velocity === "number" && Number.isFinite(velocity)) {
      maxAbsVelocityRadS = Math.max(maxAbsVelocityRadS, Math.abs(velocity));
    }
    if (typeof effort === "number" && Number.isFinite(effort)) {
      measuredEffortValues += 1;
      maxAbsTorqueNm = Math.max(maxAbsTorqueNm, Math.abs(effort));
    }
  }
  return {
    numJoints: Object.keys(joints).length,
    nonFiniteValues,
    maxAbsVelocityRadS,
    maxAbsTorqueNm: measuredEffortValues > 0 ? maxAbsTorqueNm : null,
    measuredEffortValues,
    missingEffortValues,
    positionRangeRad: [
      Number.isFinite(minPositionRad) ? minPositionRad : null,
      Number.isFinite(maxPositionRad) ? maxPositionRad : null,
    ],
  };
}

function renderDomainValue(input: JsonValue): ContentBlock[] {
  const projected = input as unknown as DomainToolValue;
  return [{ type: "text", text: JSON.stringify(projected.canonical) }];
}

function value(canonical: JsonValue): DomainToolValue {
  return Object.freeze({ canonical: structuredClone(canonical) });
}

function requireJsonObject(input: unknown): JsonObject {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new TypeError("tool arguments must be a JSON object");
  }
  return structuredClone(input) as JsonObject;
}

function requiredString(input: JsonValue | undefined, label: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return input;
}

function optionalString(input: JsonValue | undefined, label: string): string | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== "string") throw new TypeError(`${label} must be a string`);
  return input;
}

function safeInteger(input: JsonValue | undefined, label: string, minimum: number): number {
  if (!Number.isSafeInteger(input) || (input as number) < minimum) {
    throw new TypeError(`${label} must be a safe integer >= ${minimum}`);
  }
  return input as number;
}

function checkedEpoch(input: number, label: string): number {
  if (!Number.isSafeInteger(input) || input < 0) throw new TypeError(`${label} is invalid`);
  return input;
}

function stringArray(input: JsonValue, label: string): string[] {
  if (!Array.isArray(input) || input.some((item) => typeof item !== "string" || item.trim() === "")) {
    throw new TypeError(`${label} must be an array of non-empty strings`);
  }
  return input.map((item) => item as string);
}

function missionStates(input: JsonValue): MissionState[] {
  if (!Array.isArray(input) || input.length === 0) throw new TypeError("states must be non-empty");
  return input.map((item) => {
    const state = optionalMissionState(item);
    if (state === undefined) throw new TypeError("states contains an invalid mission state");
    return state;
  });
}

function optionalMissionState(input: JsonValue | undefined): MissionState | undefined {
  if (input === undefined) return undefined;
  if (input !== "pending" && input !== "running" && input !== "completed"
    && input !== "blocked" && input !== "failed") {
    throw new TypeError("state must be pending, running, completed, blocked, or failed");
  }
  return input;
}

function agentPrincipal(view: ActiveAgentView): Principal {
  return {
    id: `dsh:${view.pluginId}:${view.robotId}`,
    kind: "agent",
    roles: ["clawspine:agent", `plugin:${view.pluginId}`],
  };
}

function linkedAbortSignal(
  first: AbortSignal,
  second: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController();
  const abortFirst = () => controller.abort(first.reason);
  const abortSecond = () => controller.abort(second.reason);
  if (first.aborted) abortFirst();
  else first.addEventListener("abort", abortFirst, { once: true });
  if (!controller.signal.aborted) {
    if (second.aborted) abortSecond();
    else second.addEventListener("abort", abortSecond, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      first.removeEventListener("abort", abortFirst);
      second.removeEventListener("abort", abortSecond);
    },
  };
}
