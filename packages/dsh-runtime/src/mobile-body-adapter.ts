import type { JsonObject } from "@clawspine/core";
import type {
  BodyClient,
  BodyEvent,
  BodyFaultInfo,
  BodyGoal,
  BodyImageFrame,
  BodyManifest,
  BodyMode,
  BodyState,
  CheckPlanResult,
  GoalStatus,
  GoalWaitResult,
  LookResult,
  OnAttentionPolicy,
  SkillSpec,
  SupervisionMode,
  WatchSpec,
} from "./body-protocol.js";

export interface MobileBodyEnvelope {
  readonly maxLinearVelMps: number;
  readonly maxAngularVelRadps: number;
  readonly geofenceRadiusM: number;
  readonly geofenceCenterXY: readonly [number, number];
  readonly minObstacleClearanceM: number;
  readonly maxTiltDeg: number;
  readonly pelvisHeightRangeM?: readonly [number, number];
}

export interface MobileTelemetrySample {
  readonly pose: { readonly x: number; readonly y: number; readonly yaw: number; readonly z?: number };
  readonly velocity?: { readonly vx: number; readonly vy: number; readonly wz: number };
  readonly batteryPct?: number;
  readonly obstacleClearanceM?: number;
  readonly tiltDeg?: number;
  readonly localizationQuality?: number;
  readonly pelvisHeightM?: number;
  readonly fault?: BodyFaultInfo | null;
  readonly extra?: JsonObject;
}

export interface MobileGoalExecutionContext {
  readonly id: string;
  readonly skill: string;
  readonly params: JsonObject;
  readonly resources: readonly string[];
  readonly speedScale: () => number;
  readonly signal: AbortSignal;
  readonly emitProgress: (facts: JsonObject) => void;
}

/**
 * Transport-neutral low-level driver interface for mobile bases and mobile manipulators
 * (e.g., Unitree G1 whole-body controller, Nav2 AMR, RoboDojo / Isaac / Arena HTTP backend).
 */
export interface MobileBodyBackend {
  readonly robotId: string;
  readonly embodiment: string;
  readonly supervision?: SupervisionMode;
  readonly frames?: readonly string[];
  readonly cameras?: readonly string[];
  readonly resources?: readonly string[];
  readonly hasArms?: boolean;
  readonly hasPosture?: boolean;
  readonly envelope?: Partial<MobileBodyEnvelope>;
  readTelemetry(): Promise<MobileTelemetrySample> | MobileTelemetrySample;
  captureFrames?(args: { camera?: string; find?: string }): Promise<readonly BodyImageFrame[]>;
  executeGoal(ctx: MobileGoalExecutionContext): Promise<JsonObject>;
  holdMotion(reason: string, scope?: readonly string[]): Promise<void> | void;
  emergencyStop(reason: string): Promise<void> | void;
  clearFault?(reason: string): Promise<void> | void;
  isSafeToClearFault?(telemetry: MobileTelemetrySample): { ok: boolean; reason?: string };
  subscribeTelemetry?(onSample: (sample: MobileTelemetrySample) => void): () => void;
  dispose?(): Promise<void> | void;
}

export interface MobileBodyClientOptions {
  readonly pollIntervalMs?: number;
}

const DEFAULT_ENVELOPE: MobileBodyEnvelope = {
  maxLinearVelMps: 0.8,
  maxAngularVelRadps: 1.0,
  geofenceRadiusM: 25.0,
  geofenceCenterXY: [0, 0],
  minObstacleClearanceM: 0.35,
  maxTiltDeg: 18.0,
};

// ── Safe, eval-free watch expression evaluator ───────────────────────────────

type ExprValue = number | boolean | string | null | undefined | Record<string, unknown>;

function readPath(env: Record<string, unknown>, path: string): ExprValue {
  const parts = path.split(".");
  let cur: unknown = env;
  for (const part of parts) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur as ExprValue;
}

function parseAtom(token: string, env: Record<string, unknown>): ExprValue {
  const t = token.trim();
  if (t === "true") return true;
  if (t === "false") return false;
  if (t === "null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  const absMatch = /^abs\(\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\)$/.exec(t);
  if (absMatch) {
    const v = readPath(env, absMatch[1]!);
    return typeof v === "number" ? Math.abs(v) : NaN;
  }
  if (/^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(t)) {
    return readPath(env, t);
  }
  throw new Error(`Unsupported watch token: ${t}`);
}

/** Validate and evaluate a simple watch predicate like `obstacleClearanceM < 0.35 and batteryPct < 20`. */
export function evaluateMobileWatchExpr(expr: string, env: Record<string, unknown>): boolean {
  const orParts = expr.split(/\s+(?:or|\|\|)\s+/i);
  for (const orPart of orParts) {
    const andParts = orPart.split(/\s+(?:and|&&)\s+/i);
    let allTrue = true;
    for (const rawClause of andParts) {
      const clause = rawClause.trim();
      if (!clause) continue;
      const cmp = /^(.+?)\s*(<=|>=|==|!=|<|>)\s*(.+)$/.exec(clause);
      if (cmp) {
        const left = parseAtom(cmp[1]!, env);
        const op = cmp[2]!;
        const right = parseAtom(cmp[3]!, env);
        let ok = false;
        if (op === "<") ok = typeof left === "number" && typeof right === "number" && left < right;
        else if (op === "<=") ok = typeof left === "number" && typeof right === "number" && left <= right;
        else if (op === ">") ok = typeof left === "number" && typeof right === "number" && left > right;
        else if (op === ">=") ok = typeof left === "number" && typeof right === "number" && left >= right;
        else if (op === "==") ok = left === right;
        else if (op === "!=") ok = left !== right;
        if (!ok) {
          allTrue = false;
          break;
        }
      } else if (/^(?:not|!)\s+/.test(clause)) {
        const inner = clause.replace(/^(?:not|!)\s+/, "");
        if (Boolean(parseAtom(inner, env))) {
          allTrue = false;
          break;
        }
      } else {
        if (!Boolean(parseAtom(clause, env))) {
          allTrue = false;
          break;
        }
      }
    }
    if (allTrue) return true;
  }
  return false;
}

interface InternalGoal {
  id: string;
  skill: string;
  params: JsonObject;
  resources: string[];
  epoch: number;
  deadlineMs?: number;
  status: GoalStatus;
  speedScale: number;
  controller: AbortController;
  result?: JsonObject;
  error?: string;
  doneWaiters: Set<() => void>;
}

interface InternalWatch {
  spec: WatchSpec;
  trueSinceMs: number | null;
  expiresAtMs: number | null;
}

/**
 * Create a ClawSpine v2 `BodyClient` for any mobile base or mobile manipulator / humanoid.
 * Shares the exact same `mountBodyPlugin` + `RobotEventBridge` used by dual-arm PiPER.
 */
export function createMobileBodyClient(
  backend: MobileBodyBackend,
  options: MobileBodyClientOptions = {},
): BodyClient {
  const envelope: MobileBodyEnvelope = {
    ...DEFAULT_ENVELOPE,
    ...(backend.envelope ?? {}),
  };
  const hasArms = backend.hasArms === true;
  const hasPosture = backend.hasPosture === true;
  const resources = backend.resources
    ? [...backend.resources]
    : [
        "base",
        ...(hasPosture ? ["torso"] : []),
        ...(hasArms ? ["left_arm", "right_arm"] : []),
      ];
  const cameras = backend.cameras ? [...backend.cameras] : ["rgb", "depth"];
  const frames = backend.frames ? [...backend.frames] : ["world", "base_link", "camera_optical"];
  const supervision: SupervisionMode = backend.supervision ?? "attended";

  let mode: BodyMode = "READY";
  let fault: BodyFaultInfo | undefined;
  let holdReason: string | undefined;
  let epoch = 0;
  let seq = 0;
  let goalCounter = 0;
  let lastTelemetry: MobileTelemetrySample = {
    pose: { x: 0, y: 0, yaw: 0 },
    velocity: { vx: 0, vy: 0, wz: 0 },
  };
  let prevFaultKey: string | null = null;
  let disposed = false;

  const goals = new Map<string, InternalGoal>();
  const resourceOwner = new Map<string, string>();
  const watches = new Map<string, InternalWatch>();
  const subscribers = new Set<(event: BodyEvent) => void>();

  const buildSkills = (): SkillSpec[] => {
    const skills: SkillSpec[] = [
      {
        name: "navigate",
        description:
          "Navigate the mobile base to a world-frame target (x, y, optional yaw) inside the L1 geofence and obstacle clearance envelope.",
        params: {
          type: "object",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            yaw: { type: "number" },
            maxSpeedMps: { type: "number", minimum: 0.05, maximum: envelope.maxLinearVelMps },
          },
          required: ["x", "y"],
          additionalProperties: false,
        },
        resources: ["base"],
        defaultWaitMs: 3000,
        onAttention: "slow",
        preemptible: "anytime",
        stage: "stable",
      },
      {
        name: "move_base",
        description:
          "Drive the mobile base by relative displacement (dx, dy in meters) or body-frame velocity (vx, vy, wz for durationMs).",
        params: {
          type: "object",
          properties: {
            dx: { type: "number" },
            dy: { type: "number" },
            vx: { type: "number" },
            vy: { type: "number" },
            wz: { type: "number" },
            durationMs: { type: "integer", minimum: 100, maximum: 30000 },
          },
          additionalProperties: false,
        },
        resources: ["base"],
        defaultWaitMs: 3000,
        onAttention: "slow",
        preemptible: "anytime",
        stage: "stable",
      },
      {
        name: "turn",
        description: "Rotate the mobile base in place by deltaYawRad (radians) or to absolute yawRad.",
        params: {
          type: "object",
          properties: {
            deltaYawRad: { type: "number" },
            yawRad: { type: "number" },
            maxAngularRadps: { type: "number", minimum: 0.05, maximum: envelope.maxAngularVelRadps },
          },
          additionalProperties: false,
        },
        resources: ["base"],
        defaultWaitMs: 3000,
        onAttention: "slow",
        preemptible: "anytime",
        stage: "stable",
      },
    ];

    if (hasPosture) {
      skills.push({
        name: "set_posture",
        description: "Adjust humanoid torso orientation or pelvis height within L1 balance limits.",
        params: {
          type: "object",
          properties: {
            pelvisHeightM: { type: "number" },
            pitchRad: { type: "number" },
            rollRad: { type: "number" },
            yawRad: { type: "number" },
          },
          additionalProperties: false,
        },
        resources: ["torso"],
        defaultWaitMs: 4000,
        onAttention: "slow",
        preemptible: "anytime",
        stage: "stable",
      });
    }

    if (hasArms) {
      skills.push(
        {
          name: "manipulate",
          description:
            "Execute an upper-body manipulation intent on left_arm, right_arm, or both arms (can run concurrently with base navigation when disjoint).",
          params: {
            type: "object",
            properties: {
              intent: { type: "string", minLength: 1 },
              arm: { type: "string", enum: ["left_arm", "right_arm", "both"] },
              objectId: { type: "string" },
              destinationId: { type: "string" },
            },
            required: ["intent"],
            additionalProperties: false,
          },
          resources: ["left_arm", "right_arm"],
          defaultWaitMs: 8000,
          onAttention: "slow",
          preemptible: "anytime",
          stage: "stable",
        },
        {
          name: "whole_body",
          description:
            "Coordinated whole-body motion claiming base, torso, and arms atomically within velocity and balance limits.",
          params: {
            type: "object",
            properties: {
              upperJointPositions: { type: "object", additionalProperties: true },
              velocity: { type: "object", additionalProperties: true },
              pelvisHeightM: { type: "number" },
              durationMs: { type: "integer", minimum: 100, maximum: 60000 },
            },
            required: ["durationMs"],
            additionalProperties: false,
          },
          resources: resources.slice(),
          defaultWaitMs: 5000,
          onAttention: "slow",
          preemptible: "at_safe_point",
          stage: "stable",
        },
      );
    }
    return skills;
  };

  const getState = (): BodyState => {
    const activeGoals = [...goals.values()]
      .filter(g => g.status === "accepted" || g.status === "running")
      .map(g => ({
        id: g.id,
        skill: g.skill,
        resources: [...g.resources],
        epoch: g.epoch,
        status: g.status,
      }));
    const digest: JsonObject = {
      pose: {
        x: Number(lastTelemetry.pose.x.toFixed(3)),
        y: Number(lastTelemetry.pose.y.toFixed(3)),
        yaw: Number(lastTelemetry.pose.yaw.toFixed(3)),
        ...(lastTelemetry.pose.z !== undefined ? { z: Number(lastTelemetry.pose.z.toFixed(3)) } : {}),
      },
      ...(lastTelemetry.velocity ? { velocity: lastTelemetry.velocity } : {}),
      ...(lastTelemetry.batteryPct !== undefined ? { batteryPct: lastTelemetry.batteryPct } : {}),
      ...(lastTelemetry.obstacleClearanceM !== undefined
        ? { obstacleClearanceM: Number(lastTelemetry.obstacleClearanceM.toFixed(3)) }
        : {}),
      ...(lastTelemetry.tiltDeg !== undefined ? { tiltDeg: Number(lastTelemetry.tiltDeg.toFixed(2)) } : {}),
      ...(lastTelemetry.localizationQuality !== undefined
        ? { localizationQuality: Number(lastTelemetry.localizationQuality.toFixed(2)) }
        : {}),
      ...(lastTelemetry.pelvisHeightM !== undefined
        ? { pelvisHeightM: Number(lastTelemetry.pelvisHeightM.toFixed(3)) }
        : {}),
      ...(mode === "HOLD" && holdReason ? { holdReason } : {}),
      ...(lastTelemetry.extra ?? {}),
    };
    return {
      mode,
      ...(fault ? { fault: { ...fault } } : {}),
      activeGoals,
      digest,
    };
  };

  const emit = (
    type: string,
    level: BodyEvent["level"],
    supersededBy: BodyEvent["supersededBy"],
    facts: JsonObject,
    extra: { goalId?: string; epoch?: number; coalesceKey?: string } = {},
  ) => {
    seq += 1;
    const event: BodyEvent = {
      type,
      epoch: extra.epoch ?? epoch,
      seq,
      t: Date.now(),
      level,
      supersededBy,
      facts,
      state: getState(),
      ...(extra.goalId !== undefined ? { goalId: extra.goalId } : {}),
      ...(extra.coalesceKey !== undefined ? { coalesceKey: extra.coalesceKey } : {}),
    };
    for (const sub of [...subscribers]) {
      try {
        sub(event);
      } catch {
        /* isolate subscriber errors */
      }
    }
  };

  const toPublicGoal = (g: InternalGoal): BodyGoal => ({
    id: g.id,
    skill: g.skill,
    params: g.params,
    resources: [...g.resources],
    epoch: g.epoch,
    status: g.status,
    ...(g.deadlineMs !== undefined ? { deadlineMs: g.deadlineMs } : {}),
    ...(g.result !== undefined ? { result: g.result } : {}),
    ...(g.error !== undefined ? { error: g.error } : {}),
  });

  const finishGoal = (
    goalId: string,
    status: GoalStatus,
    details: { result?: JsonObject; error?: string } = {},
  ) => {
    const g = goals.get(goalId);
    if (!g || (g.status !== "accepted" && g.status !== "running")) return;
    g.status = status;
    if (details.result !== undefined) g.result = details.result;
    if (details.error !== undefined) g.error = details.error;
    for (const r of g.resources) {
      if (resourceOwner.get(r) === goalId) resourceOwner.delete(r);
    }
    for (const wake of g.doneWaiters) wake();
    g.doneWaiters.clear();

    const evType =
      status === "succeeded"
        ? "goal.completed"
        : status === "failed"
          ? "goal.failed"
          : status === "preempted"
            ? "goal.preempted"
            : "goal.held";
    const level: BodyEvent["level"] = status === "failed" || status === "held" ? "interrupt" : "wake";
    emit(
      evType,
      level,
      status === "failed" ? "never" : "goal_end",
      {
        skill: g.skill,
        status,
        ...(details.error ? { error: details.error } : {}),
        ...(details.result ? { result: details.result } : {}),
      },
      { goalId: g.id, epoch: g.epoch },
    );
  };

  const resolveGoalResources = (skill: string, params: JsonObject): string[] => {
    if (skill === "navigate" || skill === "move_base" || skill === "turn") return ["base"];
    if (skill === "set_posture") return ["torso"];
    if (skill === "manipulate") {
      if (params.arm === "left_arm") return ["left_arm"];
      if (params.arm === "right_arm") return ["right_arm"];
      return ["left_arm", "right_arm"];
    }
    if (skill === "whole_body") return resources.slice();
    throw new Error(`Unknown mobile skill: ${skill}`);
  };

  const checkPlan = (plan: JsonObject): CheckPlanResult => {
    const skill = typeof plan.skill === "string" ? plan.skill : "";
    const params = (plan.params && typeof plan.params === "object" && !Array.isArray(plan.params)
      ? plan.params
      : {}) as JsonObject;
    const violations: string[] = [];
    let estimatedDurationS = 1.5;

    const [cx, cy] = envelope.geofenceCenterXY;
    const checkTargetXY = (tx: number, ty: number) => {
      const distFromCenter = Math.hypot(tx - cx, ty - cy);
      if (distFromCenter > envelope.geofenceRadiusM) {
        violations.push(
          `Target (${tx.toFixed(2)}, ${ty.toFixed(2)}) exceeds geofence radius ${envelope.geofenceRadiusM}m (${distFromCenter.toFixed(2)}m)`,
        );
      }
      const travel = Math.hypot(tx - lastTelemetry.pose.x, ty - lastTelemetry.pose.y);
      const speed =
        typeof params.maxSpeedMps === "number" && params.maxSpeedMps > 0
          ? Math.min(params.maxSpeedMps, envelope.maxLinearVelMps)
          : envelope.maxLinearVelMps * 0.6;
      estimatedDurationS = Math.max(0.5, travel / Math.max(0.1, speed));
    };

    if (skill === "navigate") {
      if (typeof params.x !== "number" || typeof params.y !== "number") {
        violations.push("navigate requires numeric x and y");
      } else {
        checkTargetXY(params.x, params.y);
      }
      if (typeof params.maxSpeedMps === "number" && params.maxSpeedMps > envelope.maxLinearVelMps) {
        violations.push(`maxSpeedMps ${params.maxSpeedMps} exceeds L1 limit ${envelope.maxLinearVelMps}`);
      }
    } else if (skill === "move_base") {
      const vx = typeof params.vx === "number" ? params.vx : 0;
      const vy = typeof params.vy === "number" ? params.vy : 0;
      const wz = typeof params.wz === "number" ? params.wz : 0;
      if (Math.hypot(vx, vy) > envelope.maxLinearVelMps) {
        violations.push(`Linear velocity ${Math.hypot(vx, vy).toFixed(2)} m/s exceeds L1 limit ${envelope.maxLinearVelMps}`);
      }
      if (Math.abs(wz) > envelope.maxAngularVelRadps) {
        violations.push(`Angular velocity ${Math.abs(wz).toFixed(2)} rad/s exceeds L1 limit ${envelope.maxAngularVelRadps}`);
      }
      if (typeof params.dx === "number" || typeof params.dy === "number") {
        const dx = typeof params.dx === "number" ? params.dx : 0;
        const dy = typeof params.dy === "number" ? params.dy : 0;
        checkTargetXY(lastTelemetry.pose.x + dx, lastTelemetry.pose.y + dy);
      } else if (typeof params.durationMs === "number") {
        estimatedDurationS = params.durationMs / 1000;
      }
    } else if (skill === "turn") {
      if (typeof params.maxAngularRadps === "number" && params.maxAngularRadps > envelope.maxAngularVelRadps) {
        violations.push(`maxAngularRadps ${params.maxAngularRadps} exceeds L1 limit ${envelope.maxAngularVelRadps}`);
      }
    } else if (skill === "set_posture" || skill === "whole_body") {
      if (envelope.pelvisHeightRangeM && typeof params.pelvisHeightM === "number") {
        const [lo, hi] = envelope.pelvisHeightRangeM;
        if (params.pelvisHeightM < lo || params.pelvisHeightM > hi) {
          violations.push(`pelvisHeightM ${params.pelvisHeightM} outside L1 range [${lo}, ${hi}]`);
        }
      }
      if (skill === "whole_body" && params.velocity && typeof params.velocity === "object") {
        const v = params.velocity as Record<string, unknown>;
        const vx = typeof v.vx === "number" ? v.vx : 0;
        const vy = typeof v.vy === "number" ? v.vy : 0;
        const wz = typeof v.wz === "number" ? v.wz : 0;
        if (Math.hypot(vx, vy) > envelope.maxLinearVelMps) {
          violations.push(`whole_body velocity exceeds L1 limit ${envelope.maxLinearVelMps} m/s`);
        }
        if (Math.abs(wz) > envelope.maxAngularVelRadps) {
          violations.push(`whole_body angular velocity exceeds L1 limit ${envelope.maxAngularVelRadps} rad/s`);
        }
      }
    } else if (skill !== "manipulate") {
      violations.push(`Unknown mobile skill: ${skill}`);
    }

    if (
      lastTelemetry.obstacleClearanceM !== undefined &&
      lastTelemetry.obstacleClearanceM < envelope.minObstacleClearanceM &&
      (skill === "navigate" || skill === "move_base" || skill === "whole_body")
    ) {
      violations.push(
        `Current obstacle clearance ${lastTelemetry.obstacleClearanceM.toFixed(2)}m < L1 minimum ${envelope.minObstacleClearanceM}m`,
      );
    }

    return {
      reachable: violations.length === 0,
      ...(lastTelemetry.obstacleClearanceM !== undefined
        ? { minClearanceM: Number(lastTelemetry.obstacleClearanceM.toFixed(3)) }
        : {}),
      estimatedDurationS: Number(estimatedDurationS.toFixed(2)),
      violations,
    };
  };

  const applyStopInternal = async (
    scope: readonly string[] | undefined,
    reason: string,
    hard: boolean,
    source: "agent" | "human",
  ): Promise<BodyState> => {
    if (source === "human" || hard) {
      mode = "PAUSED";
      holdReason = reason;
    } else if (mode === "READY") {
      mode = "HOLD";
      holdReason = reason;
    }
    const targetRes = new Set(scope && scope.length ? scope : [...resourceOwner.keys()]);
    const affected = new Set<string>();
    for (const r of targetRes) {
      const owner = resourceOwner.get(r);
      if (owner) affected.add(owner);
    }
    for (const gid of affected) {
      const g = goals.get(gid);
      g?.controller.abort(new Error(reason));
      finishGoal(gid, "held", { error: reason });
    }
    if (hard) {
      await backend.emergencyStop(reason);
    } else {
      await backend.holdMotion(reason, scope);
    }
    return getState();
  };

  const ingestTelemetry = (sample: MobileTelemetrySample) => {
    lastTelemetry = sample;
    const now = Date.now();

    // 1. Edge-triggered hardware fault state sync
    const curFaultKey = sample.fault ? `${sample.fault.clearable}:${sample.fault.reason}` : null;
    if (sample.fault && curFaultKey !== prevFaultKey) {
      prevFaultKey = curFaultKey;
      mode = "FAULT";
      fault = { ...sample.fault };
      for (const gid of [...new Set(resourceOwner.values())]) {
        goals.get(gid)?.controller.abort(new Error(sample.fault.reason));
        finishGoal(gid, "failed", { error: sample.fault.reason });
      }
      emit("hardware.fault", "interrupt", "never", {
        clearable: sample.fault.clearable,
        reason: sample.fault.reason,
      });
    } else if (!sample.fault && prevFaultKey !== null) {
      prevFaultKey = null;
      if (mode === "FAULT") {
        mode = "READY";
        fault = undefined;
      }
      emit("hardware.fault_cleared", "wake", "never", {});
    }

    // 2. Deterministic L1 runtime tilt / obstacle guard while base is actively moving
    if (mode === "READY" && resourceOwner.has("base")) {
      if (sample.tiltDeg !== undefined && Math.abs(sample.tiltDeg) > envelope.maxTiltDeg) {
        void applyStopInternal(["base"], `L1 tilt guard (${sample.tiltDeg.toFixed(1)} deg > ${envelope.maxTiltDeg} deg)`, false, "agent");
        emit("envelope.tilt_hold", "interrupt", "never", { tiltDeg: sample.tiltDeg });
      } else if (
        sample.obstacleClearanceM !== undefined &&
        sample.obstacleClearanceM < envelope.minObstacleClearanceM
      ) {
        void applyStopInternal(
          ["base"],
          `L1 obstacle guard (${sample.obstacleClearanceM.toFixed(2)}m < ${envelope.minObstacleClearanceM}m)`,
          false,
          "agent",
        );
        emit("envelope.obstacle_hold", "interrupt", "never", {
          obstacleClearanceM: sample.obstacleClearanceM,
        });
      }
    }

    // 3. Evaluate declarative Watches locally (<10ms reflex)
    const watchEnv: Record<string, unknown> = {
      base: sample.pose,
      pose: sample.pose,
      velocity: sample.velocity ?? { vx: 0, vy: 0, wz: 0 },
      batteryPct: sample.batteryPct,
      obstacleClearanceM: sample.obstacleClearanceM,
      tiltDeg: sample.tiltDeg,
      localizationQuality: sample.localizationQuality,
      pelvisHeightM: sample.pelvisHeightM,
      ...(sample.extra ?? {}),
    };
    for (const [wid, w] of [...watches.entries()]) {
      if (w.expiresAtMs !== null && now >= w.expiresAtMs) {
        watches.delete(wid);
        continue;
      }
      let matched = false;
      try {
        matched = evaluateMobileWatchExpr(w.spec.when, watchEnv);
      } catch {
        matched = false;
      }
      if (matched) {
        if (w.trueSinceMs === null) w.trueSinceMs = now;
        const needMs = w.spec.forMs ?? 0;
        if (now - w.trueSinceMs >= needMs) {
          const reflex = w.spec.do;
          if (reflex === "hold") {
            void applyStopInternal(undefined, `watch:${wid}`, false, "agent");
          } else if (reflex === "slow") {
            for (const g of goals.values()) {
              if (g.status === "running") g.speedScale = 0.35;
            }
          }
          emit("watch.triggered", reflex ? "interrupt" : "wake", "never", {
            watchId: wid,
            when: w.spec.when,
            ...(reflex ? { reflexApplied: reflex } : {}),
          });
          if (w.spec.once !== false) watches.delete(wid);
          else w.trueSinceMs = null;
        }
      } else {
        w.trueSinceMs = null;
      }
    }
  };

  let unsubTelemetry: (() => void) | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  if (backend.subscribeTelemetry) {
    unsubTelemetry = backend.subscribeTelemetry(ingestTelemetry);
  } else {
    const intervalMs = Math.max(20, options.pollIntervalMs ?? 50);
    pollTimer = setInterval(() => {
      if (disposed) return;
      void Promise.resolve(backend.readTelemetry()).then(ingestTelemetry).catch(() => undefined);
    }, intervalMs);
    pollTimer.unref?.();
  }

  return {
    async manifest(): Promise<BodyManifest> {
      const sample = await backend.readTelemetry();
      ingestTelemetry(sample);
      return {
        robotId: backend.robotId,
        embodiment: backend.embodiment,
        frames,
        cameras,
        signals: [
          { name: "pose.x", unit: "m", hz: 20 },
          { name: "pose.y", unit: "m", hz: 20 },
          { name: "pose.yaw", unit: "rad", hz: 20 },
          { name: "obstacleClearanceM", unit: "m", hz: 20 },
          { name: "tiltDeg", unit: "deg", hz: 50 },
          { name: "batteryPct", unit: "%", hz: 1 },
          { name: "localizationQuality", unit: "ratio", hz: 10 },
        ],
        resources,
        skills: buildSkills(),
        envelope: envelope as unknown as JsonObject,
        supervision,
      };
    },

    async state(): Promise<BodyState> {
      const sample = await backend.readTelemetry();
      ingestTelemetry(sample);
      return getState();
    },

    async look(args: { camera?: string; find?: string }): Promise<LookResult> {
      const sample = await backend.readTelemetry();
      ingestTelemetry(sample);
      const images = backend.captureFrames ? await backend.captureFrames(args) : [];
      return {
        state: getState(),
        images,
        ...(args.find ? { details: { findRequested: args.find } } : {}),
      };
    },

    async check(plan: JsonObject): Promise<CheckPlanResult> {
      const sample = await backend.readTelemetry();
      ingestTelemetry(sample);
      return checkPlan(plan);
    },

    async startGoal(
      skill: string,
      params: JsonObject,
      opts?: { deadlineMs?: number },
    ): Promise<BodyGoal> {
      const sample = await backend.readTelemetry();
      ingestTelemetry(sample);

      if (mode === "PAUSED") {
        throw new Error("Body is PAUSED by human; wait for human resume.");
      }
      if (mode === "FAULT") {
        throw new Error(`Body is in FAULT: ${fault?.reason ?? "unknown"}`);
      }
      // User Decision #1: HOLD auto-clears on healthy motion command.
      if (mode === "HOLD") {
        mode = "READY";
        holdReason = undefined;
      }

      const checked = checkPlan({ skill, params });
      if (!checked.reachable) {
        throw new Error(`L1 envelope rejected ${skill}: ${checked.violations.join("; ")}`);
      }

      const goalResources = resolveGoalResources(skill, params);
      // Preempt ONLY goals with overlapping resources; disjoint resources run concurrently!
      const overlapping = new Set<string>();
      for (const r of goalResources) {
        const owner = resourceOwner.get(r);
        if (owner) overlapping.add(owner);
      }
      for (const oldId of overlapping) {
        goals.get(oldId)?.controller.abort(new Error("preempted by newer goal"));
        finishGoal(oldId, "preempted", { error: "preempted by newer goal" });
      }

      epoch += 1;
      goalCounter += 1;
      const id = `mg-${goalCounter}`;
      const controller = new AbortController();
      const goal: InternalGoal = {
        id,
        skill,
        params,
        resources: goalResources,
        epoch,
        ...(opts?.deadlineMs !== undefined ? { deadlineMs: opts.deadlineMs } : {}),
        status: "running",
        speedScale: 1.0,
        controller,
        doneWaiters: new Set(),
      };
      goals.set(id, goal);
      for (const r of goalResources) resourceOwner.set(r, id);

      // Run backend execution asynchronously so bounded-wait and concurrent goals work seamlessly.
      void Promise.resolve()
        .then(() =>
          backend.executeGoal({
            id,
            skill,
            params,
            resources: goalResources,
            speedScale: () => goal.speedScale,
            signal: controller.signal,
            emitProgress: facts => {
              if (goal.status !== "running") return;
              emit("goal.progress", "ambient", "goal_end", facts, {
                goalId: id,
                epoch: goal.epoch,
                coalesceKey: `progress:${id}`,
              });
            },
          }),
        )
        .then(result => {
          finishGoal(id, "succeeded", { result });
        })
        .catch(err => {
          const msg = err instanceof Error ? err.message : String(err);
          if (goal.status === "running") {
            finishGoal(id, controller.signal.aborted ? "held" : "failed", { error: msg });
          }
        });

      return toPublicGoal(goal);
    },

    async awaitGoal(goalId: string, waitMs: number, signal?: AbortSignal): Promise<GoalWaitResult> {
      const g = goals.get(goalId);
      if (!g) throw new Error(`Unknown goal: ${goalId}`);
      if (g.status !== "accepted" && g.status !== "running") {
        return { goal: toPublicGoal(g), state: getState(), waitEndedBy: "completed" };
      }
      return new Promise<GoalWaitResult>(resolve => {
        let settled = false;
        const done = (reason: GoalWaitResult["waitEndedBy"]) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          g.doneWaiters.delete(onGoalDone);
          signal?.removeEventListener("abort", onAbort);
          resolve({ goal: toPublicGoal(g), state: getState(), waitEndedBy: reason });
        };
        const onGoalDone = () => done("completed");
        const onAbort = () => done("attention");
        g.doneWaiters.add(onGoalDone);
        signal?.addEventListener("abort", onAbort, { once: true });
        const timer = setTimeout(() => done("timeout"), Math.max(50, waitMs));
      });
    },

    async cancelGoal(goalId: string): Promise<BodyState> {
      const g = goals.get(goalId);
      if (g && (g.status === "accepted" || g.status === "running")) {
        g.controller.abort(new Error("cancelled"));
        finishGoal(goalId, "held", { error: "cancelled" });
        await backend.holdMotion(`goal ${goalId} cancelled`, g.resources);
        if (mode === "READY") {
          mode = "HOLD";
          holdReason = `goal ${goalId} cancelled`;
        }
      }
      return getState();
    },

    async attention(goalId: string, policy: OnAttentionPolicy): Promise<BodyState> {
      const g = goals.get(goalId);
      if (g && (g.status === "accepted" || g.status === "running") && policy === "slow") {
        g.speedScale = 0.35;
      }
      return getState();
    },

    async stop(opts = {}): Promise<BodyState> {
      return applyStopInternal(
        opts.scope,
        opts.reason ?? "stop requested",
        opts.hard === true,
        opts.source ?? "agent",
      );
    },

    async resume(opts = {}): Promise<BodyState> {
      const sample = await backend.readTelemetry();
      ingestTelemetry(sample);
      if (mode === "READY") return getState();
      if (mode === "HOLD") {
        mode = "READY";
        holdReason = undefined;
        return getState();
      }
      if (mode === "PAUSED") {
        if (!opts.authorizedByHuman) {
          throw new Error("PAUSED requires explicit human authorization");
        }
        mode = "READY";
        holdReason = undefined;
        return getState();
      }
      if (mode === "FAULT") {
        if (!fault?.clearable) {
          throw new Error(`Hard FAULT cannot be cleared by software: ${fault?.reason ?? "unknown"}`);
        }
        if (!opts.authorizedByHuman) {
          throw new Error("Clearing clearable FAULT requires explicit human authorization");
        }
        const safety = backend.isSafeToClearFault
          ? backend.isSafeToClearFault(sample)
          : {
              ok:
                (sample.tiltDeg === undefined || Math.abs(sample.tiltDeg) <= envelope.maxTiltDeg) &&
                (sample.obstacleClearanceM === undefined ||
                  sample.obstacleClearanceM >= envelope.minObstacleClearanceM),
              reason: "Robot tilt or obstacle clearance is outside safe reset limits",
            };
        if (!safety.ok) {
          throw new Error(`Safety predicate denied software reset: ${safety.reason ?? "unsafe"}`);
        }
        await backend.clearFault?.(opts.reason ?? "human resume");
        prevFaultKey = null;
        fault = undefined;
        mode = "READY";
        holdReason = undefined;
        return getState();
      }
      return getState();
    },

    async watch(spec: WatchSpec): Promise<{ id: string }> {
      // Validate expression syntax upfront.
      evaluateMobileWatchExpr(spec.when, {});
      watches.set(spec.id, {
        spec,
        trueSinceMs: null,
        expiresAtMs: spec.ttlMs ? Date.now() + spec.ttlMs : null,
      });
      return { id: spec.id };
    },

    async unwatch(id: string): Promise<{ removed: boolean }> {
      return { removed: watches.delete(id) };
    },

    subscribe(onEvent: (event: BodyEvent) => void): () => void {
      subscribers.add(onEvent);
      return () => subscribers.delete(onEvent);
    },

    async dispose(): Promise<void> {
      disposed = true;
      if (pollTimer) clearInterval(pollTimer);
      unsubTelemetry?.();
      for (const g of goals.values()) {
        if (g.status === "running") g.controller.abort(new Error("disposed"));
      }
      await backend.dispose?.();
    },
  };
}
