import type { JsonObject, JsonValue, SafetyState } from "@clawspine/core";
import type { RobotTelemetryPortSnapshot } from "./telemetry-port.js";
import type {
  AgentLifecycleKind,
  AgentLifecycleView,
  InvocationView,
  JointTelemetry,
  PointCloudSource,
  ResourceLockView,
  RobotMediaKind,
  RobotMediaSource,
  RobotModelRef,
  RobotPose,
  RobotViewSnapshot,
  RosTopicHealth,
  RosTopicStatus,
  SafetyStateView,
  SpatialAnchorView,
  ToolProgressView,
} from "./types.js";

const MAX_COLLECTION = 128;
const MAX_INVOCATION_HISTORY = 100;
const MAX_SPATIAL_ANCHORS = 512;
/**
 * A single Robot View frame must stay bounded even if a producer misreports.
 * 250k XYZ+RGB points is 3.75 MB, already far above what the viewer draws.
 */
const MAX_POINT_COUNT = 250_000;
const SAFETY_STATES = new Set<SafetyState>([
  "BOOTING",
  "ACTIVE",
  "FAIL_STOP",
  "RECOVERING",
  "ESTOP_LATCHED",
]);
const TOPIC_STATES = new Set<RosTopicStatus>([
  "healthy",
  "stale",
  "missing",
  "error",
  "unknown",
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function own(value: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(value, key)) return value[key];
  }
  return undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function text(value: unknown, maxLength = 2_000): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength
    ? value
    : undefined;
}

/** Only network/root-relative references cross the Host JSON boundary. */
export function isSafeMediaUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(value) || value.startsWith("//")) return false;
  if (value.startsWith("/")) {
    return new URL(value, "http://clawspine.invalid").origin === "http://clawspine.invalid";
  }
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:")
      && parsed.username === ""
      && parsed.password === "";
  } catch {
    return false;
  }
}

function media(kind: RobotMediaKind, input: unknown): RobotMediaSource | undefined {
  const source = record(input);
  const url = typeof input === "string"
    ? input
    : source === undefined
      ? undefined
      : own(source, "url", "href", "mediaUrl", "media_url");
  if (!isSafeMediaUrl(url)) return undefined;
  // Simulator observations use the same Host-owned opaque media route. Never
  // let a producer turn the new scene camera into a remote tracking embed.
  if (kind === "third-person" && !url.startsWith("/")) return undefined;
  const mediaType = source === undefined
    ? "image/*"
    : text(own(source, "mediaType", "media_type", "mimeType", "mime_type"), 128) ?? "image/*";
  const capturedAtMs = source === undefined
    ? undefined
    : nonNegativeInteger(own(source, "capturedAtMs", "captured_at_ms"));
  const width = source === undefined ? undefined : nonNegativeInteger(source.width);
  const height = source === undefined ? undefined : nonNegativeInteger(source.height);
  const rawSimTime = source === undefined ? undefined : finite(own(source, "simTimeS", "sim_time_s"));
  const simTimeS = rawSimTime !== undefined && rawSimTime >= 0 ? rawSimTime : undefined;
  const episodeId = source === undefined ? undefined : text(own(source, "episodeId", "episode_id"), 256);
  const sequence = source === undefined ? undefined : nonNegativeInteger(source.sequence);
  const cameraId = source === undefined ? undefined : text(own(source, "cameraId", "camera_id", "frame"), 256);
  const range = kind === "depth" && source !== undefined ? record(source.depthRangeM) : undefined;
  const near = finite(range?.near), far = finite(range?.far), method = text(range?.method, 128);
  const depthRangeM = near !== undefined && far !== undefined && near >= 0 && far > near
    ? { near, far, ...(method === undefined ? {} : { method }) } : undefined;
  return Object.freeze({
    kind,
    url,
    mediaType,
    ...(capturedAtMs === undefined ? {} : { capturedAtMs }),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(simTimeS === undefined ? {} : { simTimeS }),
    ...(episodeId === undefined ? {} : { episodeId }),
    ...(sequence === undefined ? {} : { sequence }),
    ...(cameraId === undefined ? {} : { cameraId }),
    ...(depthRangeM === undefined ? {} : { depthRangeM }),
  });
}

function normalizeMedia(state: Record<string, unknown>): readonly RobotMediaSource[] {
  const output: RobotMediaSource[] = [];
  const seen = new Set<string>();
  const add = (kind: RobotMediaKind, candidate: unknown): void => {
    const normalized = media(kind, candidate);
    if (normalized === undefined) return;
    const key = `${normalized.kind}\u0000${normalized.url}`;
    if (seen.has(key)) return;
    seen.add(key);
    output.push(normalized);
  };
  const collection = own(state, "media", "mediaRefs", "media_refs");
  if (Array.isArray(collection)) {
    for (const item of collection.slice(0, MAX_COLLECTION)) {
      const entry = record(item);
      const kind = entry === undefined ? undefined : own(entry, "kind", "type");
      if (kind === "rgb" || kind === "depth" || kind === "third-person") add(kind, item);
    }
  } else {
    const entries = record(collection);
    if (entries !== undefined) {
      add("rgb", own(entries, "rgb", "color"));
      add("depth", entries.depth);
      add("third-person", entries["third-person"]);
    }
  }
  add("rgb", own(state, "rgb", "rgbUrl", "rgb_url", "colorImage", "color_image"));
  add("depth", own(state, "depth", "depthUrl", "depth_url", "depthImage", "depth_image"));
  return Object.freeze(output);
}

function jointFrom(name: string, input: unknown): JointTelemetry | undefined {
  if (typeof input === "number") {
    return Number.isFinite(input) ? Object.freeze({ name, position: input }) : undefined;
  }
  const value = record(input);
  if (value === undefined) return undefined;
  const position = finite(own(value, "position", "pos", "angle"));
  if (position === undefined) return undefined;
  const velocity = finite(own(value, "velocity", "vel"));
  const effort = finite(own(value, "effort", "torque"));
  return Object.freeze({
    name,
    position,
    ...(velocity === undefined ? {} : { velocity }),
    ...(effort === undefined ? {} : { effort }),
  });
}

function normalizeJoints(state: Record<string, unknown>): readonly JointTelemetry[] {
  const source = own(state, "joints", "jointStates", "joint_states");
  const output: JointTelemetry[] = [];
  if (Array.isArray(source)) {
    for (const item of source.slice(0, MAX_COLLECTION)) {
      const value = record(item);
      const name = value === undefined ? undefined : text(own(value, "name", "joint"), 256);
      if (name === undefined) continue;
      const normalized = jointFrom(name, value);
      if (normalized !== undefined) output.push(normalized);
    }
  } else {
    const values = record(source);
    if (values !== undefined) {
      for (const [name, value] of Object.entries(values).slice(0, MAX_COLLECTION)) {
        const normalized = jointFrom(name, value);
        if (normalized !== undefined) output.push(normalized);
      }
    }
  }
  return Object.freeze(output.sort((left, right) => left.name.localeCompare(right.name)));
}

function normalizePose(state: Record<string, unknown>): RobotPose | undefined {
  const source = record(own(state, "pose", "robotPose", "robot_pose"));
  if (source === undefined) return undefined;
  const position = record(source.position) ?? source;
  const orientation = record(source.orientation) ?? source;
  const x = finite(position.x);
  const y = finite(position.y);
  if (x === undefined || y === undefined) return undefined;
  const frame = text(own(source, "frame", "frameId", "frame_id"), 256);
  const z = finite(position.z);
  const yaw = finite(own(source, "yaw", "theta"));
  const qx = finite(orientation.qx ?? orientation.x);
  const qy = finite(orientation.qy ?? orientation.y);
  const qz = finite(orientation.qz ?? orientation.z);
  const qw = finite(orientation.qw ?? orientation.w);
  return Object.freeze({
    x,
    y,
    ...(frame === undefined ? {} : { frame }),
    ...(z === undefined ? {} : { z }),
    ...(yaw === undefined ? {} : { yaw }),
    ...(qx === undefined ? {} : { qx }),
    ...(qy === undefined ? {} : { qy }),
    ...(qz === undefined ? {} : { qz }),
    ...(qw === undefined ? {} : { qw }),
  });
}

/**
 * Project the platform-owned model reference. A model the Host cannot serve as
 * a same-origin, root-relative URL is dropped rather than rendered from an
 * arbitrary remote origin.
 */
function normalizeModel(state: Record<string, unknown>): RobotModelRef | undefined {
  const source = record(own(state, "model", "robotModel", "robot_model"));
  if (source === undefined) return undefined;
  const url = own(source, "url", "entryUrl", "entry_url");
  if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return undefined;
  if (!isSafeMediaUrl(url)) return undefined;
  const format = own(source, "format", "kind");
  if (format !== undefined && format !== "urdf") return undefined;
  const revision = text(own(source, "revision", "rev"), 128);
  const rawScale = finite(source.scale);
  const scale = rawScale !== undefined && rawScale > 0 && rawScale <= 1_000 ? rawScale : undefined;
  const rawHeight = finite(own(source, "rootHeightM", "root_height_m"));
  const rootHeightM = rawHeight !== undefined && Math.abs(rawHeight) <= 100 ? rawHeight : undefined;
  const rawUp = text(own(source, "upAxis", "up_axis"), 8);
  const upAxis = rawUp === "z" || rawUp === "y" ? rawUp : undefined;
  return Object.freeze({
    format: "urdf" as const,
    ...(source.localView === true ? { localView: true as const } : {}),
    url,
    ...(revision === undefined ? {} : { revision }),
    ...(scale === undefined ? {} : { scale }),
    ...(rootHeightM === undefined ? {} : { rootHeightM }),
    ...(upAxis === undefined ? {} : { upAxis }),
  });
}

/** Bulk geometry is admitted only as an exactly-sized opaque media reference. */
function normalizePointCloud(
  state: Record<string, unknown>,
  fallbackTime: number,
): PointCloudSource | undefined {
  const source = record(own(state, "pointCloud", "point_cloud"));
  if (source === undefined) return undefined;
  const url = own(source, "url", "href", "mediaUrl", "media_url");
  if (!isSafeMediaUrl(url)) return undefined;
  const pointCount = nonNegativeInteger(own(source, "pointCount", "point_count"));
  if (pointCount === undefined || pointCount === 0 || pointCount > MAX_POINT_COUNT) return undefined;
  const mediaType = text(own(source, "mediaType", "media_type"), 128);
  if (mediaType === undefined) return undefined;
  const rawColor = own(source, "hasColor", "has_color");
  const frame = text(own(source, "frame", "frameId", "frame_id"), 256);
  const capturedAtMs = nonNegativeInteger(own(source, "capturedAtMs", "captured_at_ms"))
    ?? fallbackTime;
  const stride = nonNegativeInteger(source.stride);
  const intrinsics = record(source.intrinsics);
  const cameraPose = record(source.cameraPose);
  const position = record(cameraPose?.position);
  const orientation = record(cameraPose?.orientation);
  const cameraFrame = text(cameraPose?.frame, 256);
  const usableIntrinsics = intrinsics !== undefined
    && [intrinsics.fx, intrinsics.fy, intrinsics.cx, intrinsics.cy, intrinsics.width, intrinsics.height].every((value) => finite(value) !== undefined)
    && Number(intrinsics.fx) > 0 && Number(intrinsics.fy) > 0 && Number(intrinsics.width) > 0 && Number(intrinsics.height) > 0;
  const usableCameraPose = position !== undefined && orientation !== undefined && cameraFrame !== undefined
    && cameraPose?.convention === "ros-optical"
    && [position.x, position.y, position.z, orientation.x, orientation.y, orientation.z, orientation.w].every((value) => finite(value) !== undefined)
    && Math.hypot(Number(orientation.x), Number(orientation.y), Number(orientation.z), Number(orientation.w)) > 1e-6;
  return Object.freeze({
    url,
    mediaType,
    pointCount,
    hasColor: rawColor === true,
    capturedAtMs,
    ...(frame === undefined ? {} : { frame }),
    ...(stride === undefined || stride === 0 ? {} : { stride }),
    ...(usableIntrinsics ? { intrinsics: Object.freeze({
      fx: Number(intrinsics.fx), fy: Number(intrinsics.fy), cx: Number(intrinsics.cx), cy: Number(intrinsics.cy),
      width: Number(intrinsics.width), height: Number(intrinsics.height),
    }) } : {}),
    ...(usableCameraPose ? { cameraPose: Object.freeze({ frame: cameraFrame,
      convention: "ros-optical" as const,
      position: Object.freeze({ x: Number(position.x), y: Number(position.y), z: Number(position.z) }),
      orientation: Object.freeze({ x: Number(orientation.x), y: Number(orientation.y), z: Number(orientation.z), w: Number(orientation.w) }),
    }) } : {}),
  });
}

function spatialAnchor(input: unknown, index: number): SpatialAnchorView | undefined {
  const value = record(input);
  if (value === undefined) return undefined;
  const position = record(value.position) ?? value;
  const x = finite(position.x);
  const y = finite(position.y);
  const z = finite(position.z);
  if (x === undefined || y === undefined || z === undefined) return undefined;
  const rawId = own(value, "id", "anchorId", "anchor_id", "trackId", "track_id");
  const id = typeof rawId === "number" && Number.isFinite(rawId)
    ? String(rawId)
    : text(rawId, 128) ?? `anchor-${index}`;
  const label = text(own(value, "label", "name", "entity"), 256) ?? id;
  const frame = text(own(value, "frame", "frameId", "frame_id"), 256);
  const category = text(value.category, 64);
  const status = text(value.status, 64);
  const rawConfidence = finite(value.confidence);
  const confidence = rawConfidence !== undefined && rawConfidence >= 0 && rawConfidence <= 1
    ? rawConfidence
    : undefined;
  // Spatial memory timestamps are frequently unix seconds; accept both.
  const rawObserved = finite(own(value, "observedAtMs", "observed_at_ms", "timestampMs", "timestamp_ms", "timestamp"));
  const observedAtMs = rawObserved === undefined || rawObserved < 0
    ? undefined
    : Math.round(rawObserved < 1e11 ? rawObserved * 1_000 : rawObserved);
  const summary = text(own(value, "summary", "snapshotText", "snapshot_text"), 1_000);
  return Object.freeze({
    id,
    label,
    x,
    y,
    z,
    ...(frame === undefined ? {} : { frame }),
    ...(category === undefined ? {} : { category }),
    ...(status === undefined ? {} : { status }),
    ...(confidence === undefined ? {} : { confidence }),
    ...(observedAtMs === undefined ? {} : { observedAtMs }),
    ...(summary === undefined ? {} : { summary }),
  });
}

function spatialAnchorContainer(state: Record<string, unknown>): unknown {
  const direct = own(state, "spatialAnchors", "spatial_anchors");
  if (direct !== undefined) return direct;
  // The transitional Python/Protocol v2 path publishes the spatial memory
  // projection as `_spatial.objects` on the blackboard.
  for (const container of [state, record(state.blackboard) ?? {}]) {
    const spatial = record(own(container, "_spatial", "spatial"));
    if (spatial !== undefined && spatial.objects !== undefined) return spatial.objects;
  }
  return undefined;
}

function normalizeSpatialAnchors(state: Record<string, unknown>): readonly SpatialAnchorView[] {
  const source = spatialAnchorContainer(state);
  if (!Array.isArray(source)) return Object.freeze([]);
  const output: SpatialAnchorView[] = [];
  const seen = new Set<string>();
  for (const [index, item] of source.slice(0, MAX_SPATIAL_ANCHORS).entries()) {
    const anchor = spatialAnchor(item, index);
    if (anchor === undefined || seen.has(anchor.id)) continue;
    seen.add(anchor.id);
    output.push(anchor);
  }
  return Object.freeze(output);
}

function topic(name: string, input: unknown): RosTopicHealth | undefined {
  const value = record(input);
  if (value === undefined) {
    return typeof input === "string" && TOPIC_STATES.has(input as RosTopicStatus)
      ? Object.freeze({ name, status: input as RosTopicStatus })
      : undefined;
  }
  const rawStatus = text(own(value, "status", "state"), 64)?.toLowerCase();
  const status = rawStatus !== undefined && TOPIC_STATES.has(rawStatus as RosTopicStatus)
    ? rawStatus as RosTopicStatus
    : "unknown";
  const ageMs = finite(own(value, "ageMs", "age_ms"));
  const rateHz = finite(own(value, "rateHz", "rate_hz", "hz"));
  const lastMessageAtMs = nonNegativeInteger(own(value, "lastMessageAtMs", "last_message_at_ms"));
  const reason = text(value.reason);
  return Object.freeze({
    name,
    status,
    ...(ageMs === undefined ? {} : { ageMs }),
    ...(rateHz === undefined ? {} : { rateHz }),
    ...(lastMessageAtMs === undefined ? {} : { lastMessageAtMs }),
    ...(reason === undefined ? {} : { reason }),
  });
}

function normalizeTopics(state: Record<string, unknown>): readonly RosTopicHealth[] {
  const source = own(state, "rosTopics", "ros_topics", "topicHealth", "topic_health");
  const output: RosTopicHealth[] = [];
  if (Array.isArray(source)) {
    for (const item of source.slice(0, MAX_COLLECTION)) {
      const value = record(item);
      const name = value === undefined ? undefined : text(own(value, "name", "topic"), 512);
      if (name === undefined) continue;
      const normalized = topic(name, value);
      if (normalized !== undefined) output.push(normalized);
    }
  } else {
    const values = record(source);
    if (values !== undefined) {
      for (const [name, value] of Object.entries(values).slice(0, MAX_COLLECTION)) {
        const normalized = topic(name, value);
        if (normalized !== undefined) output.push(normalized);
      }
    }
  }
  return Object.freeze(output.sort((left, right) => left.name.localeCompare(right.name)));
}

function boundedJson(value: JsonValue, depth = 0, budget = { remaining: 2_000 }): JsonValue {
  if (budget.remaining-- <= 0 || depth > 8) return null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_COLLECTION).map((item) => boundedJson(item, depth + 1, budget));
  }
  const output: JsonObject = {};
  for (const [key, item] of Object.entries(value).slice(0, MAX_COLLECTION)) {
    output[key] = boundedJson(item, depth + 1, budget);
  }
  return output;
}

function lock(resource: string, input: unknown): ResourceLockView | undefined {
  const value = record(input);
  if (value === undefined) {
    const holderCommandId = text(input, 512);
    return holderCommandId === undefined ? undefined : Object.freeze({ resource, holderCommandId });
  }
  const holderCommandId = text(own(value, "holderCommandId", "holder_command_id", "commandId", "command_id"), 512);
  const priorityTier = text(own(value, "priorityTier", "priority_tier"), 128);
  const acquiredAtMs = nonNegativeInteger(own(value, "acquiredAtMs", "acquired_at_ms"));
  const preemptible = typeof value.preemptible === "boolean" ? value.preemptible : undefined;
  return Object.freeze({
    resource,
    ...(holderCommandId === undefined ? {} : { holderCommandId }),
    ...(priorityTier === undefined ? {} : { priorityTier }),
    ...(acquiredAtMs === undefined ? {} : { acquiredAtMs }),
    ...(preemptible === undefined ? {} : { preemptible }),
  });
}

function normalizeLocks(state: Record<string, unknown>): readonly ResourceLockView[] {
  const source = own(state, "resourceLocks", "resource_locks", "locks");
  const output: ResourceLockView[] = [];
  if (Array.isArray(source)) {
    for (const item of source.slice(0, MAX_COLLECTION)) {
      const value = record(item);
      const resource = value === undefined ? undefined : text(own(value, "resource", "name"), 256);
      if (resource === undefined) continue;
      const normalized = lock(resource, value);
      if (normalized !== undefined) output.push(normalized);
    }
  } else {
    const values = record(source);
    if (values !== undefined) {
      for (const [resource, value] of Object.entries(values).slice(0, MAX_COLLECTION)) {
        const normalized = lock(resource, value);
        if (normalized !== undefined) output.push(normalized);
      }
    }
  }
  return Object.freeze(output.sort((left, right) => left.resource.localeCompare(right.resource)));
}

function normalizeSafety(state: Record<string, unknown>): SafetyStateView | undefined {
  const source = record(own(state, "safety", "safetyState", "safety_state"));
  const rawState = typeof own(state, "safetyState", "safety_state") === "string"
    ? own(state, "safetyState", "safety_state")
    : source === undefined
      ? undefined
      : own(source, "state", "status");
  if (typeof rawState !== "string" || !SAFETY_STATES.has(rawState as SafetyState)) return undefined;
  const reason = source === undefined ? undefined : text(source.reason);
  const updatedAtMs = source === undefined
    ? undefined
    : nonNegativeInteger(own(source, "updatedAtMs", "updated_at_ms"));
  const rawIntentKernelStatus = source === undefined
    ? undefined
    : text(own(
        source,
        "intentKernelStatus",
        "intent_kernel_status",
        "kernelStatus",
        "kernel_status",
      ), 64);
  const intentKernelStatus = rawIntentKernelStatus === "unimplemented"
    || rawIntentKernelStatus === "ready"
    ? rawIntentKernelStatus
    : rawIntentKernelStatus === undefined ? undefined : "unknown";
  const hrHeartbeatAgeMs = source === undefined
    ? undefined
    : nonNegativeInteger(own(
        source,
        "hrHeartbeatAgeMs",
        "hr_heartbeat_age_ms",
        "hrEvidenceAgeMs",
        "hr_evidence_age_ms",
      ));
  const hrLivenessTimeoutMs = source === undefined
    ? undefined
    : nonNegativeInteger(own(source, "hrLivenessTimeoutMs", "hr_liveness_timeout_ms"));
  const rawProbe = source === undefined
    ? undefined
    : own(source, "hrProbeInFlight", "hr_probe_in_flight");
  const hrProbeInFlight = typeof rawProbe === "boolean" ? rawProbe : undefined;
  const rawCanary = source === undefined
    ? undefined
    : own(source, "bootSafetyCanaryCompleted", "boot_safety_canary_completed");
  const bootSafetyCanaryCompleted = typeof rawCanary === "boolean" ? rawCanary : undefined;
  return Object.freeze({
    state: rawState as SafetyState,
    ...(reason === undefined ? {} : { reason }),
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
    ...(intentKernelStatus === undefined ? {} : { intentKernelStatus }),
    ...(hrHeartbeatAgeMs === undefined ? {} : { hrHeartbeatAgeMs }),
    ...(hrLivenessTimeoutMs === undefined ? {} : { hrLivenessTimeoutMs }),
    ...(hrProbeInFlight === undefined ? {} : { hrProbeInFlight }),
    ...(bootSafetyCanaryCompleted === undefined ? {} : { bootSafetyCanaryCompleted }),
  });
}

function agentKind(pluginId: string, explicit: unknown): AgentLifecycleKind {
  if (explicit === "mission" || explicit === "high-reflex") return explicit;
  if (pluginId === "mission-agent" || pluginId.includes("mission")) return "mission";
  if (pluginId.startsWith("hr-") || pluginId.includes("navigation")) return "high-reflex";
  return "unknown";
}

function agent(pluginId: string, input: unknown): AgentLifecycleView | undefined {
  const value = record(input);
  if (value === undefined) {
    const status = text(input, 128);
    return status === undefined
      ? undefined
      : Object.freeze({ pluginId, kind: agentKind(pluginId, undefined), status });
  }
  const status = text(own(value, "status", "state", "phase"), 128);
  if (status === undefined) return undefined;
  const runId = text(own(value, "runId", "run_id"), 512);
  const updatedAtMs = nonNegativeInteger(own(value, "updatedAtMs", "updated_at_ms"));
  const summary = text(own(value, "summary", "reason", "message"));
  return Object.freeze({
    pluginId,
    kind: agentKind(pluginId, own(value, "kind", "tier")),
    status,
    ...(runId === undefined ? {} : { runId }),
    ...(updatedAtMs === undefined ? {} : { updatedAtMs }),
    ...(summary === undefined ? {} : { summary }),
  });
}

function normalizeAgents(state: Record<string, unknown>): readonly AgentLifecycleView[] {
  const source = own(state, "agentStatuses", "agent_statuses", "agents");
  const output: AgentLifecycleView[] = [];
  if (Array.isArray(source)) {
    for (const item of source.slice(0, MAX_COLLECTION)) {
      const value = record(item);
      const pluginId = value === undefined ? undefined : text(own(value, "pluginId", "plugin_id", "id"), 256);
      if (pluginId === undefined) continue;
      const normalized = agent(pluginId, value);
      if (normalized !== undefined) output.push(normalized);
    }
  } else {
    const values = record(source);
    if (values !== undefined) {
      for (const [pluginId, value] of Object.entries(values).slice(0, MAX_COLLECTION)) {
        const normalized = agent(pluginId, value);
        if (normalized !== undefined) output.push(normalized);
      }
    }
  }
  return Object.freeze(output.sort((left, right) => left.pluginId.localeCompare(right.pluginId)));
}

function invocation(input: unknown): InvocationView | undefined {
  const value = record(input);
  if (value === undefined) return undefined;
  const commandId = text(own(value, "commandId", "command_id"), 512);
  const runId = text(own(value, "runId", "run_id"), 512);
  const status = text(own(value, "status", "state", "phase"), 128);
  if (commandId === undefined || runId === undefined || status === undefined) return undefined;
  const toolName = text(own(value, "toolName", "tool_name"), 256);
  const sourceAgentId = text(own(value, "sourceAgentId", "source_agent_id"), 256);
  const startedAtMs = nonNegativeInteger(own(value, "startedAtMs", "started_at_ms"));
  const completedAtMs = nonNegativeInteger(own(value, "completedAtMs", "completed_at_ms"));
  const reason = text(value.reason);
  return Object.freeze({
    commandId,
    runId,
    status,
    ...(toolName === undefined ? {} : { toolName }),
    ...(sourceAgentId === undefined ? {} : { sourceAgentId }),
    ...(startedAtMs === undefined ? {} : { startedAtMs }),
    ...(completedAtMs === undefined ? {} : { completedAtMs }),
    ...(reason === undefined ? {} : { reason }),
  });
}

function normalizeInvocations(state: Record<string, unknown>): {
  current?: InvocationView;
  history: readonly InvocationView[];
  available: boolean;
} {
  const source = own(state, "invocations", "invocationHistory", "invocation_history");
  const sourceRecord = record(source);
  const current = invocation(
    sourceRecord === undefined
      ? own(state, "currentInvocation", "current_invocation")
      : own(sourceRecord, "current", "active"),
  );
  const rawHistory = Array.isArray(source)
    ? source
    : sourceRecord === undefined
      ? own(state, "invocationHistory", "invocation_history")
      : own(sourceRecord, "history", "recent");
  const history = Array.isArray(rawHistory)
    ? rawHistory.slice(-MAX_INVOCATION_HISTORY).map(invocation).filter((value): value is InvocationView => value !== undefined)
    : [];
  return {
    ...(current === undefined ? {} : { current }),
    history: Object.freeze(history),
    available: source !== undefined || current !== undefined,
  };
}

function normalizeProgress(input: RobotTelemetryPortSnapshot["lastProgress"]): ToolProgressView | undefined {
  if (input === undefined) return undefined;
  return Object.freeze({
    commandId: input.commandId,
    runId: input.runId,
    sequence: input.sequence,
    timestampMs: input.timestampMs,
    ...(input.progress === undefined ? {} : { progress: input.progress }),
    ...(input.message === undefined ? {} : { message: input.message }),
    ...(input.data === undefined ? {} : { data: boundedJson(input.data) }),
  });
}

/** Project an extensible adapter state into the stable, bounded Robot View ABI. */
export function normalizeTelemetrySnapshot(input: RobotTelemetryPortSnapshot): RobotViewSnapshot {
  const state = input.state as Record<string, unknown>;
  const mediaSources = normalizeMedia(state);
  const joints = normalizeJoints(state);
  const pose = normalizePose(state);
  const simulatorStreams = own(state, "simulatorStreams", "simulator_streams");
  // Arena retains topicHealth as a transitional Safeguard health input. It is
  // not DDS/ROS evidence. Only explicit ROS fields may coexist with direct
  // simulator streams; legacy ROS producers keep their existing fallback.
  const rosSource = simulatorStreams === undefined ? state
    : { rosTopics: own(state, "rosTopics", "ros_topics") };
  const rosTopics = normalizeTopics(rosSource);
  const rawBlackboard = record(state.blackboard) as JsonObject | undefined;
  const blackboard = rawBlackboard === undefined
    ? undefined
    : boundedJson(rawBlackboard) as JsonObject;
  const resourceLocks = normalizeLocks(state);
  const safety = normalizeSafety(state);
  const agents = normalizeAgents(state);
  const invocations = normalizeInvocations(state);
  const lastProgress = normalizeProgress(input.lastProgress);
  const model = normalizeModel(state);
  const pointCloud = normalizePointCloud(state, input.capturedAtMs);
  const pointCloudUnavailableReason = pointCloud !== undefined
    ? undefined
    : text(own(state, "pointCloudUnavailableReason", "point_cloud_unavailable_reason"), 512);
  const spatialAnchors = normalizeSpatialAnchors(state);
  return Object.freeze({
    robotId: input.robotId,
    revision: input.revision,
    capturedAtMs: input.capturedAtMs,
    observedAtMs: input.observedAtMs,
    synchronized: input.synchronized,
    media: mediaSources,
    ...(simulatorStreams === undefined ? {} : {
      simulatorStreams: normalizeTopics({ rosTopics: simulatorStreams }),
    }),
    joints,
    ...(pose === undefined ? {} : { pose }),
    rosTopics,
    ...(blackboard === undefined ? {} : { blackboard }),
    resourceLocks,
    ...(safety === undefined ? {} : { safety }),
    agents,
    ...(invocations.current === undefined ? {} : { currentInvocation: invocations.current }),
    invocationHistory: invocations.history,
    ...(lastProgress === undefined ? {} : { lastProgress }),
    ...(model === undefined ? {} : { model }),
    ...(pointCloud === undefined ? {} : { pointCloud }),
    ...(pointCloudUnavailableReason === undefined ? {} : { pointCloudUnavailableReason }),
    spatialAnchors,
    availability: Object.freeze({
      media: own(state, "media", "mediaRefs", "media_refs", "rgb", "rgbUrl", "rgb_url", "depth", "depthUrl", "depth_url") !== undefined,
      joints: own(state, "joints", "jointStates", "joint_states") !== undefined,
      pose: own(state, "pose", "robotPose", "robot_pose") !== undefined,
      rosTopics: own(rosSource, "rosTopics", "ros_topics", "topicHealth", "topic_health") !== undefined,
      blackboard: Object.hasOwn(state, "blackboard"),
      resourceLocks: own(state, "resourceLocks", "resource_locks", "locks") !== undefined,
      safety: own(state, "safety", "safetyState", "safety_state") !== undefined,
      agents: own(state, "agentStatuses", "agent_statuses", "agents") !== undefined,
      invocations: invocations.available,
      model: model !== undefined,
      pointCloud: pointCloud !== undefined
        || own(state, "pointCloud", "point_cloud", "pointCloudUnavailableReason", "point_cloud_unavailable_reason") !== undefined,
      spatialAnchors: spatialAnchorContainer(state) !== undefined,
    }),
  });
}
