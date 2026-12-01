import { randomUUID } from "node:crypto";
import type {
  EventEnqueueResult,
  JsonObject,
  JsonValue,
  PriorityTier,
  RobotEvent,
  ToolDescriptor,
  ToolExecutionContext,
  ToolHandler,
} from "@clawspine/core";
import type { ActuatorChannel } from "./actuator.js";
import {
  G1_CONTROL_PERIOD_MS,
  G1_MAX_ANGULAR_SPEED_RAD_S,
  G1_MAX_LINEAR_SPEED_M_S,
} from "./g1-constants.js";
import { clamp, normalizeAngle, quaternionToYaw } from "./math.js";
import {
  MotionCoordinator,
  MotionInterruptedError,
} from "./motion-coordinator.js";
import type { Clock, OdometryMessage } from "./ros-port.js";
import { zeroTwist } from "./ros-port.js";
import { G1SensorStore, SensorUnavailableError } from "./sensor-store.js";

const WALK_TIMEOUT_MS = 60_000;
const TURN_TIMEOUT_MS = 55_000;
const ODOMETRY_WAIT_MS = 5_000;
const PROGRESS_MILESTONES = [0.25, 0.5, 0.75] as const;

export const G1_LOW_REFLEX_PRIORITY: PriorityTier = "low-reflex";

export interface G1LowReflexOptions {
  readonly sensors: G1SensorStore;
  readonly actuator?: ActuatorChannel;
  readonly clock: Clock;
  readonly shadow?: boolean;
  readonly motionCoordinator?: MotionCoordinator;
  readonly odometryWaitMs?: number;
  readonly walkTimeoutMs?: number;
  readonly turnTimeoutMs?: number;
}

export interface G1LowReflexRegistration {
  readonly priorityTier: "low-reflex";
  readonly handler: ToolHandler;
  readonly emits: readonly string[];
}

interface MotionDependencies {
  readonly sensors: G1SensorStore;
  readonly actuator: ActuatorChannel | undefined;
  readonly clock: Clock;
  readonly shadow: boolean;
  readonly coordinator: MotionCoordinator;
  readonly odometryWaitMs: number;
}

abstract class G1MotionTool implements ToolHandler {
  abstract readonly descriptor: ToolDescriptor;
  protected readonly dependencies: MotionDependencies;

  constructor(options: G1LowReflexOptions) {
    this.dependencies = {
      sensors: options.sensors,
      actuator: options.actuator,
      clock: options.clock,
      shadow: options.shadow ?? false,
      coordinator: options.motionCoordinator ?? new MotionCoordinator(),
      odometryWaitMs: nonNegativeDuration(
        options.odometryWaitMs ?? ODOMETRY_WAIT_MS,
        "odometryWaitMs",
      ),
    };
    if (!this.dependencies.shadow && this.dependencies.actuator === undefined) {
      throw new TypeError("A non-shadow G1 low reflex requires an actuator channel");
    }
  }

  abstract execute(args: JsonObject, context: ToolExecutionContext): Promise<JsonValue>;

  protected actuator(): ActuatorChannel {
    const actuator = this.dependencies.actuator;
    if (actuator === undefined) throw new Error("G1 actuator unavailable in shadow mode");
    return actuator;
  }

  protected emit(
    context: ToolExecutionContext,
    type: string,
    severity: RobotEvent["severity"],
    payload: JsonObject,
    progress = false,
  ): EventEnqueueResult {
    return context.emit({
      eventId: randomUUID(),
      runId: context.invocation.runId,
      type,
      severity,
      source: { kind: "tool", id: this.descriptor.name },
      timestampMs: this.dependencies.clock.nowMs(),
      payload,
      ...(progress ? { coalesceKey: `${context.invocation.runId}:${type}` } : {}),
    });
  }

  protected async startOdometry(signal: AbortSignal): Promise<OdometryMessage> {
    try {
      return this.dependencies.sensors.odometry();
    } catch (error) {
      if (!(error instanceof SensorUnavailableError)) throw error;
    }
    if (this.dependencies.odometryWaitMs <= 0) {
      throw new SensorUnavailableError("odometry");
    }

    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await Promise.race([
        this.dependencies.sensors.waitForOdometry(controller.signal),
        this.dependencies.clock
          .sleep(this.dependencies.odometryWaitMs, controller.signal)
          .then(() => {
            throw new SensorUnavailableError("odometry");
          }),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (!controller.signal.aborted) {
        controller.abort(new Error("Odometry wait completed"));
      }
    }
  }

  protected async stopAndClassify<T extends JsonObject>(
    context: ToolExecutionContext,
    run: (signal: AbortSignal) => Promise<T>,
    classify: (output: T) => void,
    cancelledPayload: () => JsonObject,
  ): Promise<JsonValue> {
    const session = this.dependencies.coordinator.begin(context.signal);
    try {
      let output: T;
      try {
        output = await run(session.signal);
      } catch (error) {
        await this.stopOrReportFailure(context, {
          ...cancelledPayload(),
          triggering_error: errorMessage(error),
        });
        if (session.signal.aborted) {
          this.emit(context, `${this.descriptor.name.replace("_to", "")}_cancelled`, "warning", {
            ...cancelledPayload(),
            reason: errorMessage(session.signal.reason),
          });
          if (context.signal.aborted) throw context.signal.reason;
          if (session.signal.reason instanceof MotionInterruptedError) {
            return {
              cancelled: true,
              reached: false,
              reason: session.signal.reason.message,
            };
          }
        }
        this.emit(context, `${this.descriptor.name.replace("_to", "")}_failed`, "error", {
          ...cancelledPayload(),
          reason: errorMessage(error),
        });
        throw error;
      }
      await this.stopOrReportFailure(context, output);
      classify(output);
      return output;
    } finally {
      session.finish();
    }
  }

  private async stopOrReportFailure(
    context: ToolExecutionContext,
    payload: JsonObject,
  ): Promise<void> {
    try {
      await this.actuator().zeroAndStand();
    } catch (error) {
      this.emit(context, `${this.descriptor.name.replace("_to", "")}_failed`, "critical", {
        ...payload,
        reason: `zero/stand failed: ${errorMessage(error)}`,
      });
      throw error;
    }
  }
}

export class WalkToLowReflex extends G1MotionTool {
  readonly descriptor: ToolDescriptor = Object.freeze({
    name: "walk_to",
    description:
      "Walk by a relative body-frame displacement: x forward/back, y left/right, in metres.",
    inputSchema: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        speed: { type: "number", default: 0.5, maximum: 1.5, exclusiveMinimum: 0 },
      },
      required: ["x", "y"],
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    classification: "actuate",
    exclusiveResources: ["chassis"],
    preemptible: true,
    deadlineMs: WALK_TIMEOUT_MS,
    isConcurrencySafe: false,
  });
  readonly #timeoutMs: number;

  constructor(options: G1LowReflexOptions) {
    super(options);
    this.#timeoutMs = positiveDuration(options.walkTimeoutMs ?? WALK_TIMEOUT_MS, "walkTimeoutMs");
  }

  async execute(args: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
    const x = finiteNumber(args.x, "x");
    const y = finiteNumber(args.y, "y");
    const speed = positiveSpeed(args.speed, G1_MAX_LINEAR_SPEED_M_S);
    if (this.dependencies.shadow) {
      this.emit(context, "walk_shadowed", "info", {
        target_body_m: [x, y],
        speed_m_s: speed,
        published: false,
      });
      return {
        shadow: true,
        published: false,
        target_body_m: [x, y],
        speed_m_s: speed,
      };
    }

    let finalPosition: readonly number[] = [];
    let finalDistance = Math.hypot(x, y);
    return this.stopAndClassify(
      context,
      async (signal) => {
        const initial = await this.startOdometry(signal);
        const startPose = initial.pose.pose;
        const startYaw = quaternionToYaw(startPose.orientation);
        const targetWorldX = startPose.position.x + Math.cos(startYaw) * x - Math.sin(startYaw) * y;
        const targetWorldY = startPose.position.y + Math.sin(startYaw) * x + Math.cos(startYaw) * y;
        const totalDistance = Math.hypot(x, y);
        const startedAtMs = this.dependencies.clock.nowMs();
        let reached = false;
        let nextMilestone = 0;

        while (this.dependencies.clock.nowMs() - startedAtMs < this.#timeoutMs) {
          signal.throwIfAborted();
          const odometry = this.dependencies.sensors.odometry();
          const pose = odometry.pose.pose;
          const currentYaw = quaternionToYaw(pose.orientation);
          const errorWorldX = targetWorldX - pose.position.x;
          const errorWorldY = targetWorldY - pose.position.y;
          const errorBodyX = Math.cos(currentYaw) * errorWorldX + Math.sin(currentYaw) * errorWorldY;
          const errorBodyY = -Math.sin(currentYaw) * errorWorldX + Math.cos(currentYaw) * errorWorldY;
          finalDistance = Math.hypot(errorBodyX, errorBodyY);
          finalPosition = [pose.position.x, pose.position.y, pose.position.z];
          if (finalDistance < 0.15) {
            reached = true;
            break;
          }

          const progress = totalDistance > 0.01
            ? clamp(1 - finalDistance / totalDistance, 0, 1)
            : 1;
          while (
            nextMilestone < PROGRESS_MILESTONES.length &&
            progress >= PROGRESS_MILESTONES[nextMilestone]!
          ) {
            const milestone = PROGRESS_MILESTONES[nextMilestone]!;
            this.emit(context, "walk_progress", "info", {
              position: [pose.position.x, pose.position.y],
              yaw_deg: currentYaw * 180 / Math.PI,
              distance_remaining_m: finalDistance,
              progress,
              milestone,
              target_world_m: [targetWorldX, targetWorldY],
            }, true);
            nextMilestone += 1;
          }

          const scale = Math.min(1, finalDistance / 0.3);
          const angleToTarget = Math.atan2(errorWorldY, errorWorldX);
          const yawError = normalizeAngle(angleToTarget - currentYaw);
          await this.actuator().sendTwist({
            linear: {
              x: clamp(1.5 * errorBodyX, -speed, speed) * scale,
              y: clamp(1.5 * errorBodyY, -speed, speed) * scale,
              z: 0,
            },
            angular: { x: 0, y: 0, z: clamp(yawError, -1, 1) },
          }, signal);
          await this.dependencies.clock.sleep(G1_CONTROL_PERIOD_MS, signal);
        }

        const durationMs = this.dependencies.clock.nowMs() - startedAtMs;
        return {
          reached,
          final_position: [...finalPosition],
          distance_error_m: finalDistance,
          duration_s: durationMs / 1_000,
          target_body_m: [x, y],
          target_world_m: [targetWorldX, targetWorldY],
        };
      },
      (output) => {
        this.emit(
          context,
          output.reached === true ? "walk_completed" : "walk_failed",
          output.reached === true ? "info" : "warning",
          output,
        );
      },
      () => ({ final_position: [...finalPosition], distance_remaining_m: finalDistance }),
    );
  }
}

export class TurnToLowReflex extends G1MotionTool {
  readonly descriptor: ToolDescriptor = Object.freeze({
    name: "turn_to",
    description: "Turn to a relative or absolute yaw angle using closed-loop odometry.",
    inputSchema: {
      type: "object",
      properties: {
        angle: { type: "number" },
        mode: { type: "string", enum: ["relative", "absolute"], default: "relative" },
        speed: { type: "number", default: 0.5, maximum: 1.5, exclusiveMinimum: 0 },
      },
      required: ["angle"],
      additionalProperties: false,
    },
    outputSchema: { type: "object" },
    classification: "actuate",
    exclusiveResources: ["chassis"],
    preemptible: true,
    deadlineMs: 60_000,
    isConcurrencySafe: false,
  });
  readonly #timeoutMs: number;

  constructor(options: G1LowReflexOptions) {
    super(options);
    this.#timeoutMs = positiveDuration(options.turnTimeoutMs ?? TURN_TIMEOUT_MS, "turnTimeoutMs");
  }

  async execute(args: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
    const angleDegrees = finiteNumber(args.angle, "angle");
    const mode = turnMode(args.mode);
    const speed = positiveSpeed(args.speed, G1_MAX_ANGULAR_SPEED_RAD_S);
    if (this.dependencies.shadow) {
      this.emit(context, "turn_shadowed", "info", {
        angle_deg: angleDegrees,
        mode,
        speed_rad_s: speed,
        published: false,
      });
      return {
        shadow: true,
        published: false,
        angle_deg: angleDegrees,
        mode,
        speed_rad_s: speed,
      };
    }

    let finalYaw = 0;
    let yawError = 0;
    return this.stopAndClassify(
      context,
      async (signal) => {
        const initial = await this.startOdometry(signal);
        const currentYaw = quaternionToYaw(initial.pose.pose.orientation);
        const targetYaw = normalizeAngle(
          mode === "absolute" ? angleDegrees * Math.PI / 180 : currentYaw + angleDegrees * Math.PI / 180,
        );
        const initialError = normalizeAngle(targetYaw - currentYaw);
        const totalAngle = Math.abs(initialError);
        const lockedSign = initialError >= 0 ? 1 : -1;
        let directionLocked = Math.abs(initialError) > 120 * Math.PI / 180;
        let nextMilestone = 0;
        let reached = false;
        const startedAtMs = this.dependencies.clock.nowMs();

        while (this.dependencies.clock.nowMs() - startedAtMs < this.#timeoutMs) {
          signal.throwIfAborted();
          const odometry = this.dependencies.sensors.odometry();
          finalYaw = quaternionToYaw(odometry.pose.pose.orientation);
          yawError = normalizeAngle(targetYaw - finalYaw);
          if (Math.abs(yawError) < 0.08) {
            reached = true;
            break;
          }
          if (directionLocked && Math.abs(yawError) < Math.PI / 2) directionLocked = false;
          const controlError = directionLocked ? lockedSign * Math.abs(yawError) : yawError;
          const progress = totalAngle > 0.01
            ? clamp(1 - Math.abs(yawError) / totalAngle, 0, 1)
            : 1;
          while (
            nextMilestone < PROGRESS_MILESTONES.length &&
            progress >= PROGRESS_MILESTONES[nextMilestone]!
          ) {
            const milestone = PROGRESS_MILESTONES[nextMilestone]!;
            this.emit(context, "turn_progress", "info", {
              yaw_deg: finalYaw * 180 / Math.PI,
              yaw_error_deg: Math.abs(yawError) * 180 / Math.PI,
              target_yaw_deg: targetYaw * 180 / Math.PI,
              progress,
              milestone,
            }, true);
            nextMilestone += 1;
          }
          await this.actuator().sendTwist({
            ...zeroTwist(),
            angular: { x: 0, y: 0, z: clamp(3 * controlError, -speed, speed) },
          }, signal);
          await this.dependencies.clock.sleep(G1_CONTROL_PERIOD_MS, signal);
        }

        const durationMs = this.dependencies.clock.nowMs() - startedAtMs;
        return {
          reached,
          final_yaw_deg: finalYaw * 180 / Math.PI,
          target_yaw_deg: targetYaw * 180 / Math.PI,
          yaw_error_deg: Math.abs(yawError) * 180 / Math.PI,
          duration_s: durationMs / 1_000,
          mode,
        };
      },
      (output) => {
        this.emit(
          context,
          output.reached === true ? "turn_completed" : "turn_failed",
          output.reached === true ? "info" : "warning",
          output,
        );
      },
      () => ({
        final_yaw_deg: finalYaw * 180 / Math.PI,
        yaw_error_deg: Math.abs(yawError) * 180 / Math.PI,
      }),
    );
  }
}

export class ImmediateZeroAndStandTool implements ToolHandler {
  readonly descriptor: ToolDescriptor = Object.freeze({
    name: "zero_and_stand",
    description: "Immediately command zero base velocity and the safe G1 standing joint pose.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    outputSchema: { type: "object" },
    classification: "emergency",
    exclusiveResources: [],
    preemptible: false,
    deadlineMs: 2_000,
    // Emergency dispatch bypasses ordinary resource locking, but it remains a
    // physical command and must never be advertised to an Agent loop as a
    // generally parallel-safe tool.
    isConcurrencySafe: false,
  });
  readonly #actuator: ActuatorChannel | undefined;
  readonly #coordinator: MotionCoordinator;
  readonly #shadow: boolean;

  constructor(options: Pick<G1LowReflexOptions, "actuator" | "motionCoordinator" | "shadow">) {
    this.#actuator = options.actuator;
    this.#coordinator = options.motionCoordinator ?? new MotionCoordinator();
    this.#shadow = options.shadow ?? false;
    if (!this.#shadow && this.#actuator === undefined) {
      throw new TypeError("A non-shadow zero/stand tool requires an actuator channel");
    }
  }

  async execute(_args: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
    context.signal.throwIfAborted();
    if (this.#shadow) return { shadow: true, published: false, stopped: false };
    await this.#coordinator.stopNow(this.#actuator!);
    return { shadow: false, published: true, stopped: true };
  }
}

export function createG1LowReflexes(options: G1LowReflexOptions): readonly G1LowReflexRegistration[] {
  const coordinator = options.motionCoordinator ?? new MotionCoordinator();
  const sharedOptions = { ...options, motionCoordinator: coordinator };
  return Object.freeze([
    {
      priorityTier: "low-reflex",
      handler: new WalkToLowReflex(sharedOptions),
      emits: ["walk_progress", "walk_completed", "walk_failed", "walk_cancelled"],
    },
    {
      priorityTier: "low-reflex",
      handler: new TurnToLowReflex(sharedOptions),
      emits: ["turn_progress", "turn_completed", "turn_failed", "turn_cancelled"],
    },
  ]);
}

function finiteNumber(value: JsonValue | undefined, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`${field} must be a finite number`);
  }
  return value;
}

function positiveSpeed(value: JsonValue | undefined, maximum: number): number {
  if (value === undefined) return 0.5;
  const speed = finiteNumber(value, "speed");
  if (speed <= 0) throw new RangeError("speed must be greater than zero");
  return Math.min(speed, maximum);
}

function turnMode(value: JsonValue | undefined): "relative" | "absolute" {
  if (value === undefined || value === "relative") return "relative";
  if (value === "absolute") return "absolute";
  throw new TypeError("mode must be 'relative' or 'absolute'");
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error !== null && typeof error === "object" && "message" in error) {
    return String(error.message);
  }
  return String(error ?? "Operation aborted");
}

function positiveDuration(value: number, field: string): number {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${field} must be a positive finite duration`);
  }
  return value;
}

function nonNegativeDuration(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative finite duration`);
  }
  return value;
}
