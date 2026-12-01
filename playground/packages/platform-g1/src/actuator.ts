import { randomUUID } from "node:crypto";
import {
  G1_JOINT_NAMES,
  G1_MAX_ANGULAR_SPEED_RAD_S,
  G1_MAX_LINEAR_SPEED_M_S,
  standJointState,
} from "./g1-constants.js";
import type {
  JointStateMessage,
  RosPort,
  RosPublisher,
  TwistMessage,
} from "./ros-port.js";
import { zeroTwist } from "./ros-port.js";
import { G1_TOPICS } from "./topics.js";

export class ActuatorAuthorityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ActuatorAuthorityError";
  }
}

export class G1CommandValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "G1CommandValidationError";
  }
}

const G1_JOINT_NAME_SET = new Set<string>(G1_JOINT_NAMES);

/** Last-line validation shared by direct publishing and the watchdog server. */
export function assertValidG1Twist(message: TwistMessage): void {
  for (const [name, value] of [
    ["linear.x", message?.linear?.x],
    ["linear.y", message?.linear?.y],
    ["linear.z", message?.linear?.z],
    ["angular.x", message?.angular?.x],
    ["angular.y", message?.angular?.y],
    ["angular.z", message?.angular?.z],
  ] as const) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new G1CommandValidationError(`${name} must be finite`);
    }
  }
  if (
    Math.abs(message.linear.x) > G1_MAX_LINEAR_SPEED_M_S ||
    Math.abs(message.linear.y) > G1_MAX_LINEAR_SPEED_M_S
  ) {
    throw new G1CommandValidationError(
      `linear x/y must not exceed ${G1_MAX_LINEAR_SPEED_M_S} m/s`,
    );
  }
  if (Math.abs(message.angular.z) > G1_MAX_ANGULAR_SPEED_RAD_S) {
    throw new G1CommandValidationError(
      `angular z must not exceed ${G1_MAX_ANGULAR_SPEED_RAD_S} rad/s`,
    );
  }
  if (message.linear.z !== 0 || message.angular.x !== 0 || message.angular.y !== 0) {
    throw new G1CommandValidationError("G1 base commands only support linear x/y and angular z");
  }
}

export function assertValidG1JointCommand(message: JointStateMessage): void {
  if (!Array.isArray(message?.name) || message.name.length === 0) {
    throw new G1CommandValidationError("joint command must name at least one joint");
  }
  if (!Array.isArray(message.position) || message.position.length !== message.name.length) {
    throw new G1CommandValidationError("joint position count must match joint names");
  }
  if (
    !Array.isArray(message.velocity) ||
    (message.velocity.length !== 0 && message.velocity.length !== message.name.length) ||
    !Array.isArray(message.effort) ||
    (message.effort.length !== 0 && message.effort.length !== message.name.length)
  ) {
    throw new G1CommandValidationError(
      "joint velocity/effort must be empty or match joint names",
    );
  }
  const uniqueNames = new Set(message.name);
  if (uniqueNames.size !== message.name.length || message.name.some((name) => !G1_JOINT_NAME_SET.has(name))) {
    throw new G1CommandValidationError("joint command contains duplicate or unknown G1 joint names");
  }
  for (const value of [...message.position, ...message.velocity, ...message.effort]) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new G1CommandValidationError("joint command values must be finite");
    }
  }
}

export interface ActuatorAuthorityLease {
  readonly ownerId: string;
  readonly leaseId: string;
  readonly released: boolean;
  release(): void;
}

/** Process-wide ownership gate: exactly one actuator publisher owner. */
export class ActuatorAuthority {
  #active: { ownerId: string; leaseId: string } | undefined;

  acquire(ownerId: string): ActuatorAuthorityLease {
    if (this.#active !== undefined) {
      throw new ActuatorAuthorityError(
        `G1 actuator publisher is already owned by '${this.#active.ownerId}'`,
      );
    }
    const leaseId = randomUUID();
    this.#active = { ownerId, leaseId };
    let released = false;
    return {
      ownerId,
      leaseId,
      get released() {
        return released;
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.#active?.leaseId === leaseId) this.#active = undefined;
      },
    };
  }

  get ownerId(): string | undefined {
    return this.#active?.ownerId;
  }
}

export const processActuatorAuthority = new ActuatorAuthority();

export interface ActuatorChannel {
  readonly ownerId: string;
  start(): Promise<void>;
  sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void>;
  sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void>;
  heartbeat(signal?: AbortSignal): Promise<void>;
  zeroAndStand(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

/**
 * Direct ROS publisher for tests and controlled deployments.
 * Production should normally use WatchdogClientChannel so the watchdog process
 * is the sole publisher and can stop the robot if the main process stalls.
 */
export class DirectRosActuatorChannel implements ActuatorChannel {
  readonly ownerId: string;
  readonly #ros: RosPort;
  readonly #authority: ActuatorAuthority;
  #authorityLease: ActuatorAuthorityLease | undefined;
  #twistPublisher: RosPublisher<TwistMessage> | undefined;
  #jointPublisher: RosPublisher<JointStateMessage> | undefined;

  constructor(
    ros: RosPort,
    ownerId = "platform-g1-direct",
    authority: ActuatorAuthority = processActuatorAuthority,
  ) {
    this.#ros = ros;
    this.ownerId = ownerId;
    this.#authority = authority;
  }

  async start(): Promise<void> {
    if (this.#authorityLease !== undefined) return;
    const lease = this.#authority.acquire(this.ownerId);
    let twistPublisher: RosPublisher<TwistMessage> | undefined;
    let jointPublisher: RosPublisher<JointStateMessage> | undefined;
    try {
      twistPublisher = await this.#ros.createPublisher(G1_TOPICS.commandVelocity);
      jointPublisher = await this.#ros.createPublisher(G1_TOPICS.jointCommand);
      this.#twistPublisher = twistPublisher;
      this.#jointPublisher = jointPublisher;
      this.#authorityLease = lease;
    } catch (error) {
      await Promise.all([twistPublisher?.close(), jointPublisher?.close()]);
      lease.release();
      throw error;
    }
  }

  async sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void> {
    assertValidG1Twist(message);
    signal?.throwIfAborted();
    await this.#requireTwistPublisher().publish(structuredClone(message));
    signal?.throwIfAborted();
  }

  async sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void> {
    assertValidG1JointCommand(message);
    signal?.throwIfAborted();
    await this.#requireJointPublisher().publish(structuredClone(message));
    signal?.throwIfAborted();
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    // Direct mode has no process boundary. Kept for the common channel contract.
  }

  async zeroAndStand(signal?: AbortSignal): Promise<void> {
    await this.sendTwist(zeroTwist(), signal);
    await this.sendJointCommand(standJointState(), signal);
  }

  async close(): Promise<void> {
    const lease = this.#authorityLease;
    if (lease === undefined) return;
    try {
      await this.zeroAndStand();
    } finally {
      await Promise.all([
        this.#twistPublisher?.close(),
        this.#jointPublisher?.close(),
      ]);
      this.#twistPublisher = undefined;
      this.#jointPublisher = undefined;
      this.#authorityLease = undefined;
      lease.release();
    }
  }

  #requireTwistPublisher(): RosPublisher<TwistMessage> {
    if (this.#twistPublisher === undefined) {
      throw new ActuatorAuthorityError("G1 actuator channel is not started");
    }
    return this.#twistPublisher;
  }

  #requireJointPublisher(): RosPublisher<JointStateMessage> {
    if (this.#jointPublisher === undefined) {
      throw new ActuatorAuthorityError("G1 actuator channel is not started");
    }
    return this.#jointPublisher;
  }
}
