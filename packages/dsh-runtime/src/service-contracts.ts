import type {
  ExecutionResult,
  JsonObject,
  JsonValue,
  MissionRecord,
  Principal,
  RobotEvent,
} from "@clawspine/core";

/** Shared, provider-neutral live telemetry projection for Robot View hosts. */
export interface ClawSpineToolProgressSnapshot {
  readonly commandId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly progress?: number;
  readonly message?: string;
  readonly data?: JsonValue;
}

export interface ClawSpineTelemetrySnapshot {
  readonly robotId: string;
  readonly revision: number;
  readonly state: JsonObject;
  readonly capturedAtMs: number;
  readonly observedAtMs: number;
  readonly synchronized: boolean;
  readonly lastProgress?: ClawSpineToolProgressSnapshot;
}

/** One structural service name may have a remote or in-process provider. */
export interface ClawSpineTelemetryPort {
  getSnapshot(robotId: string): ClawSpineTelemetrySnapshot | undefined;
  listRobotIds(): readonly string[];
  subscribe(listener: (snapshot: ClawSpineTelemetrySnapshot) => void): () => void;
}

interface RobotMediaIdentity {
  readonly robotId: string;
  readonly kind: string;
  readonly mediaType: string;
  readonly ttlMs?: number;
}

export type PublishRobotMediaInput = RobotMediaIdentity & (
  | {
    readonly data: Uint8Array;
    readonly bytes?: never;
    readonly read?: never;
  }
  | {
    readonly data?: never;
    readonly bytes: number;
    readonly read: (signal: AbortSignal) => Uint8Array | Promise<Uint8Array>;
  }
);

/** Safe JSON projection: no Attachment id, storage path, or inline body. */
export interface PublishedRobotMedia {
  readonly url: string;
  readonly mediaType: string;
  readonly bytes: number;
  readonly expiresAtMs: number;
}

export interface RobotMediaProvider {
  publish(input: PublishRobotMediaInput): PublishedRobotMedia;
  /**
   * Extend one still-live URL owned by this provider without copying its body.
   * Expired, revoked, and foreign URLs are never resurrected.
   */
  renew(url: string, ttlMs?: number): PublishedRobotMedia | undefined;
  revoke(url: string): boolean;
  dispose(): void;
}

/**
 * Fixed-layout bulk point geometry: `pointCount * 12` bytes of little-endian
 * XYZ float32 followed by `pointCount * 3` bytes of RGB uint8 when coloured.
 * A private vendor type keeps a browser from ever treating the body as a
 * document, and the accompanying JSON stays the only description of its layout.
 */
export const POINT_CLOUD_MEDIA_TYPE = "application/vnd.clawspine.pointcloud";

/** Host-only seam. Installed Cordis providers form the trust boundary. */
export interface ClawSpineMediaHost {
  registerProvider(providerId: string): RobotMediaProvider;
}

/**
 * One platform-owned static kinematic model directory. Unlike live media this
 * is immutable robot description data, so it is addressed by provider id and
 * relative path rather than a rotating token.
 */
export interface RegisterRobotModelInput {
  readonly providerId: string;
  /** Absolute directory bounding every servable path, symlinks included. */
  readonly rootDir: string;
  /** Entry document relative to `rootDir`, e.g. `g1.urdf`. */
  readonly entryFile: string;
}

/** Safe JSON projection: no filesystem path ever reaches a client. */
export interface RegisteredRobotModel {
  readonly entryUrl: string;
  readonly revision: string;
  dispose(): void;
}

/** Host-only seam mirroring {@link ClawSpineMediaHost} for model geometry. */
export interface ClawSpineRobotModelHost {
  registerProvider(input: RegisterRobotModelInput): Promise<RegisteredRobotModel>;
}

/** Optional in-process request ingress; implementations remain domain packages. */
export interface ClawSpineDomainToolsPort {
  handlesEvent(type: string): boolean;
  targetForEvent(type: string): string | undefined;
  dispatchRobotEvent(robotId: string, event: RobotEvent, signal?: AbortSignal): Promise<RobotEvent>;
  /**
   * Optional narrow ingress implemented by the in-process domain provider.
   * Consumers must fail closed when it is absent; remote/event-only providers
   * are not silently upgraded into Mission authorities.
   */
  submitMission?(
    request: ClawSpineMissionSubmission,
    signal?: AbortSignal,
  ): Promise<ClawSpineMissionSubmissionResult>;
}

/** Trusted host-side request. Robot and principal identity are never model arguments. */
export interface ClawSpineMissionSubmission {
  readonly robotId: string;
  readonly commandId: string;
  readonly runId: string;
  readonly args: JsonObject;
  readonly deadlineMs: number;
  readonly principal: Principal;
  readonly sourceAgentId: string;
  readonly sourceSessionId: string;
  readonly expectedRevision: number;
}

export interface ClawSpineMissionSubmissionResult {
  readonly execution: ExecutionResult;
  readonly mission?: MissionRecord;
  readonly replayed?: boolean;
}
