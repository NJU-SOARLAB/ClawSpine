import type { JsonObject, JsonValue, SafetyState } from "@clawspine/core";

export type RobotMediaKind = "rgb" | "depth" | "third-person";

/** A fetchable media reference. Inline data/base64 is intentionally impossible. */
export interface RobotMediaSource {
  readonly kind: RobotMediaKind;
  readonly url: string;
  readonly mediaType: string;
  readonly capturedAtMs?: number;
  readonly width?: number;
  readonly height?: number;
  /** Measured simulator clock; never inferred from the telemetry receipt time. */
  readonly simTimeS?: number;
  readonly episodeId?: string;
  /** Shared render/sample sequence for synchronized first/third-person frames. */
  readonly sequence?: number;
  readonly cameraId?: string;
  /** Actual grayscale display range, not a change to the underlying metric depth. */
  readonly depthRangeM?: { readonly near: number; readonly far: number; readonly method?: string };
}

export interface JointTelemetry {
  readonly name: string;
  readonly position: number;
  readonly velocity?: number;
  readonly effort?: number;
}

export interface RobotPose {
  readonly frame?: string;
  readonly x: number;
  readonly y: number;
  readonly z?: number;
  readonly yaw?: number;
  readonly qx?: number;
  readonly qy?: number;
  readonly qz?: number;
  readonly qw?: number;
}

/**
 * Read-only reference to the platform-owned kinematic model document. The Host
 * never inlines geometry: this is a root-relative URL under the model route,
 * so the same-origin browser fetch is the only transport.
 */
export interface RobotModelRef {
  /** Display the mounted mechanism in its URDF frame when world pose is unavailable. */
  readonly localView?: true;
  readonly format: "urdf";
  readonly url: string;
  /** Opaque provider-owned revision; a client may cache a parsed model by it. */
  readonly revision?: string;
  /** Uniform scale applied to the loaded document. */
  readonly scale?: number;
  /**
   * Height of the model root above the floor plane with every joint at zero.
   * Absent means the platform does not claim a floor-referenced root offset,
   * and the viewer renders the root exactly at the reported pose.
   */
  readonly rootHeightM?: number;
  /** Model-frame axis convention. G1's URDF is Z-up like ROS. */
  readonly upAxis?: "z" | "y";
}

/**
 * Bulk point geometry. Only a short-lived opaque URL crosses the JSON
 * boundary; the body is a fixed-layout binary block sized exactly
 * `pointCount * 12` bytes of XYZ float32, followed by `pointCount * 3` bytes
 * of RGB uint8 when `hasColor` is set.
 */
export interface PointCloudSource {
  readonly url: string;
  readonly mediaType: string;
  readonly pointCount: number;
  readonly hasColor: boolean;
  readonly frame?: string;
  readonly capturedAtMs?: number;
  /** Source sensor decimation stride, reported so the UI never implies density. */
  readonly stride?: number;
  /** Calibration belonging to this depth exposure, not the newest robot pose. */
  readonly intrinsics?: {
    readonly fx: number; readonly fy: number; readonly cx: number; readonly cy: number;
    readonly width: number; readonly height: number;
  };
  readonly cameraPose?: {
    readonly frame: string;
    readonly position: { readonly x: number; readonly y: number; readonly z: number };
    readonly orientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
    readonly convention: "ros-optical";
  };
}

/**
 * One semantic anchor published by a spatial memory module. Deliberately flat
 * and bounded: the Robot View is not a scene graph and stores no embeddings.
 */
export interface SpatialAnchorView {
  readonly id: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly frame?: string;
  readonly category?: string;
  readonly status?: string;
  readonly confidence?: number;
  readonly observedAtMs?: number;
  readonly summary?: string;
}

export type RosTopicStatus = "healthy" | "stale" | "missing" | "error" | "unknown";

export interface RosTopicHealth {
  readonly name: string;
  readonly status: RosTopicStatus;
  readonly ageMs?: number;
  readonly rateHz?: number;
  readonly lastMessageAtMs?: number;
  readonly reason?: string;
}

export interface ResourceLockView {
  readonly resource: string;
  readonly holderCommandId?: string;
  readonly priorityTier?: string;
  readonly acquiredAtMs?: number;
  readonly preemptible?: boolean;
}

export interface SafetyStateView {
  readonly state: SafetyState;
  readonly reason?: string;
  readonly updatedAtMs?: number;
  readonly intentKernelStatus?: "unimplemented" | "ready" | "unknown";
  readonly hrHeartbeatAgeMs?: number;
  readonly hrLivenessTimeoutMs?: number;
  readonly hrProbeInFlight?: boolean;
  readonly bootSafetyCanaryCompleted?: boolean;
}

export type AgentLifecycleKind = "mission" | "high-reflex" | "unknown";

export interface AgentLifecycleView {
  readonly pluginId: string;
  readonly kind: AgentLifecycleKind;
  readonly status: string;
  readonly runId?: string;
  readonly updatedAtMs?: number;
  readonly summary?: string;
}

export interface InvocationView {
  readonly commandId: string;
  readonly runId: string;
  readonly toolName?: string;
  readonly sourceAgentId?: string;
  readonly status: string;
  readonly startedAtMs?: number;
  readonly completedAtMs?: number;
  readonly reason?: string;
}

export interface ToolProgressView {
  readonly commandId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly progress?: number;
  readonly message?: string;
  readonly data?: JsonValue;
}

export interface RobotViewAvailability {
  readonly media: boolean;
  readonly joints: boolean;
  readonly pose: boolean;
  readonly rosTopics: boolean;
  readonly blackboard: boolean;
  readonly resourceLocks: boolean;
  readonly safety: boolean;
  readonly agents: boolean;
  readonly invocations: boolean;
  readonly model: boolean;
  readonly pointCloud: boolean;
  readonly spatialAnchors: boolean;
}

export interface RobotViewSnapshot {
  readonly robotId: string;
  readonly revision: number;
  readonly capturedAtMs: number;
  readonly observedAtMs: number;
  readonly synchronized: boolean;
  readonly media: readonly RobotMediaSource[];
  readonly joints: readonly JointTelemetry[];
  readonly pose?: RobotPose;
  readonly rosTopics: readonly RosTopicHealth[];
  /** Direct simulator streams are not ROS topics and must stay labelled apart. */
  readonly simulatorStreams?: readonly RosTopicHealth[];
  readonly blackboard?: JsonObject;
  readonly resourceLocks: readonly ResourceLockView[];
  readonly safety?: SafetyStateView;
  readonly agents: readonly AgentLifecycleView[];
  readonly currentInvocation?: InvocationView;
  readonly invocationHistory: readonly InvocationView[];
  readonly lastProgress?: ToolProgressView;
  readonly model?: RobotModelRef;
  readonly pointCloud?: PointCloudSource;
  /** Why no cloud is available, when a producer claims to publish one. */
  readonly pointCloudUnavailableReason?: string;
  readonly spatialAnchors: readonly SpatialAnchorView[];
  readonly availability: RobotViewAvailability;
}

export interface RobotViewDirectory {
  readonly cursor: number;
  readonly telemetryAvailable: boolean;
  readonly generatedAtMs: number;
  readonly robots: readonly RobotViewSnapshot[];
  /** Ordinary DSH Sessions, not Supervisor Agents or a source of control authority. */
  readonly nativeSessions?: readonly NativeRobotSessionBinding[];
}

export interface NativeRobotSessionBinding {
  readonly robotId: string;
  readonly sessionId: string;
}

export type AgentWorkspaceStatus = "idle" | "running";

/** Friendly projection of one Supervisor-owned, attached DSH Session. */
export interface AgentWorkspaceEntry {
  readonly robotId: string;
  readonly pluginId: string;
  readonly displayName: string;
  readonly sessionId: string;
  readonly preset: string;
  readonly status: AgentWorkspaceStatus;
  readonly activeRunId?: string;
  readonly interactionMode: "request-response" | "event-driven" | "hybrid";
  readonly priorityTier: string;
  readonly modelRole: string;
  readonly requiredModalities: readonly string[];
  /** Exact read-only tools available to an idle direct Web advisory turn. */
  readonly advisoryTools: readonly string[];
  /** Exact server policy for idle Queue input in the native DSH Chat. */
  readonly idleConversation: "advisory-text-only" | "advisory-read-only" | "operator-command" | "disabled";
  /** Steer may affect tools only while activeRunId is present. */
  readonly steerPolicy: "active-typed-run-only";
}

export interface AgentWorkspaceDirectory {
  readonly cursor: number;
  readonly runtimeAvailable: boolean;
  readonly generatedAtMs: number;
  readonly agents: readonly AgentWorkspaceEntry[];
}

export type ClawSpineLifecycleDomain = "safety" | "navigation" | "maintenance" | "vision" | "mission" | "manipulation";
export type ClawSpineLifecyclePhase = "running" | "succeeded" | "failed";

/** Durable business state reconstructed only from standard Session events. */
export interface ClawSpineLifecycleData {
  readonly domain: ClawSpineLifecycleDomain;
  readonly label: string;
  readonly toolName: string;
  readonly callId: string;
  readonly correlationId?: string;
  readonly outcome?: string;
  readonly phase: ClawSpineLifecyclePhase;
  readonly startedAtMs: number;
  readonly completedAtMs?: number;
  readonly parameters?: JsonObject;
  readonly reason?: string;
}

/** Extend the runtime-owned registry facade, never the preview ABI module. */
declare module "@clawspine/dsh-runtime/compat/ui-client" {
  interface ClawSpineChatNodeDataMap {
    "clawspine-lifecycle": ClawSpineLifecycleData;
  }
}
