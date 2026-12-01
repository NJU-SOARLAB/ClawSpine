import { randomUUID } from "node:crypto";
import type { JsonObject } from "@clawspine/core";
import type { BodyClient, BodyImageFrame } from "@clawspine/dsh-runtime/body-protocol";
import {
  createMobileBodyClient,
  type MobileBodyBackend,
  type MobileBodyEnvelope,
  type MobileGoalExecutionContext,
  type MobileTelemetrySample,
} from "@clawspine/dsh-runtime/mobile-body-adapter";
import {
  UNIFIED_PROTOCOL,
  type ArenaEpisodeIdentity,
  type SimBackend,
  type SimSkill,
  type SimSkillRequest,
} from "./unified-contract.js";

export interface G1BodyAdapterOptions {
  readonly backend: SimBackend;
  readonly runId?: string;
  readonly ownerId?: string;
  readonly sourceSessionId?: string;
  readonly envelope?: Partial<MobileBodyEnvelope>;
  readonly pollIntervalMs?: number;
}

function yawFromQuaternion(q: { x: number; y: number; z: number; w: number }): number {
  const sinyCosp = 2 * (q.w * q.z + q.x * q.y);
  const cosyCosp = 1 - 2 * (q.y * q.y + q.z * q.z);
  return Math.atan2(sinyCosp, cosyCosp);
}

function tiltDegFromQuaternion(q: { x: number; y: number; z: number; w: number }): number {
  const sinrCosp = 2 * (q.w * q.x + q.y * q.z);
  const cosrCosp = 1 - 2 * (q.x * q.x + q.y * q.y);
  const roll = Math.atan2(sinrCosp, cosrCosp);
  const sinp = Math.max(-1, Math.min(1, 2 * (q.w * q.y - q.z * q.x)));
  const pitch = Math.asin(sinp);
  return (Math.hypot(roll, pitch) * 180) / Math.PI;
}

function mapSkillToUnified(
  skill: string,
  params: JsonObject,
  curPose: { x: number; y: number; yaw: number },
  speedScale: number,
): { simSkill: SimSkill; request: SimSkillRequest; maxDurationMs: number } {
  if (skill === "navigate") {
    return {
      simSkill: "navigate",
      request: {
        target: {
          frame: "world",
          x: Number(params.x ?? curPose.x),
          y: Number(params.y ?? curPose.y),
          yaw: Number(params.yaw ?? curPose.yaw),
        },
      },
      maxDurationMs: 45_000,
    };
  }
  if (skill === "move_base") {
    if (typeof params.dx === "number" || typeof params.dy === "number") {
      return {
        simSkill: "navigate",
        request: {
          target: {
            frame: "world",
            x: curPose.x + Number(params.dx ?? 0),
            y: curPose.y + Number(params.dy ?? 0),
            yaw: curPose.yaw,
          },
        },
        maxDurationMs: 30_000,
      };
    }
    const durationMs = Math.max(200, Math.min(30_000, Math.round(Number(params.durationMs ?? 1500))));
    return {
      simSkill: "whole_body",
      request: {
        upperJointPositions: {},
        velocity: {
          frame: "body",
          vx: Number(params.vx ?? 0) * speedScale,
          vy: Number(params.vy ?? 0) * speedScale,
          wz: Number(params.wz ?? 0) * speedScale,
        },
        durationMs,
      },
      maxDurationMs: durationMs + 5_000,
    };
  }
  if (skill === "turn") {
    const targetYaw =
      typeof params.yawRad === "number"
        ? params.yawRad
        : curPose.yaw + Number(params.deltaYawRad ?? 0);
    // Normalize yaw into [-pi, pi] for Unified Sim contract.
    const normYaw = Math.atan2(Math.sin(targetYaw), Math.cos(targetYaw));
    return {
      simSkill: "navigate",
      request: { target: { frame: "world", x: curPose.x, y: curPose.y, yaw: normYaw } },
      maxDurationMs: 20_000,
    };
  }
  if (skill === "set_posture") {
    const durationMs = 2_000;
    const bodyPosture: {
      pelvisHeightM?: number;
      torsoOrientationRpy?: { roll: number; pitch: number; yaw: number };
    } = {};
    if (typeof params.pelvisHeightM === "number") bodyPosture.pelvisHeightM = params.pelvisHeightM;
    if (
      typeof params.rollRad === "number" ||
      typeof params.pitchRad === "number" ||
      typeof params.yawRad === "number"
    ) {
      bodyPosture.torsoOrientationRpy = {
        roll: Number(params.rollRad ?? 0),
        pitch: Number(params.pitchRad ?? 0),
        yaw: Number(params.yawRad ?? 0),
      };
    }
    return {
      simSkill: "whole_body",
      request: {
        upperJointPositions: {},
        velocity: { frame: "body", vx: 0, vy: 0, wz: 0 },
        ...(Object.keys(bodyPosture).length ? { bodyPosture } : {}),
        durationMs,
      },
      maxDurationMs: 15_000,
    };
  }
  if (skill === "manipulate") {
    return {
      simSkill: "manipulate",
      request: {
        intent: String(params.intent ?? ""),
        ...(typeof params.objectId === "string" ? { objectId: params.objectId } : {}),
        ...(typeof params.destinationId === "string" ? { destinationId: params.destinationId } : {}),
      },
      maxDurationMs: 60_000,
    };
  }
  const durationMs = Math.max(200, Math.min(60_000, Math.round(Number(params.durationMs ?? 2000))));
  const v = (params.velocity && typeof params.velocity === "object" ? params.velocity : {}) as Record<
    string,
    unknown
  >;
  return {
    simSkill: "whole_body",
    request: {
      upperJointPositions:
        params.upperJointPositions && typeof params.upperJointPositions === "object"
          ? (params.upperJointPositions as Record<string, number>)
          : {},
      velocity: {
        frame: "body",
        vx: Number(v.vx ?? 0) * speedScale,
        vy: Number(v.vy ?? 0) * speedScale,
        wz: Number(v.wz ?? 0) * speedScale,
      },
      ...(typeof params.pelvisHeightM === "number"
        ? { bodyPosture: { pelvisHeightM: params.pelvisHeightM } }
        : {}),
      durationMs,
    },
    maxDurationMs: durationMs + 10_000,
  };
}

/**
 * Wrap a connected G1 Unified `SimBackend` into a ClawSpine v2 `BodyClient` so
 * Unitree G1 / Isaac / Arena runs on the exact same universal `mountBodyPlugin`
 * and `RobotEventBridge` as PiPER dual-arm hardware.
 */
export async function createG1SimBodyClient(options: G1BodyAdapterOptions): Promise<BodyClient> {
  const { backend } = options;
  const connectAbort = new AbortController();
  const description = await backend.connect(connectAbort.signal);

  const runId = options.runId ?? `g1-v2-${randomUUID().slice(0, 8)}`;
  const ownerId = options.ownerId ?? "clawspine-v2-body";
  const sourceSessionId = options.sourceSessionId ?? runId;
  const activeIdentities = new Map<string, ArenaEpisodeIdentity>();
  let controlSeq = 0;

  const readTelemetry = async (): Promise<MobileTelemetrySample> => {
    const snap = await backend.observe(new AbortController().signal);
    const pos = snap.pose.position;
    const ori = snap.pose.orientation;
    const unhealthy = snap.streams.find(s => !s.healthy);
    return {
      pose: { x: pos.x, y: pos.y, z: pos.z, yaw: yawFromQuaternion(ori) },
      tiltDeg: tiltDegFromQuaternion(ori),
      pelvisHeightM: pos.z,
      fault: unhealthy
        ? {
            clearable: false,
            reason: `Unhealthy telemetry stream ${unhealthy.name} (age ${unhealthy.ageMs}ms > ${unhealthy.maxAgeMs}ms)`,
          }
        : null,
      extra: {
        simTimeS: snap.simTimeS,
        sequence: snap.sequence,
        objectCount: Object.keys(snap.objects).length,
      },
    };
  };

  const cancelAllActive = async (reason: string) => {
    for (const [goalId, identity] of [...activeIdentities.entries()]) {
      try {
        await backend.control({
          protocol: UNIFIED_PROTOCOL,
          identity,
          sequence: ++controlSeq,
          command: "cancel",
          reason,
        });
        await backend.drain(identity);
        await backend.acknowledgeCoreRelease(identity);
      } finally {
        activeIdentities.delete(goalId);
      }
    }
  };

  const mobileBackend: MobileBodyBackend = {
    robotId: description.robotId,
    embodiment: description.embodiment,
    cameras: description.cameraKinds,
    hasArms: description.skills.includes("manipulate") || description.skills.includes("whole_body"),
    hasPosture: description.skills.includes("whole_body"),
    envelope: {
      maxLinearVelMps: 0.85,
      maxAngularVelRadps: 1.0,
      geofenceRadiusM: 25.0,
      minObstacleClearanceM: 0.25,
      maxTiltDeg: 22.0,
      pelvisHeightRangeM: [0.55, 0.86],
      ...(options.envelope ?? {}),
    },
    readTelemetry,
    async captureFrames(args): Promise<readonly BodyImageFrame[]> {
      const requested = args.camera;
      const kind: "rgb" | "depth" | "third_person" =
        requested === "depth" || requested === "third_person" ? requested : "rgb";
      const frame = await backend.readFrame(kind, new AbortController().signal);
      if (frame.encoding !== "png") return [];
      return [
        {
          camera: frame.kind,
          mediaType: "image/png",
          bytes: Buffer.from(frame.bytes),
          width: frame.width,
          height: frame.height,
          capturedAtMs: frame.capturedAtMs,
        },
      ];
    },
    async executeGoal(ctx: MobileGoalExecutionContext): Promise<JsonObject> {
      const sample = await readTelemetry();
      const mapped = mapSkillToUnified(ctx.skill, ctx.params, sample.pose, ctx.speedScale());
      const identity: ArenaEpisodeIdentity = {
        robotId: description.robotId,
        ownerId,
        runId,
        sourceSessionId,
        episodeId: ctx.id,
        physicalInvocationId: randomUUID(),
      };
      activeIdentities.set(ctx.id, identity);

      const onAbort = () => {
        void backend
          .control({
            protocol: UNIFIED_PROTOCOL,
            identity,
            sequence: ++controlSeq,
            command: "cancel",
            reason: String(ctx.signal.reason ?? "cancelled"),
          })
          .catch(() => undefined);
      };
      ctx.signal.addEventListener("abort", onAbort, { once: true });

      try {
        await backend.execute(
          {
            identity,
            coreReservationId: `v2-${ctx.id}`,
            skill: mapped.simSkill,
            request: mapped.request,
            deadlineMs: Date.now() + mapped.maxDurationMs,
            maxDurationMs: mapped.maxDurationMs,
            maxSimSteps: 2000,
            maxPolicyQueries: 200,
          },
          ctx.signal,
        );
        const drain = await backend.drain(identity);
        const receipt = await backend.acknowledgeCoreRelease(identity);
        if (drain.outcome === "failed") {
          throw new Error(`G1 backend reported failed outcome (${drain.executionId})`);
        }
        return {
          outcome: drain.outcome,
          executionId: receipt.executionId,
          controllerQuiescent: receipt.controllerQuiescent,
          resourcesReleased: receipt.resourcesReleased,
          measurements: receipt.measurements,
        };
      } finally {
        ctx.signal.removeEventListener("abort", onAbort);
        activeIdentities.delete(ctx.id);
      }
    },
    async holdMotion(reason) {
      await cancelAllActive(reason);
    },
    async emergencyStop(reason) {
      await cancelAllActive(`estop: ${reason}`);
    },
    async dispose() {
      await cancelAllActive("disposed");
      await backend.close();
    },
  };

  return createMobileBodyClient(mobileBackend, {
    ...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
  });
}
