import {
  ActuatorAuthorityError,
  assertValidG1JointCommand,
  assertValidG1Twist,
  processActuatorAuthority,
  type ActuatorAuthority,
  type ActuatorAuthorityLease,
  type ActuatorChannel,
} from "../actuator.js";
import type {
  ByteMultiArrayMessage,
  Clock,
  JointStateMessage,
  RosPort,
  RosPublisher,
  TwistMessage,
} from "../ros-port.js";
import { SystemClock } from "../ros-port.js";
import { G1_TOPICS } from "../topics.js";
import {
  encodeSonicControlGoal,
  SonicCommandValidationError,
  SONIC_DEFAULT_BASE_HEIGHT_M,
  sonicGoalFromTwist,
  sonicStopGoal,
  type SonicControlGoal,
  type SonicLocomotionMode,
} from "./control-goal.js";

export interface SonicActuatorChannelOptions {
  readonly ros: RosPort;
  readonly ownerId?: string;
  readonly authority?: ActuatorAuthority;
  readonly clock?: Clock;
  /** Nominal standing height used by stop, stand and unposed walk commands. */
  readonly baseHeightM?: number;
  readonly locomotionMode?: SonicLocomotionMode;
}

/**
 * Publishes G1 base intent to the NVIDIA GEAR SONIC whole-body controller.
 *
 * SONIC replaces the joint-level locomotion policy, so ClawSpine no longer
 * publishes joint targets at all: `sendJointCommand` is validated and then
 * rejected rather than silently dropped, because a caller that believes it set
 * joint positions on a SONIC deployment is holding a false model of the robot.
 * Upper-body targets travel in the same `ControlGoalMsg` and are the seam mobile
 * manipulation will use.
 *
 * It occupies the same single process-wide actuator authority as the velocity
 * channel, so a profile can never run both as actuator authorities.
 */
export class SonicActuatorChannel implements ActuatorChannel {
  readonly ownerId: string;
  readonly #ros: RosPort;
  readonly #authority: ActuatorAuthority;
  readonly #clock: Clock;
  readonly #baseHeightM: number;
  readonly #locomotionMode: SonicLocomotionMode;
  #authorityLease: ActuatorAuthorityLease | undefined;
  #publisher: RosPublisher<ByteMultiArrayMessage> | undefined;

  constructor(options: SonicActuatorChannelOptions) {
    this.#ros = options.ros;
    this.ownerId = options.ownerId ?? "platform-g1-sonic";
    this.#authority = options.authority ?? processActuatorAuthority;
    this.#clock = options.clock ?? new SystemClock();
    this.#baseHeightM = options.baseHeightM ?? SONIC_DEFAULT_BASE_HEIGHT_M;
    this.#locomotionMode = options.locomotionMode ?? "commanded-speed";
  }

  async start(): Promise<void> {
    if (this.#authorityLease !== undefined) return;
    const lease = this.#authority.acquire(this.ownerId);
    try {
      this.#publisher = await this.#ros.createPublisher(G1_TOPICS.sonicControlGoal);
      this.#authorityLease = lease;
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  async sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void> {
    // Keep the velocity-path validation first so the admitted envelope is
    // identical on both controllers.
    assertValidG1Twist(message);
    const goal = sonicGoalFromTwist(message, {
      baseHeightM: this.#baseHeightM,
      locomotionMode: this.#locomotionMode,
      rosTimestampSeconds: this.#nowSeconds(),
    });
    await this.sendControlGoal(goal, signal);
  }

  async sendControlGoal(goal: SonicControlGoal, signal?: AbortSignal): Promise<void> {
    const payload = encodeSonicControlGoal(goal);
    signal?.throwIfAborted();
    await this.#requirePublisher().publish({
      layout: { dim: [], data_offset: 0 },
      data: payload,
    });
    signal?.throwIfAborted();
  }

  async sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void> {
    assertValidG1JointCommand(message);
    signal?.throwIfAborted();
    throw new SonicCommandValidationError(
      "SONIC owns joint-level control; ClawSpine publishes base and upper-body intent only",
    );
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // No process boundary in direct mode. Kept for the common channel contract.
  }

  /**
   * Stop path: zero base velocity at the nominal WALK height. SONIC holds a
   * balanced stand for that reference, which is the SONIC equivalent of the
   * velocity path's zero Twist plus stand joint pose.
   */
  async zeroAndStand(signal?: AbortSignal): Promise<void> {
    await this.sendControlGoal(sonicStopGoal(this.#nowSeconds()), signal);
  }

  async close(): Promise<void> {
    const lease = this.#authorityLease;
    if (lease === undefined) return;
    try {
      await this.zeroAndStand();
    } finally {
      await this.#publisher?.close();
      this.#publisher = undefined;
      this.#authorityLease = undefined;
      lease.release();
    }
  }

  #nowSeconds(): number {
    return this.#clock.nowMs() / 1_000;
  }

  #requirePublisher(): RosPublisher<ByteMultiArrayMessage> {
    if (this.#publisher === undefined) {
      throw new ActuatorAuthorityError("G1 SONIC actuator channel is not started");
    }
    return this.#publisher;
  }
}
