export type AgentId = string;
export type CommandId = string;
export type ToolName = string;
export type ResourceName = string;
export type PrincipalId = string;
export type RobotId = string;
export type RunId = string;
export type PluginId = string;

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonValue[];
export type JsonObject = { [key: string]: JsonValue };

export type SafetyState =
  | "BOOTING"
  | "ACTIVE"
  | "FAIL_STOP"
  | "RECOVERING"
  | "ESTOP_LATCHED";

/**
 * Security classification used by every execution boundary. `read` is a
 * strict observational contract: it must not mutate robot, domain, remote, or
 * host state and must not acquire an exclusive resource. Work which probes by
 * changing state is not a read, even when its public name says otherwise.
 */
export type ToolClassification = "read" | "actuate" | "idle" | "emergency";

export type PriorityTier =
  | "emergency"
  | "safety"
  | "operator"
  | "low-reflex"
  | "mission"
  | "high-reflex"
  | "background";

/** Internal ordering only. Never accept these numeric ranks from a wire client. */
export const PRIORITY_TIER_RANK: Readonly<Record<PriorityTier, number>> = {
  emergency: 0,
  safety: 10,
  operator: 20,
  "low-reflex": 30,
  mission: 40,
  "high-reflex": 50,
  background: 60,
};

export function priorityRank(tier: PriorityTier): number {
  const rank: number | undefined = PRIORITY_TIER_RANK[tier];
  if (rank === undefined) {
    throw new RangeError(`Unknown priority tier '${String(tier)}'`);
  }
  return rank;
}

export interface RosTopicDescriptor {
  readonly name: string;
  readonly messageType: string;
  readonly direction: "publish" | "subscribe" | "bidirectional";
}

export interface RobotProfile {
  readonly robotId: RobotId;
  readonly identity: JsonObject;
  readonly rosTopics: readonly RosTopicDescriptor[];
  readonly resources: readonly ResourceName[];
  readonly sensors: readonly string[];
  readonly actuators: readonly string[];
  readonly hardConstraints: readonly string[];
  /** Maximum accepted age in milliseconds, keyed by ROS topic name. */
  readonly topicFreshness: Readonly<Record<string, number>>;
}

export type Modality = "text" | "image" | "audio" | "video" | "embedding";
export type InteractionMode = "request-response" | "event-driven" | "hybrid";

/** Data-only plugin registration contract; no harness implementation leaks in. */
export interface AgentPluginSpec {
  readonly id: PluginId;
  readonly preset: string;
  readonly subscriptions: readonly string[];
  readonly toolAllowlist: readonly ToolName[];
  readonly requiredModalities: readonly Modality[];
  readonly interactionMode: InteractionMode;
  /** Assigned by the authenticated server policy, never trusted from the wire. */
  readonly priorityTier: PriorityTier;
  readonly publishes: readonly string[];
  readonly displayName?: string;
  readonly version?: string;
  readonly configSchema?: JsonSchema;
}

export interface Principal {
  readonly id: PrincipalId;
  readonly kind: "user" | "agent" | "service";
  /** Authenticated server-side roles, not untrusted wire claims. */
  readonly roles: readonly string[];
  readonly attributes?: JsonObject;
}

export interface Invocation {
  readonly commandId: CommandId;
  readonly runId: RunId;
  readonly robotId: RobotId;
  readonly principal: Principal;
  readonly toolName: ToolName;
  readonly args: JsonObject;
  /** Absolute Unix epoch deadline in milliseconds. */
  readonly deadlineMs: number;
  readonly sourceAgentId: AgentId;
  readonly sourceSessionId: string;
  /** Assigned after authentication and role mapping at the server boundary. */
  readonly priorityTier: PriorityTier;
}

export interface SafetySnapshot {
  readonly state: SafetyState;
  readonly revision: number;
  readonly changedAtMs: number;
  readonly reason?: string;
  readonly consecutiveHealthyProbes: number;
  readonly lastProbeAtMs?: number;
  readonly recoveringSinceMs?: number;
}

export type SafetyTransition =
  | { readonly type: "fail_stop"; readonly reason: string }
  | { readonly type: "emergency_stop"; readonly reason: string }
  | { readonly type: "manual_reset"; readonly reason: string };

export interface SafetyDecision {
  readonly allowed: boolean;
  readonly code?: "UNSAFE_STATE";
  readonly reason?: string;
}

export interface JsonSchema {
  readonly [key: string]: JsonValue;
}

export interface ToolDescriptor {
  readonly name: ToolName;
  readonly description?: string;
  readonly inputSchema: JsonSchema;
  readonly outputSchema: JsonSchema;
  readonly classification: ToolClassification;
  readonly exclusiveResources: readonly ResourceName[];
  readonly preemptible: boolean;
  /** Per-execution duration budget in milliseconds. */
  readonly deadlineMs: number;
  readonly isConcurrencySafe: boolean;
}

/** Compatibility name for service implementers; descriptors are the domain API. */
export type ToolDefinition = ToolDescriptor;

/** An executable tool command is the already-authorized Invocation itself. */
export type ToolCommand = Invocation;

export type CancellationCode = "CANCELLED" | "PREEMPTED" | "TIMEOUT";

export type ExecutionFailureCode =
  | "EXECUTION_ERROR"
  | "INVALID_TERMINAL_RESULT";

export interface CancellationReason {
  readonly code: CancellationCode;
  readonly message: string;
  readonly byCommandId?: CommandId;
}

export interface MediaRef {
  readonly uri: string;
  readonly mimeType?: string;
  readonly sha256?: string;
}

interface ExecutionResultBase {
  readonly commandId: CommandId;
  readonly runId: RunId;
  readonly robotId: RobotId;
  readonly toolName: ToolName;
  readonly mediaRefs: readonly MediaRef[];
  readonly startedAtMs: number;
  readonly completedAtMs: number;
  readonly durationMs: number;
  readonly finalResources: readonly ResourceName[];
}

export type ExecutionResult =
  | (ExecutionResultBase & {
      readonly status: "succeeded";
      readonly canonicalJson: JsonValue;
    })
  | (ExecutionResultBase & {
      readonly status: "rejected";
      readonly errorCode:
        | "TOOL_NOT_FOUND"
        | "COMMAND_ID_CONFLICT"
        | "UNSAFE_STATE"
        | "POLICY_REJECTED"
        | "RESOURCE_LOCKED";
      readonly reason: string;
      readonly lockHolderCommandId?: CommandId;
    })
  | (ExecutionResultBase & {
      readonly status: "aborted";
      readonly errorCode: CancellationCode;
      readonly reason: string;
      readonly byCommandId?: CommandId;
    })
  | (ExecutionResultBase & {
      readonly status: "failed";
      readonly errorCode: ExecutionFailureCode;
      readonly reason: string;
    });

export type ToolExecutionResult = ExecutionResult;

export type RobotEventSeverity = "debug" | "info" | "warning" | "error" | "critical";

export interface RobotEventSource {
  readonly kind: "robot" | "agent" | "tool" | "system";
  readonly id: string;
}

export interface RobotEvent {
  readonly eventId: string;
  readonly runId?: RunId;
  readonly type: string;
  readonly severity: RobotEventSeverity;
  readonly source: RobotEventSource;
  readonly timestampMs: number;
  readonly payload: JsonObject;
  /** Presence marks a coalescible progress event unless severity is critical. */
  readonly coalesceKey?: string;
}

export interface EventEnqueueResult {
  readonly status: "enqueued" | "coalesced" | "dropped" | "enqueued_overflow";
  readonly droppedEvent?: RobotEvent;
}

export interface ToolExecutionContext {
  readonly invocation: Invocation;
  readonly signal: AbortSignal;
  readonly emit: (event: RobotEvent) => EventEnqueueResult;
}

export interface ToolHandler {
  readonly descriptor: ToolDescriptor;
  execute(args: JsonObject, context: ToolExecutionContext): Promise<JsonValue>;
}

export interface ToolExecutionGuard {
  readonly name: string;
  evaluate(
    invocation: Invocation,
    tool: ToolDescriptor,
  ): SafetyDecision | Promise<SafetyDecision>;
}

export interface ExecutionOptions {
  readonly signal?: AbortSignal;
}

export function cloneJson<T extends JsonValue>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => cloneJson(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const output: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      // Define own properties explicitly so a JSON key named "__proto__"
      // cannot mutate the clone's prototype.
      Object.defineProperty(output, key, {
        value: cloneJson(item),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return output as T;
  }
  return value;
}

export function stableJson(value: JsonValue): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key]!)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}
