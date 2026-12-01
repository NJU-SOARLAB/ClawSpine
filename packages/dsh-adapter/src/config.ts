import type { AdapterClientAuth, ReconnectPolicy } from "@clawspine/adapter-client";
import type { JsonObject } from "@clawspine/adapter-protocol";
import { Schema } from "@clawspine/dsh-runtime/compat";

export const DEFAULT_ENDPOINT = "ws://127.0.0.1:9090/ws";
export const MAX_INTENT_DEADLINE_MS = 200;
export const DEFAULT_TOPIC_FRESHNESS_MS = Object.freeze({
  "/g1/joint_states": 250,
  "/g1/imu": 250,
  "/g1/battery": 5_000,
  "/odin1/image_undistort/image_raw": 1_000,
  "/odin1/depth_img_competetion/image_raw": 1_000,
  "/odin1/image_undistort/camera_info": 10_000,
  "/odin1/odometry": 250,
});

export interface TrustedAgentConfig {
  /** Registered DSH AgentPluginSpec id. */
  pluginId: string;
  robotId: string;
  /** Expected server-established principal id; never accepted from a tool call. */
  principalId: string;
  clientId?: string;
  endpoint?: string;
  /** Name of an environment variable containing a bearer token. */
  tokenEnv?: string;
  openMode?: "create" | "resume" | "restore-or-create";
  eventQueueCapacity?: number;
  /** Deployment-specific semantic -> remote tool override. */
  toolAliases?: Record<string, string | readonly string[]>;
  metadata?: JsonObject;
}

export interface Config {
  endpoint?: string;
  agents?: TrustedAgentConfig[];
  toolTimeoutMs?: number;
  eventQueueCapacity?: number;
  telemetryFreshnessMs?: number;
  /** RobotProfile-equivalent maximum age for every safety-critical topic. */
  topicFreshnessMs?: Record<string, number>;
  /** Explicit RobotProfile topic -> Protocol v2 topicHealth key mapping. */
  topicHealthAliases?: Record<string, string>;
  intentDeadlineMs?: number;
  safeguardPluginId?: string;
  failStopTool?: string;
  holdIdleTool?: string;
  recoveryTool?: string;
  reconnect?: Partial<ReconnectPolicy>;
}

const TrustedAgentSchema = Schema.object({
  pluginId: Schema.string().required(),
  robotId: Schema.string().required(),
  principalId: Schema.string().required(),
  clientId: Schema.string(),
  endpoint: Schema.string(),
  tokenEnv: Schema.string(),
  openMode: Schema.union(["create", "resume", "restore-or-create"]).default("restore-or-create"),
  eventQueueCapacity: Schema.number().min(1).step(1),
  toolAliases: Schema.dict(Schema.union([Schema.string(), Schema.array(Schema.string())])),
  metadata: Schema.dict(Schema.any()),
});

const ReconnectSchema = Schema.object({
  enabled: Schema.boolean(),
  initialDelayMs: Schema.number().min(0).step(1),
  maxDelayMs: Schema.number().min(0).step(1),
  multiplier: Schema.number().min(1),
  jitterRatio: Schema.number().min(0).max(1),
  maxAttempts: Schema.number().min(0).step(1),
});

export const Config: Schema<Config> = Schema.object({
  endpoint: Schema.string().default(DEFAULT_ENDPOINT),
  agents: Schema.array(TrustedAgentSchema).default([]),
  toolTimeoutMs: Schema.number().min(1).step(1).default(30_000),
  eventQueueCapacity: Schema.number().min(1).step(1).default(256),
  telemetryFreshnessMs: Schema.number().min(1).step(1).default(5_000),
  // Schemastery normalizes dictionary defaults in place. Give the schema a
  // private mutable copy while keeping the exported/runtime defaults frozen.
  topicFreshnessMs: Schema.dict(Schema.number().min(1).step(1)).default({
    ...DEFAULT_TOPIC_FRESHNESS_MS,
  }),
  topicHealthAliases: Schema.dict(Schema.string()).default({}),
  intentDeadlineMs: Schema.number().min(1).max(MAX_INTENT_DEADLINE_MS).step(1).default(MAX_INTENT_DEADLINE_MS),
  safeguardPluginId: Schema.string().default("hr-safeguard"),
  failStopTool: Schema.string().default("zero_and_stand"),
  holdIdleTool: Schema.string().default("zero_and_stand"),
  recoveryTool: Schema.string().default("resume_from_fail_stop"),
  reconnect: ReconnectSchema,
}) as Schema<Config>;

export interface ResolvedTrustedAgentConfig {
  readonly key: string;
  readonly pluginId: string;
  readonly robotId: string;
  readonly principalId: string;
  readonly clientId: string;
  readonly endpoint: string;
  readonly auth: AdapterClientAuth;
  readonly openMode: "create" | "resume" | "restore-or-create";
  readonly eventQueueCapacity: number;
  readonly toolAliases: Readonly<Record<string, string | readonly string[]>>;
  readonly metadata?: JsonObject;
}

export interface ResolvedConfig {
  readonly agents: readonly ResolvedTrustedAgentConfig[];
  readonly toolTimeoutMs: number;
  readonly eventQueueCapacity: number;
  readonly telemetryFreshnessMs: number;
  readonly topicFreshnessMs: Readonly<Record<string, number>>;
  readonly topicHealthAliases: Readonly<Record<string, string>>;
  readonly intentDeadlineMs: number;
  readonly safeguardPluginId: string;
  readonly failStopTool: string;
  readonly holdIdleTool: string;
  readonly recoveryTool: string;
  readonly reconnect: Partial<ReconnectPolicy>;
}

function requiredText(value: string, label: string): string {
  const normalized = value.trim();
  if (normalized === "") throw new TypeError(`${label} must be a non-empty string`);
  return normalized;
}

function resolveAuth(raw: TrustedAgentConfig): AdapterClientAuth {
  if (raw.tokenEnv !== undefined) {
    const name = requiredText(raw.tokenEnv, "tokenEnv");
    const token = process.env[name];
    if (token === undefined || token.trim() === "") {
      throw new TypeError(`environment credential ${JSON.stringify(name)} is unavailable`);
    }
    return { token };
  }
  throw new TypeError(`agent ${raw.pluginId}/${raw.robotId} requires tokenEnv`);
}

function positiveInteger(value: number | undefined, fallback: number, label: string): number {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new RangeError(`${label} must be a positive safe integer`);
  }
  return resolved;
}

function normalizeAliases(
  input: Record<string, string | readonly string[]> | undefined,
): Readonly<Record<string, string | readonly string[]>> {
  const entries = Object.entries(input ?? {}).map(([rawSemantic, rawRemote]) => {
    const semantic = requiredText(rawSemantic, "tool alias name");
    const values = typeof rawRemote === "string" ? [rawRemote] : [...rawRemote];
    if (values.length === 0) throw new TypeError(`tool alias ${semantic} must not be empty`);
    const remote = Object.freeze(values.map((value) => requiredText(value, `tool alias ${semantic}`)));
    return [semantic, remote] as const;
  });
  return Object.freeze(Object.fromEntries(entries));
}

export function connectionKey(robotId: string, pluginId: string): string {
  return `${robotId.length}:${robotId}${pluginId}`;
}

export function resolveConfig(input: Config = {}): ResolvedConfig {
  const endpoint = requiredText(input.endpoint ?? DEFAULT_ENDPOINT, "endpoint");
  const eventQueueCapacity = positiveInteger(input.eventQueueCapacity, 256, "eventQueueCapacity");
  const toolTimeoutMs = positiveInteger(input.toolTimeoutMs, 30_000, "toolTimeoutMs");
  const telemetryFreshnessMs = positiveInteger(
    input.telemetryFreshnessMs,
    5_000,
    "telemetryFreshnessMs",
  );
  const topicFreshnessMs = Object.freeze(Object.fromEntries(
    Object.entries(input.topicFreshnessMs ?? DEFAULT_TOPIC_FRESHNESS_MS).map(([rawTopic, rawMaxAge]) => [
      requiredText(rawTopic, "critical topic name"),
      positiveInteger(rawMaxAge, 1, `critical topic ${rawTopic} max age`),
    ]),
  ));
  if (Object.keys(topicFreshnessMs).length === 0) {
    throw new RangeError("topicFreshnessMs must declare at least one safety-critical topic");
  }
  const topicHealthAliases = Object.freeze(Object.fromEntries(
    Object.entries(input.topicHealthAliases ?? {}).map(([rawProfileTopic, rawWireTopic]) => {
      const profileTopic = requiredText(rawProfileTopic, "topic health alias profile name");
      if (topicFreshnessMs[profileTopic] === undefined) {
        throw new TypeError(`topic health alias ${profileTopic} has no topicFreshnessMs entry`);
      }
      return [profileTopic, requiredText(rawWireTopic, `topic health alias ${profileTopic}`)];
    }),
  ));
  const wireTopics = Object.keys(topicFreshnessMs).map(
    (profileTopic) => topicHealthAliases[profileTopic] ?? profileTopic,
  );
  if (new Set(wireTopics).size !== wireTopics.length) {
    throw new TypeError("topicHealthAliases must map every critical profile topic to a unique wire key");
  }
  const intentDeadlineMs = input.intentDeadlineMs ?? MAX_INTENT_DEADLINE_MS;
  if (!Number.isSafeInteger(intentDeadlineMs) || intentDeadlineMs < 1 || intentDeadlineMs > MAX_INTENT_DEADLINE_MS) {
    throw new RangeError(`intentDeadlineMs must be 1-${MAX_INTENT_DEADLINE_MS}`);
  }
  const seen = new Set<string>();
  const agents = (input.agents ?? []).map((raw): ResolvedTrustedAgentConfig => {
    const pluginId = requiredText(raw.pluginId, "pluginId");
    const robotId = requiredText(raw.robotId, "robotId");
    const key = connectionKey(robotId, pluginId);
    if (seen.has(key)) throw new TypeError(`duplicate trusted agent ${pluginId}/${robotId}`);
    seen.add(key);
    const metadata = raw.metadata === undefined ? undefined : structuredClone(raw.metadata);
    if (metadata !== undefined) assertSecretFreeMetadata(metadata);
    const principalId = requiredText(raw.principalId, "principalId");
    const clientId = requiredText(raw.clientId ?? `dsh:${pluginId}:${robotId}`, "clientId");
    const auth = resolveAuth(raw);
    const resolved = {
      key,
      pluginId,
      robotId,
      principalId,
      clientId,
      endpoint: requiredText(raw.endpoint ?? endpoint, "agent endpoint"),
      openMode: raw.openMode ?? "restore-or-create",
      eventQueueCapacity: positiveInteger(
        raw.eventQueueCapacity,
        eventQueueCapacity,
        `agent ${pluginId}/${robotId} eventQueueCapacity`,
      ),
      toolAliases: normalizeAliases(raw.toolAliases),
      ...(metadata === undefined ? {} : { metadata }),
    } as Omit<ResolvedTrustedAgentConfig, "auth"> & Partial<Pick<ResolvedTrustedAgentConfig, "auth">>;
    Object.defineProperty(resolved, "auth", {
      value: Object.freeze(auth),
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return Object.freeze(resolved as ResolvedTrustedAgentConfig);
  });
  return Object.freeze({
    agents: Object.freeze(agents),
    toolTimeoutMs,
    eventQueueCapacity,
    telemetryFreshnessMs,
    topicFreshnessMs,
    topicHealthAliases,
    intentDeadlineMs,
    safeguardPluginId: input.safeguardPluginId ?? "hr-safeguard",
    failStopTool: input.failStopTool ?? "zero_and_stand",
    holdIdleTool: input.holdIdleTool ?? "zero_and_stand",
    recoveryTool: input.recoveryTool ?? "resume_from_fail_stop",
    reconnect: Object.freeze({ ...(input.reconnect ?? {}) }),
  });
}

function assertSecretFreeMetadata(value: JsonObject, path = "metadata"): void {
  for (const [key, child] of Object.entries(value)) {
    if (/(^|[_-])(auth|authorization|authentication|token|secret|credential)([_-]|$)/i.test(key)) {
      throw new TypeError(`${path}.${key} is a credential-like field and must not be sent in hello metadata`);
    }
    if (typeof child === "object" && child !== null) {
      if (Array.isArray(child)) {
        child.forEach((item, index) => {
          if (typeof item === "object" && item !== null && !Array.isArray(item)) {
            assertSecretFreeMetadata(item, `${path}.${key}[${index}]`);
          }
        });
      } else {
        assertSecretFreeMetadata(child, `${path}.${key}`);
      }
    }
  }
}
