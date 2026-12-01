import { isAbsolute } from "node:path";
import type {
  Principal,
  PriorityTier,
  ToolClassification,
} from "@clawspine/core";
import { Schema } from "@clawspine/dsh-runtime/compat";
import { DEFAULT_G1_WATCHDOG_SOCKET } from "@clawspine/platform-g1";
import { DEFAULT_SAFETY_REVIEW_TIMEOUT_MS } from "./safety-audit.js";

export type G1DshMode = "shadow" | "watchdog";

/**
 * Low-level controller this deployment publishes to.
 *
 * `cmd_vel` is the ROS velocity controller; `sonic` is the NVIDIA GEAR SONIC
 * whole-body controller, which owns joint-level control and receives base plus
 * upper-body intent instead. Exactly one is selected — the single process
 * actuator authority makes running both impossible — and the out-of-process
 * watchdog must be started with the matching `--controller` value.
 */
export type G1ControllerKind = "cmd_vel" | "sonic";
export type G1SonicLocomotionMode = "commanded-speed" | "default-speed";

export interface AgentLifecycleConfig {
  /** Registered DSH Agent plugin ID. Session identity remains robotId + pluginId. */
  readonly pluginId: string;
  /** Explicit create/resume, or persistence-aware restore-or-create. */
  readonly mode: "create" | "resume" | "restore-or-create";
}

export interface PrincipalConfig {
  /** Agent/session ID is derived from robotId + this registered plugin ID. */
  readonly pluginId: string;
  readonly principalId: string;
  readonly kind?: Principal["kind"];
  readonly roles: readonly string[];
  /** Stable Agent-facing semantic names, never raw priority or handler names. */
  readonly toolAllowlist: readonly string[];
  readonly classifications: readonly ToolClassification[];
  readonly priorityTier: PriorityTier;
}

export interface Config {
  readonly mode?: G1DshMode;
  readonly nodeName?: string;
  readonly watchdogSocketPath?: string;
  readonly watchdogOwnerId?: string;
  readonly principals?: readonly PrincipalConfig[];
  readonly agents?: readonly AgentLifecycleConfig[];
  /** Registered typed-terminal Safeguard plugin. Missing means fail-closed. */
  readonly safetyAgentPluginId?: string;
  readonly completedCommandCapacity?: number;
  readonly eventQueueCapacity?: number;
  /** Per-target bound for terminal Mission/HR request dispatch. */
  readonly domainRequestQueueCapacity?: number;
  readonly maxToolTimeoutMs?: number;
  readonly activeHealthCheckIntervalMs?: number;
  /** Maximum accepted age of the lightweight Safeguard Agent/runtime heartbeat. */
  readonly safetyHrLivenessTimeoutMs?: number;
  /** Semantic startup/intent review budget including queue wait, separate from heartbeat. */
  readonly safetyReviewTimeoutMs?: number;
  /** Deterministic roll/pitch hard limit; crossing it latches ESTOP. */
  readonly fallTiltThresholdRad?: number;
  readonly retainRawMedia?: boolean;
  readonly controller?: G1ControllerKind;
  /** Nominal SONIC standing height; also the stop and stand posture. */
  readonly sonicBaseHeightM?: number;
  readonly sonicLocomotionMode?: G1SonicLocomotionMode;
  /**
   * Absolute directory holding the robot description document and its meshes.
   * Unset leaves the Robot View without link geometry instead of guessing a
   * path; pose, point cloud and semantics stay live.
   */
  readonly robotModelAssetRoot?: string;
  /** Entry document relative to `robotModelAssetRoot`. */
  readonly robotModelEntry?: string;
  /** Model root height above the floor plane with all joints at zero, metres. */
  readonly robotModelRootHeightM?: number;
  /** Publish a decimated world-frame point cloud for the Robot View. */
  readonly pointCloudEnabled?: boolean;
  readonly pointCloudIntervalMs?: number;
  readonly pointCloudStride?: number;
  readonly pointCloudMaxPoints?: number;
  readonly pointCloudMinRangeM?: number;
  readonly pointCloudMaxRangeM?: number;
  readonly pointCloudColor?: boolean;
}

export interface ResolvedConfig {
  readonly mode: G1DshMode;
  readonly nodeName: string;
  readonly watchdogSocketPath: string;
  readonly watchdogOwnerId?: string;
  readonly principals: readonly PrincipalConfig[];
  readonly agents: readonly AgentLifecycleConfig[];
  readonly safetyAgentPluginId?: string;
  readonly completedCommandCapacity: number;
  readonly eventQueueCapacity: number;
  readonly domainRequestQueueCapacity: number;
  readonly maxToolTimeoutMs: number;
  readonly activeHealthCheckIntervalMs: number;
  readonly safetyHrLivenessTimeoutMs: number;
  readonly safetyReviewTimeoutMs: number;
  readonly fallTiltThresholdRad: number;
  readonly retainRawMedia: boolean;
  readonly controller: G1ControllerKind;
  readonly sonicBaseHeightM: number;
  readonly sonicLocomotionMode: G1SonicLocomotionMode;
  readonly robotModelAssetRoot?: string;
  readonly robotModelEntry: string;
  readonly robotModelRootHeightM?: number;
  readonly pointCloudEnabled: boolean;
  readonly pointCloudIntervalMs: number;
  readonly pointCloudStride: number;
  readonly pointCloudMaxPoints: number;
  readonly pointCloudMinRangeM: number;
  readonly pointCloudMaxRangeM: number;
  readonly pointCloudColor: boolean;
}

const PrincipalSchema = Schema.object({
  pluginId: Schema.string().required(),
  principalId: Schema.string().required(),
  kind: Schema.union(["user", "agent", "service"]).default("agent"),
  roles: Schema.array(Schema.string()).default([]),
  toolAllowlist: Schema.array(Schema.string()).default([]),
  classifications: Schema.array(
    Schema.union(["read", "actuate", "idle", "emergency"]),
  ).default([]),
  priorityTier: Schema.union([
    "emergency",
    "safety",
    "operator",
    "low-reflex",
    "mission",
    "high-reflex",
    "background",
  ]).required(),
});

const AgentLifecycleSchema = Schema.object({
  pluginId: Schema.string().required(),
  mode: Schema.union(["create", "resume", "restore-or-create"]).required(),
});

export const Config: Schema<Config> = Schema.object({
  mode: Schema.union(["shadow", "watchdog"]).default("shadow"),
  nodeName: Schema.string().default("clawspine_platform_g1_dsh"),
  watchdogSocketPath: Schema.string().default(DEFAULT_G1_WATCHDOG_SOCKET),
  watchdogOwnerId: Schema.string(),
  principals: Schema.array(PrincipalSchema).default([]),
  agents: Schema.array(AgentLifecycleSchema).default([]),
  safetyAgentPluginId: Schema.string(),
  completedCommandCapacity: Schema.number().min(1).step(1).default(1_000),
  eventQueueCapacity: Schema.number().min(1).step(1).default(256),
  domainRequestQueueCapacity: Schema.number().min(1).step(1).default(32),
  maxToolTimeoutMs: Schema.number().min(1).step(1).default(65_000),
  activeHealthCheckIntervalMs: Schema.number().min(10).step(1).default(100),
  safetyHrLivenessTimeoutMs: Schema.number().min(100).step(1).default(1_000),
  safetyReviewTimeoutMs: Schema.number().min(1).step(1).default(DEFAULT_SAFETY_REVIEW_TIMEOUT_MS),
  fallTiltThresholdRad: Schema.number().min(0.1).max(1.55).default(0.7853981633974483),
  retainRawMedia: Schema.boolean().default(false),
  controller: Schema.union(["cmd_vel", "sonic"]).default("cmd_vel"),
  sonicBaseHeightM: Schema.number().min(0.1).max(0.88).default(0.78),
  sonicLocomotionMode: Schema.union(["commanded-speed", "default-speed"])
    .default("commanded-speed"),
  robotModelAssetRoot: Schema.string(),
  robotModelEntry: Schema.string().default("g1.urdf"),
  robotModelRootHeightM: Schema.number(),
  pointCloudEnabled: Schema.boolean().default(false),
  pointCloudIntervalMs: Schema.number().min(100).step(1).default(500),
  pointCloudStride: Schema.number().min(1).step(1).default(2),
  pointCloudMaxPoints: Schema.number().min(1).step(1).default(60_000),
  pointCloudMinRangeM: Schema.number().min(0.01).default(0.15),
  pointCloudMaxRangeM: Schema.number().min(0.1).default(12),
  pointCloudColor: Schema.boolean().default(true),
}) as Schema<Config>;

export function resolveConfig(input: Config = {}): ResolvedConfig {
  const principals = Object.freeze((input.principals ?? []).map((principal) => Object.freeze({
    ...principal,
    kind: principal.kind ?? "agent",
    roles: Object.freeze([...principal.roles]),
    toolAllowlist: Object.freeze([...principal.toolAllowlist]),
    classifications: Object.freeze([...principal.classifications]),
  })));
  assertUnique(principals.map(({ principalId }) => principalId), "principalId");
  assertUnique(principals.map(({ pluginId }) => pluginId), "principal pluginId");
  const agents = Object.freeze((input.agents ?? []).map((agent) => Object.freeze({ ...agent })));
  assertUnique(agents.map(({ pluginId }) => pluginId), "Agent pluginId");
  for (const agent of agents) assertNonEmpty(agent.pluginId, "Agent pluginId");
  for (const principal of principals) {
    assertNonEmpty(principal.pluginId, "pluginId");
    assertNonEmpty(principal.principalId, "principalId");
    if (principal.toolAllowlist.length === 0) {
      throw new TypeError(`principal ${principal.principalId} toolAllowlist must not be empty`);
    }
    if (principal.classifications.length === 0) {
      throw new TypeError(`principal ${principal.principalId} classifications must not be empty`);
    }
    for (const role of principal.roles) assertNonEmpty(role, "role");
    for (const tool of principal.toolAllowlist) assertNonEmpty(tool, "tool allowlist entry");
    if (!agents.some(({ pluginId }) => pluginId === principal.pluginId)) {
      throw new TypeError(
        `principal ${principal.principalId} pluginId must also appear in agents`,
      );
    }
  }
  const resolved: ResolvedConfig = {
    mode: input.mode ?? "shadow",
    nodeName: input.nodeName ?? "clawspine_platform_g1_dsh",
    watchdogSocketPath: input.watchdogSocketPath ?? DEFAULT_G1_WATCHDOG_SOCKET,
    principals,
    agents,
    completedCommandCapacity: positiveInteger(
      input.completedCommandCapacity ?? 1_000,
      "completedCommandCapacity",
    ),
    eventQueueCapacity: positiveInteger(input.eventQueueCapacity ?? 256, "eventQueueCapacity"),
    domainRequestQueueCapacity: positiveInteger(
      input.domainRequestQueueCapacity ?? 32,
      "domainRequestQueueCapacity",
    ),
    maxToolTimeoutMs: positiveInteger(input.maxToolTimeoutMs ?? 65_000, "maxToolTimeoutMs"),
    activeHealthCheckIntervalMs: positiveInteger(
      input.activeHealthCheckIntervalMs ?? 100,
      "activeHealthCheckIntervalMs",
    ),
    safetyHrLivenessTimeoutMs: positiveInteger(
      input.safetyHrLivenessTimeoutMs ?? 1_000,
      "safetyHrLivenessTimeoutMs",
    ),
    safetyReviewTimeoutMs: positiveInteger(
      input.safetyReviewTimeoutMs ?? DEFAULT_SAFETY_REVIEW_TIMEOUT_MS,
      "safetyReviewTimeoutMs",
    ),
    fallTiltThresholdRad: finiteRange(
      input.fallTiltThresholdRad ?? Math.PI / 4,
      0.1,
      1.55,
      "fallTiltThresholdRad",
    ),
    retainRawMedia: input.retainRawMedia ?? false,
    controller: input.controller ?? "cmd_vel",
    // SONIC's WALK band is 0.72-0.88 m; a stop must stay inside it so the robot
    // holds a balanced stand rather than sinking into a static posture.
    sonicBaseHeightM: finiteRange(input.sonicBaseHeightM ?? 0.78, 0.72, 0.88, "sonicBaseHeightM"),
    sonicLocomotionMode: input.sonicLocomotionMode ?? "commanded-speed",
    robotModelEntry: input.robotModelEntry ?? "g1.urdf",
    pointCloudEnabled: input.pointCloudEnabled ?? false,
    pointCloudIntervalMs: positiveInteger(
      input.pointCloudIntervalMs ?? 500,
      "pointCloudIntervalMs",
    ),
    pointCloudStride: positiveInteger(input.pointCloudStride ?? 2, "pointCloudStride"),
    pointCloudMaxPoints: positiveInteger(
      input.pointCloudMaxPoints ?? 60_000,
      "pointCloudMaxPoints",
    ),
    pointCloudMinRangeM: finiteRange(input.pointCloudMinRangeM ?? 0.15, 0.01, 1_000, "pointCloudMinRangeM"),
    pointCloudMaxRangeM: finiteRange(input.pointCloudMaxRangeM ?? 12, 0.1, 1_000, "pointCloudMaxRangeM"),
    pointCloudColor: input.pointCloudColor ?? true,
    ...(input.robotModelAssetRoot === undefined
      ? {}
      : { robotModelAssetRoot: input.robotModelAssetRoot }),
    ...(input.robotModelRootHeightM === undefined
      ? {}
      : { robotModelRootHeightM: input.robotModelRootHeightM }),
    ...(input.watchdogOwnerId === undefined ? {} : { watchdogOwnerId: input.watchdogOwnerId }),
    ...(input.safetyAgentPluginId === undefined
      ? {}
      : { safetyAgentPluginId: input.safetyAgentPluginId }),
  };
  assertNonEmpty(resolved.nodeName, "nodeName");
  assertNonEmpty(resolved.watchdogSocketPath, "watchdogSocketPath");
  if (resolved.watchdogOwnerId !== undefined) {
    assertNonEmpty(resolved.watchdogOwnerId, "watchdogOwnerId");
  }
  if (resolved.safetyAgentPluginId !== undefined) {
    assertNonEmpty(resolved.safetyAgentPluginId, "safetyAgentPluginId");
    if (!resolved.agents.some(({ pluginId }) => pluginId === resolved.safetyAgentPluginId)) {
      throw new TypeError("safetyAgentPluginId must also appear in agents");
    }
  }
  if (resolved.activeHealthCheckIntervalMs >= resolved.safetyHrLivenessTimeoutMs) {
    throw new RangeError(
      "activeHealthCheckIntervalMs must be below safetyHrLivenessTimeoutMs",
    );
  }
  assertNonEmpty(resolved.robotModelEntry, "robotModelEntry");
  if (resolved.robotModelAssetRoot !== undefined) {
    assertNonEmpty(resolved.robotModelAssetRoot, "robotModelAssetRoot");
    if (!isAbsolute(resolved.robotModelAssetRoot)) {
      throw new TypeError("robotModelAssetRoot must be an absolute path");
    }
  }
  if (resolved.pointCloudMinRangeM >= resolved.pointCloudMaxRangeM) {
    throw new RangeError("pointCloudMinRangeM must be below pointCloudMaxRangeM");
  }
  return Object.freeze(resolved);
}

function finiteRange(value: number, minimum: number, maximum: number, name: string): number {
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer`);
  }
  return value;
}

function assertNonEmpty(value: string, name: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertUnique(values: readonly string[], name: string): void {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) throw new TypeError(`${name} '${value}' is configured more than once`);
    seen.add(value);
  }
}
