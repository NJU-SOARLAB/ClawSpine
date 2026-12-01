import { randomUUID } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import type { ActuatorChannel } from "../actuator.js";
import { G1_WATCHDOG_TIMEOUT_MS, standJointState } from "../g1-constants.js";
import type { Clock, JointStateMessage, TwistMessage } from "../ros-port.js";
import { SystemClock, zeroTwist } from "../ros-port.js";
import {
  SonicCommandValidationError,
  SONIC_DEFAULT_BASE_HEIGHT_M,
  sonicGoalFromTwist,
  sonicStopGoal,
  type SonicControlGoal,
  type SonicLocomotionMode,
} from "../sonic/control-goal.js";
import type { WatchdogRequest, WatchdogResponse } from "./protocol.js";

/**
 * Which low-level controller the watchdog process publishes to. A deployment
 * picks exactly one: `cmd_vel` for the ROS velocity controller, `sonic` for the
 * NVIDIA GEAR SONIC whole-body controller. The single actuator authority makes
 * enabling both impossible.
 */
export type G1ControllerKind = "cmd_vel" | "sonic";

export interface WatchdogClientOptions {
  readonly socketPath: string;
  readonly ownerId?: string;
  readonly heartbeatIntervalMs?: number;
  readonly controller?: G1ControllerKind;
  readonly clock?: Clock;
  readonly baseHeightM?: number;
  readonly locomotionMode?: SonicLocomotionMode;
}

export class WatchdogClientChannel implements ActuatorChannel {
  readonly ownerId: string;
  readonly #socketPath: string;
  readonly #leaseId = randomUUID();
  readonly #heartbeatIntervalMs: number;
  readonly #pending = new Map<
    string,
    {
      resolve: () => void;
      reject: (error: unknown) => void;
      cleanup: () => void;
    }
  >();
  readonly controller: G1ControllerKind;
  readonly #clock: Clock;
  readonly #baseHeightM: number;
  readonly #locomotionMode: SonicLocomotionMode;
  #socket: Socket | undefined;
  #startPromise: Promise<void> | undefined;
  #buffer = "";
  #heartbeatTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: WatchdogClientOptions) {
    this.#socketPath = options.socketPath;
    this.ownerId = options.ownerId ?? `platform-g1-${process.pid}`;
    this.controller = options.controller ?? "cmd_vel";
    this.#clock = options.clock ?? new SystemClock();
    this.#baseHeightM = options.baseHeightM ?? SONIC_DEFAULT_BASE_HEIGHT_M;
    this.#locomotionMode = options.locomotionMode ?? "commanded-speed";
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 100;
    if (
      !Number.isFinite(this.#heartbeatIntervalMs) ||
      this.#heartbeatIntervalMs <= 0 ||
      this.#heartbeatIntervalMs >= G1_WATCHDOG_TIMEOUT_MS
    ) {
      throw new RangeError(
        `heartbeat interval must be positive and below the ${G1_WATCHDOG_TIMEOUT_MS}ms timeout`,
      );
    }
  }

  async start(): Promise<void> {
    if (this.#socket !== undefined) return;
    if (this.#startPromise !== undefined) return this.#startPromise;
    const startPromise = this.#connect();
    this.#startPromise = startPromise;
    try {
      await startPromise;
    } finally {
      if (this.#startPromise === startPromise) this.#startPromise = undefined;
    }
  }

  async #connect(): Promise<void> {
    const socket = createConnection(this.#socketPath);
    socket.setEncoding("utf8");
    try {
      await new Promise<void>((resolve, reject) => {
        const onConnect = (): void => {
          socket.off("error", onError);
          resolve();
        };
        const onError = (error: Error): void => {
          socket.off("connect", onConnect);
          reject(error);
        };
        socket.once("connect", onConnect);
        socket.once("error", onError);
      });
    } catch (error) {
      socket.destroy();
      throw error;
    }
    this.#socket = socket;
    socket.on("data", (chunk: string) => this.#receive(chunk));
    socket.on("error", (error) => {
      if (this.#socket === socket) this.#failPending(error);
    });
    socket.on("close", () => {
      if (this.#socket === socket) {
        if (this.#heartbeatTimer !== undefined) clearInterval(this.#heartbeatTimer);
        this.#heartbeatTimer = undefined;
        this.#socket = undefined;
        this.#failPending(new Error("G1 watchdog connection closed"));
      }
    });
    try {
      await this.#request({
        requestId: randomUUID(),
        leaseId: this.#leaseId,
        type: "acquire",
        ownerId: this.ownerId,
      });
    } catch (error) {
      socket.destroy();
      if (this.#socket === socket) this.#socket = undefined;
      throw error;
    }
    if (this.#socket !== socket || socket.destroyed) {
      throw new Error("G1 watchdog connection closed during lease acquisition");
    }
    this.#heartbeatTimer = setInterval(() => {
      void this.heartbeat().catch(() => undefined);
    }, this.#heartbeatIntervalMs);
    this.#heartbeatTimer.unref();
  }

  async sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void> {
    if (this.controller === "sonic") {
      // The watchdog process re-validates and encodes; this conversion only
      // chooses the posture and speed policy for a base-velocity intent.
      await this.sendControlGoal(sonicGoalFromTwist(message, {
        baseHeightM: this.#baseHeightM,
        locomotionMode: this.#locomotionMode,
        rosTimestampSeconds: this.#clock.nowMs() / 1_000,
      }), signal);
      return;
    }
    await this.#request({
      requestId: randomUUID(),
      leaseId: this.#leaseId,
      type: "twist",
      message,
    }, signal);
  }

  async sendControlGoal(goal: SonicControlGoal, signal?: AbortSignal): Promise<void> {
    if (this.controller !== "sonic") {
      throw new SonicCommandValidationError(
        "this watchdog client publishes cmd_vel; a SONIC goal has no controller to reach",
      );
    }
    await this.#request({
      requestId: randomUUID(),
      leaseId: this.#leaseId,
      type: "sonic",
      goal,
    }, signal);
  }

  async sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void> {
    if (this.controller === "sonic") {
      throw new SonicCommandValidationError(
        "SONIC owns joint-level control; ClawSpine publishes base and upper-body intent only",
      );
    }
    await this.#request({
      requestId: randomUUID(),
      leaseId: this.#leaseId,
      type: "joint",
      message,
    }, signal);
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    await this.#request({
      requestId: randomUUID(),
      leaseId: this.#leaseId,
      type: "heartbeat",
    }, signal);
  }

  async zeroAndStand(signal?: AbortSignal): Promise<void> {
    if (this.controller === "sonic") {
      await this.sendControlGoal(sonicStopGoal(this.#clock.nowMs() / 1_000), signal);
      return;
    }
    await this.sendTwist(zeroTwist(), signal);
    await this.sendJointCommand(standJointState(), signal);
  }

  async close(): Promise<void> {
    if (this.#heartbeatTimer !== undefined) clearInterval(this.#heartbeatTimer);
    this.#heartbeatTimer = undefined;
    const socket = this.#socket;
    if (socket === undefined) return;
    try {
      await this.#request({
        requestId: randomUUID(),
        leaseId: this.#leaseId,
        type: "release",
      });
    } finally {
      socket.end();
      this.#socket = undefined;
      this.#failPending(new Error("G1 watchdog client closed"));
    }
  }

  #request(request: WatchdogRequest, signal?: AbortSignal): Promise<void> {
    const socket = this.#socket;
    if (socket === undefined || socket.destroyed) {
      return Promise.reject(new Error("G1 watchdog client is not connected"));
    }
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const cleanup = (): void => signal?.removeEventListener("abort", onAbort);
      const onAbort = (): void => {
        if (this.#pending.delete(request.requestId)) {
          cleanup();
          reject(signal?.reason);
        }
      };
      this.#pending.set(request.requestId, { resolve, reject, cleanup });
      signal?.addEventListener("abort", onAbort, { once: true });
      socket.write(`${JSON.stringify(request)}\n`, (error) => {
        if (error != null) {
          this.#pending.delete(request.requestId);
          cleanup();
          reject(error);
        }
      });
    });
  }

  #receive(chunk: string): void {
    this.#buffer += chunk;
    while (true) {
      const newline = this.#buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.#buffer.slice(0, newline);
      this.#buffer = this.#buffer.slice(newline + 1);
      if (line.length === 0) continue;
      const response = JSON.parse(line) as WatchdogResponse;
      const pending = this.#pending.get(response.requestId);
      if (pending === undefined) continue;
      this.#pending.delete(response.requestId);
      pending.cleanup();
      if (response.ok) pending.resolve();
      else pending.reject(new Error(response.error));
    }
  }

  #failPending(error: Error): void {
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
  }
}
