import type { JsonObject } from "@clawspine/core";
import type { ManipulationExecutionReceipt, ManipulationPolicyProvenance, ManipulationPose } from "@clawspine/hr-manipulation";

export const ARENA_PROTOCOL = "clawspine.vla-episode.v1" as const;
export const ARENA_DRAIN_PROTOCOL = "clawspine.vla-physical-drain.v1" as const;
export const ARENA_RESOURCES = Object.freeze(["chassis", "arms", "hands"] as const);
export const ARENA_OWNER_HEARTBEAT_TIMEOUT_MS = 1_000;

/** Per-producer epoch, calibrated against this same host's monotonic clock. */
export interface ArenaClockIdentity {
  readonly kind: "linux-monotonic";
  readonly clockId: string;
}
export interface ArenaCaptureClock extends ArenaClockIdentity {
  readonly capturedMonotonicMs: number;
}
export interface ArenaDescriptionClock extends ArenaClockIdentity {
  readonly nowMonotonicMs: number;
}

export interface ArenaEpisodeIdentity {
  readonly robotId: string;
  readonly ownerId: string;
  readonly runId: string;
  readonly sourceSessionId: string;
  readonly episodeId: string;
  readonly physicalInvocationId: string;
}
export interface ArenaGoal {
  readonly taskId: string;
  readonly objectId: string;
  readonly sourceId: string;
  readonly destinationId: string;
}
/** Only an authenticated host may mint admission; never deserialize model identity/policy. */
export interface ArenaAdmission {
  readonly identity: ArenaEpisodeIdentity;
  readonly goal: ArenaGoal;
  readonly policy: ManipulationPolicyProvenance;
  readonly coreReservationId: string;
  readonly deadlineMs: number;
  readonly maxDurationMs: number;
  readonly maxSimSteps: number;
  readonly maxPolicyQueries: number;
}
interface ArenaControlIdentity {
  readonly protocol: typeof ARENA_PROTOCOL;
  readonly identity: ArenaEpisodeIdentity;
  readonly sequence: number;
}
export type ArenaControl = ArenaControlIdentity & (
  | { readonly command: "cancel"; readonly reason: string }
  | { readonly command: "heartbeat" | "status"; readonly reason?: never }
);
export interface ArenaEpisodeStatus {
  readonly identity: ArenaEpisodeIdentity;
  readonly state: "active" | "stopping" | "completed" | "cancelled" | "failed";
  readonly reason?: string;
}
export interface ArenaPhysicalDrain {
  readonly protocol: typeof ARENA_DRAIN_PROTOCOL;
  readonly identity: ArenaEpisodeIdentity;
  readonly outcome: "completed" | "cancelled" | "failed";
  /** Measured whole-body stop, not merely a cancellation request or empty chunk queue. */
  readonly controllerQuiescent: boolean;
  readonly capturedAtMs: number;
}
export interface ArenaFrame {
  readonly kind: "rgb" | "depth" | "third_person";
  readonly sequence: number;
  readonly capturedAtMs: number;
  readonly clock: ArenaCaptureClock;
  readonly width: number;
  readonly height: number;
  readonly encoding: "png" | "rgb8" | "rgba8" | "32FC1" | "16UC1";
  readonly frame: string;
  readonly bytes: Uint8Array;
  readonly simTimeS?: number;
  readonly episodeId?: string;
  readonly intrinsics?: JsonObject;
  readonly cameraPose?: JsonObject;
  readonly eye?: "left" | "right";
  readonly sensorId?: string;
  readonly resolution?: "half" | "full";
  readonly stereoBaselineM?: number;
  readonly fov?: JsonObject;
  readonly sampling?: string;
  readonly depthSource?: string;
}
export interface ArenaSnapshot {
  readonly robotId: string;
  readonly sequence: number;
  readonly capturedAtMs: number;
  readonly clock: ArenaCaptureClock;
  readonly simTimeS: number;
  readonly pose: ManipulationPose;
  /** Actual articulation names/measurements, never projected into a 29-joint shadow. */
  readonly joints: Readonly<Record<string, Readonly<{ position: number; velocity: number; effort?: number }>>>;
  readonly objects: Readonly<Record<string, ManipulationPose>>;
  readonly streams: readonly Readonly<{ name: string; ageMs: number; maxAgeMs: number; healthy: boolean }>[];
  readonly episode: ArenaEpisodeStatus | null;
}
export interface ArenaBackendDescription {
  readonly protocol: typeof ARENA_PROTOCOL;
  readonly robotId: string;
  readonly clock: ArenaDescriptionClock;
  readonly embodiment: string;
  readonly jointNames: readonly string[];
  readonly policy: ManipulationPolicyProvenance;
  readonly goals: readonly ArenaGoal[];
  readonly cameraKinds: readonly ("rgb" | "depth" | "third_person")[];
  /** Pinned authored scene references, explicitly distinct from detector/completion evidence. */
  readonly sceneCatalog?: JsonObject;
}
/**
 * Control uses an authenticated, bounded local
 * channel; bulk measured frames use a separate bounded channel. No reset,
 * policy override, joint target, action chunk or model-authored witness API.
 */
export interface ArenaBackendPort {
  connect(signal: AbortSignal): Promise<ArenaBackendDescription>;
  describe(): Readonly<ArenaBackendDescription>;
  observe(signal: AbortSignal): Promise<ArenaSnapshot>;
  readFrame(kind: "rgb" | "depth" | "third_person", signal: AbortSignal): Promise<ArenaFrame>;
  admit(admission: ArenaAdmission, signal: AbortSignal): Promise<ArenaEpisodeStatus>;
  control(message: ArenaControl): Promise<ArenaEpisodeStatus>;
  /** Must stay independent of inference and resolve only after physical stop. */
  drain(identity: ArenaEpisodeIdentity): Promise<ArenaPhysicalDrain>;
  /** Host-only second phase, AFTER the Core owner independently observes release. */
  acknowledgeCoreRelease(identity: ArenaEpisodeIdentity,
    options: Readonly<{ signal: AbortSignal; deadlineMs: number }>): Promise<ManipulationExecutionReceipt>;
  subscribeTelemetry(listener: (snapshot: ArenaSnapshot) => void): () => void;
  close(): Promise<void>;
}

export function drainJson(drain: ArenaPhysicalDrain): JsonObject {
  return structuredClone(drain) as unknown as JsonObject;
}
