import type { JsonObject } from "@clawspine/core";
import type { ArenaClockIdentity, ArenaDescriptionClock, ArenaEpisodeIdentity, ArenaFrame, ArenaSnapshot } from "./backend-port.js";
import type { ManipulationPolicyProvenance } from "@clawspine/hr-manipulation";

export const UNIFIED_PROTOCOL = "clawspine.unified-sim.v1" as const;
export const UNIFIED_DRAIN_PROTOCOL = "clawspine.unified-sim-drain.v1" as const;
export const UNIFIED_RESOURCES = Object.freeze(["chassis", "arms", "hands"] as const);
export type SimSkill = "navigate" | "manipulate" | "whole_body";
export interface WholeBodyRequest {
  readonly upperJointPositions: Record<string, number>;
  readonly velocity: { readonly frame: "body"; readonly vx: number; readonly vy: number; readonly wz: number };
  readonly durationMs: number;
  readonly bodyPosture?: {
    readonly pelvisHeightM?: number;
    readonly torsoOrientationRpy?: { readonly roll: number; readonly pitch: number; readonly yaw: number };
  };
}
export interface LowReflexRequest {
  readonly reflex: { readonly name: string; readonly version?: string; readonly parameters: JsonObject };
  readonly durationMs: number;
}
export type SimSkillRequest = { target: { frame: "world"; x: number; y: number; yaw: number } }
  | { intent: string; objectId?: string; destinationId?: string } | WholeBodyRequest | LowReflexRequest;
export const simSkillToolName = (skill: SimSkill): string => skill === "navigate" ? "execute_navigation" : skill === "manipulate" ? "execute_manipulation" : "execute_whole_body";
/** Controller plugins publish their own provenance; a VLA checkpoint is not required. */
export interface WholeBodyPolicyProvenance {
  readonly provider: string;
  readonly model: string;
  readonly controller: string;
  readonly embodiment: string;
  readonly executionMode: "live" | "test";
  readonly vlaRequired: false;
  readonly checkpointSha256?: string;
}
export interface SimDescription {
  readonly protocol: typeof UNIFIED_PROTOCOL;
  readonly robotId: string;
  readonly embodiment: string;
  readonly jointNames: readonly string[];
  readonly clock: ArenaDescriptionClock;
  readonly policy: ManipulationPolicyProvenance | WholeBodyPolicyProvenance;
  readonly skills: readonly SimSkill[];
  readonly cameraKinds: readonly ArenaFrame["kind"][];
  readonly scene: JsonObject;
  /** Actual controller capability/asset limits, supplied only in opt-in mode. */
  readonly wholeBody?: JsonObject;
}
export interface SimSnapshot extends Omit<ArenaSnapshot, "objects" | "episode"> {
  readonly objects: JsonObject;
  readonly execution: SimExecutionStatus | null;
  readonly bodyPosture?: JsonObject;
  readonly robotContacts?: JsonObject;
}
export interface SimAdmission {
  readonly identity: ArenaEpisodeIdentity;
  readonly coreReservationId: string;
  readonly skill: SimSkill;
  readonly request: SimSkillRequest;
  readonly deadlineMs: number;
  readonly maxDurationMs: number;
  readonly maxSimSteps: number;
  readonly maxPolicyQueries: number;
}
export interface SimExecutionStatus {
  readonly identity: ArenaEpisodeIdentity;
  readonly state: "active" | "stopping" | "stopped" | "failed" | "cancelled";
  readonly reason?: string;
}
export interface SimControl {
  readonly protocol: typeof UNIFIED_PROTOCOL;
  readonly identity: ArenaEpisodeIdentity;
  readonly sequence: number;
  readonly command: "heartbeat" | "status" | "cancel";
  readonly reason?: string;
}
/** Runtime facts only. No benchmark task or goal-success fields belong here. */
export interface SimDrain {
  readonly protocol: typeof UNIFIED_DRAIN_PROTOCOL;
  readonly identity: ArenaEpisodeIdentity;
  readonly controllerQuiescent: boolean;
  readonly outcome: "stopped" | "failed" | "cancelled";
  readonly capturedAtMs: number;
  readonly executionId: string;
  readonly evidenceRef: string;
  readonly measurements: JsonObject;
}
export interface SimExecutionReceipt extends SimDrain {
  readonly resourcesReleased: true;
}
export interface SimBackend {
  connect(signal: AbortSignal): Promise<SimDescription>;
  describe(): SimDescription;
  observe(signal: AbortSignal): Promise<SimSnapshot>;
  readFrame(kind: ArenaFrame["kind"], signal: AbortSignal, options?: SimCameraOptions): Promise<ArenaFrame>;
  execute(admission: SimAdmission, signal: AbortSignal): Promise<SimExecutionStatus>;
  control(control: SimControl): Promise<SimExecutionStatus>;
  drain(identity: ArenaEpisodeIdentity): Promise<SimDrain>;
  acknowledgeCoreRelease(identity: ArenaEpisodeIdentity): Promise<SimExecutionReceipt>;
  close(): Promise<void>;
}
export interface SimCameraOptions { readonly eye?: "left" | "right"; readonly resolution?: "half" | "full" }
export type { ArenaClockIdentity, ArenaEpisodeIdentity, ArenaFrame };

export function parseSkillArguments(skill: SimSkill, args: unknown): { request: SimSkillRequest; maxDurationMs: number } {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("SIM_SKILL_ARGUMENTS_INVALID");
  const value = args as Record<string, unknown>;
  const allowed = skill === "navigate" ? ["target", "maxDurationMs"] : skill === "whole_body"
    ? ["upperJointPositions", "velocity", "bodyPosture", "reflex", "durationMs", "maxDurationMs"] : ["intent", "objectId", "destinationId", "maxDurationMs"];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("SIM_SKILL_AUTHORITY_OR_UNKNOWN_ARGUMENT");
  const budget = value.maxDurationMs ?? 30_000;
  if (!Number.isSafeInteger(budget) || (budget as number) < 1_000 || (budget as number) > 120_000) throw new Error("SIM_SKILL_BUDGET_INVALID");
  if (skill === "whole_body") {
    if (value.reflex !== undefined) {
      const reflex = value.reflex as Record<string, unknown>;
      if (!reflex || typeof reflex !== "object" || Array.isArray(reflex) || typeof reflex.name !== "string" || !reflex.name.trim()
        || (reflex.version !== undefined && (typeof reflex.version !== "string" || !reflex.version))
        || Object.keys(reflex).some(key => !["name", "version", "parameters"].includes(key))
        || !reflex.parameters || typeof reflex.parameters !== "object" || Array.isArray(reflex.parameters)
        || value.upperJointPositions !== undefined || value.velocity !== undefined || value.bodyPosture !== undefined
        || !Number.isSafeInteger(value.durationMs) || (value.durationMs as number) <= 0) throw new Error("SIM_LOW_REFLEX_REQUEST_INVALID");
      return { request: { reflex: { name: reflex.name, ...(reflex.version === undefined ? {} : { version: reflex.version as string }),
        parameters: JSON.parse(JSON.stringify(reflex.parameters)) as JsonObject }, durationMs: value.durationMs as number }, maxDurationMs: budget as number };
    }
    const joints = value.upperJointPositions;
    const velocity = value.velocity as Record<string, unknown> | undefined;
    if (!joints || typeof joints !== "object" || Array.isArray(joints)
      || Object.entries(joints).some(([name, target]) => !name.trim()
        || typeof target !== "number" || !Number.isFinite(target))) throw new Error("SIM_WHOLE_BODY_JOINTS_INVALID");
    if (!velocity || typeof velocity !== "object" || Array.isArray(velocity) || Object.keys(velocity).length !== 4 || velocity.frame !== "body"
      || ![velocity.vx, velocity.vy, velocity.wz].every(item => typeof item === "number" && Number.isFinite(item))) throw new Error("SIM_WHOLE_BODY_VELOCITY_INVALID");
    if (!Number.isSafeInteger(value.durationMs) || (value.durationMs as number) <= 0) throw new Error("SIM_WHOLE_BODY_DURATION_INVALID");
    const bodyPosture = value.bodyPosture;
    if (bodyPosture !== undefined) {
      if (!bodyPosture || typeof bodyPosture !== "object" || Array.isArray(bodyPosture)) throw new Error("SIM_WHOLE_BODY_POSTURE_INVALID");
      const posture = bodyPosture as Record<string, unknown>;
      if (!Object.keys(posture).length || Object.keys(posture).some(key => !["pelvisHeightM", "torsoOrientationRpy"].includes(key))
        || (posture.pelvisHeightM !== undefined && (typeof posture.pelvisHeightM !== "number" || !Number.isFinite(posture.pelvisHeightM) || posture.pelvisHeightM <= 0))) throw new Error("SIM_WHOLE_BODY_POSTURE_INVALID");
      if (posture.torsoOrientationRpy !== undefined) {
        const rpy = posture.torsoOrientationRpy as Record<string, unknown>;
        if (!rpy || typeof rpy !== "object" || Array.isArray(rpy) || Object.keys(rpy).length !== 3
          || ![rpy.roll, rpy.pitch, rpy.yaw].every(item => typeof item === "number" && Number.isFinite(item))) throw new Error("SIM_WHOLE_BODY_POSTURE_INVALID");
      }
    }
    return { request: { upperJointPositions: { ...joints } as Record<string, number>,
      velocity: { frame: "body", vx: velocity.vx as number, vy: velocity.vy as number, wz: velocity.wz as number },
      ...(bodyPosture === undefined ? {} : { bodyPosture: JSON.parse(JSON.stringify(bodyPosture)) as NonNullable<WholeBodyRequest["bodyPosture"]> }),
      durationMs: value.durationMs as number }, maxDurationMs: budget as number };
  }
  if (skill === "navigate") {
    const target = value.target as Record<string, unknown> | undefined;
    if (!target || typeof target !== "object" || Array.isArray(target)
      || Object.keys(target).length !== 4 || target.frame !== "world"
      || ![target.x, target.y, target.yaw].every(item => typeof item === "number" && Number.isFinite(item))
      || Math.abs(target.x as number) > 100 || Math.abs(target.y as number) > 100
      || Math.abs(target.yaw as number) > Math.PI) throw new Error("SIM_NAVIGATION_TARGET_INVALID");
    return { request: { target: { frame: "world", x: target.x as number, y: target.y as number, yaw: target.yaw as number } }, maxDurationMs: budget as number };
  }
  for (const key of ["intent", "objectId", "destinationId"]) {
    const item = value[key];
    if (item === undefined && key !== "intent") continue;
    if (typeof item !== "string" || !item.trim() || item.length > (key === "intent" ? 4000 : 256)
      || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(item)) throw new Error("SIM_MANIPULATION_INTENT_INVALID");
  }
  return { request: { intent: value.intent as string,
    ...(value.objectId === undefined ? {} : { objectId: value.objectId as string }),
    ...(value.destinationId === undefined ? {} : { destinationId: value.destinationId as string }) }, maxDurationMs: budget as number };
}
