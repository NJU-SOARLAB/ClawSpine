import {
  assertValidG1JointCommand,
  assertValidG1Twist,
  type ActuatorChannel,
} from "../actuator.js";
import { G1_WATCHDOG_TIMEOUT_MS } from "../g1-constants.js";
import type { JointStateMessage, TwistMessage } from "../ros-port.js";
import {
  assertValidSonicControlGoal,
  type SonicControlGoal,
} from "../sonic/control-goal.js";
import type { SonicActuatorChannel } from "../sonic/channel.js";

export interface WatchdogLeaseState {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly lastSeenAtMs: number;
}

export class WatchdogLeaseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchdogLeaseError";
  }
}

/** Pure watchdog state machine; the CLI supplies the out-of-process timer. */
export class WatchdogController {
  readonly #actuator: ActuatorChannel | SonicActuatorChannel;
  readonly #timeoutMs: number;
  #lease: WatchdogLeaseState | undefined;
  #trip: Promise<boolean> | undefined;

  constructor(
    actuator: ActuatorChannel | SonicActuatorChannel,
    timeoutMs = G1_WATCHDOG_TIMEOUT_MS,
  ) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("watchdog timeout must be positive");
    }
    this.#actuator = actuator;
    this.#timeoutMs = timeoutMs;
  }

  get lease(): WatchdogLeaseState | undefined {
    return this.#lease === undefined ? undefined : { ...this.#lease };
  }

  acquire(leaseId: string, ownerId: string, nowMs: number): void {
    if (this.#lease !== undefined) {
      throw new WatchdogLeaseError(
        `Watchdog actuator lease is already held by '${this.#lease.ownerId}'`,
      );
    }
    this.#lease = { leaseId, ownerId, lastSeenAtMs: nowMs };
  }

  heartbeat(leaseId: string, nowMs: number): void {
    const lease = this.#requireLease(leaseId);
    this.#lease = { ...lease, lastSeenAtMs: nowMs };
  }

  async sendTwist(leaseId: string, message: TwistMessage, nowMs: number): Promise<void> {
    assertValidG1Twist(message);
    this.heartbeat(leaseId, nowMs);
    await this.#actuator.sendTwist(message);
  }

  async sendJointCommand(
    leaseId: string,
    message: JointStateMessage,
    nowMs: number,
  ): Promise<void> {
    assertValidG1JointCommand(message);
    this.heartbeat(leaseId, nowMs);
    await this.#actuator.sendJointCommand(message);
  }

  /**
   * Publish a SONIC whole-body goal. The goal is validated here, in the process
   * that owns the only publisher, so a compromised or buggy client cannot put an
   * out-of-band velocity or posture onto the controller topic.
   */
  async sendSonicControlGoal(
    leaseId: string,
    goal: SonicControlGoal,
    nowMs: number,
  ): Promise<void> {
    assertValidSonicControlGoal(goal);
    const actuator = this.#actuator;
    if (!("sendControlGoal" in actuator)) {
      throw new WatchdogLeaseError(
        "this watchdog is not configured with the SONIC actuator channel",
      );
    }
    this.heartbeat(leaseId, nowMs);
    await actuator.sendControlGoal(goal);
  }

  async release(leaseId: string): Promise<void> {
    this.#requireLease(leaseId);
    await this.#tripAndClear(leaseId);
  }

  async disconnect(leaseId: string): Promise<void> {
    if (this.#lease?.leaseId === leaseId) await this.#tripAndClear(leaseId);
  }

  /** Returns true exactly when this check trips an expired lease. */
  async check(nowMs: number): Promise<boolean> {
    const lease = this.#lease;
    if (lease === undefined || nowMs - lease.lastSeenAtMs < this.#timeoutMs) return false;
    return this.#tripAndClear(lease.leaseId);
  }

  #requireLease(leaseId: string): WatchdogLeaseState {
    if (this.#lease?.leaseId !== leaseId) {
      throw new WatchdogLeaseError(`Unknown or inactive watchdog lease '${leaseId}'`);
    }
    return this.#lease;
  }

  async #tripAndClear(leaseId: string): Promise<boolean> {
    if (this.#lease?.leaseId !== leaseId) return false;
    if (this.#trip !== undefined) return this.#trip;
    const trip = (async () => {
      await this.#actuator.zeroAndStand();
      if (this.#lease?.leaseId === leaseId) this.#lease = undefined;
      return true;
    })();
    this.#trip = trip;
    try {
      return await trip;
    } finally {
      if (this.#trip === trip) this.#trip = undefined;
    }
  }
}
