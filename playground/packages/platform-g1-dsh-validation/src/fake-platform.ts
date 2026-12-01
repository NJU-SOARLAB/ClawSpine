import {
  G1Platform,
  G1_TOPICS,
  type ActuatorChannel,
  type BatteryStateMessage,
  type CameraInfoMessage,
  type ImageMessage,
  type ImuMessage,
  type JointStateMessage,
  type OdometryMessage,
  type RosPort,
  type RosPublisher,
  type RosSubscription,
  type RosTopic,
  type TwistMessage,
} from "@clawspine/platform-g1";
import type { G1PlatformFactory } from "@clawspine/platform-g1-dsh";

interface SubscriptionRecord {
  readonly topic: RosTopic<unknown>;
  readonly listener: (value: unknown) => void;
  closed: boolean;
}

export interface ValidationPose {
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
}

/** Explicit smoke-test mode only; never the Isaac acceptance default. */
export class ValidationRosPort implements RosPort {
  readonly #subscriptions: SubscriptionRecord[] = [];
  readonly #refreshMs: number;
  #timer: ReturnType<typeof setInterval> | undefined;
  #closed = false;
  #pose: ValidationPose = Object.freeze({ x: 0, y: 0, yaw: 0 });

  constructor(refreshMs = 50) {
    this.#refreshMs = refreshMs;
  }

  get pose(): ValidationPose { return this.#pose; }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("validation ROS port is closed");
    if (this.#timer !== undefined) return;
    this.#timer = setInterval(() => this.publishSensors(), this.#refreshMs);
    this.#timer.unref?.();
  }

  async subscribe<T>(topic: RosTopic<T>, listener: (message: T) => void): Promise<RosSubscription> {
    if (this.#closed) throw new Error("validation ROS port is closed");
    const record: SubscriptionRecord = {
      topic: topic as RosTopic<unknown>,
      listener: listener as (value: unknown) => void,
      closed: false,
    };
    this.#subscriptions.push(record);
    const value = this.#messageFor(topic.name);
    if (value !== undefined) listener(structuredClone(value) as T);
    return { close: () => { record.closed = true; } };
  }

  async createPublisher<T>(topic: RosTopic<T>): Promise<RosPublisher<T>> {
    if (this.#closed) throw new Error("validation ROS port is closed");
    let closed = false;
    return {
      topic,
      publish() {
        if (closed) throw new Error("validation publisher is closed");
      },
      close() { closed = true; },
    };
  }

  setPose(next: ValidationPose): void {
    this.#pose = Object.freeze({ ...next });
    this.publishSensors();
  }

  publishSensors(): void {
    if (this.#closed) return;
    for (const subscription of this.#subscriptions) {
      if (subscription.closed) continue;
      const value = this.#messageFor(subscription.topic.name);
      if (value !== undefined) subscription.listener(structuredClone(value));
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const subscription of this.#subscriptions) subscription.closed = true;
  }

  #messageFor(topic: string): unknown {
    if (topic === G1_TOPICS.jointStates.name) return jointState();
    if (topic === G1_TOPICS.imu.name) return imu();
    if (topic === G1_TOPICS.battery.name) return battery();
    if (topic === G1_TOPICS.rgbImage.name) return rgbImage();
    if (topic === G1_TOPICS.depthImage.name) return depthImage();
    if (topic === G1_TOPICS.cameraInfo.name) return cameraInfo();
    if (topic === G1_TOPICS.odometry.name) return odometry(this.#pose);
    return undefined;
  }
}

/** In-process actuator that advances the fake odometry under the real low-reflex controllers. */
export class ValidationActuator implements ActuatorChannel {
  readonly ownerId = "clawspine-validation-watchdog";
  readonly twists: TwistMessage[] = [];
  readonly jointCommands: JointStateMessage[] = [];
  #started = false;
  #closed = false;

  constructor(readonly ros: ValidationRosPort) {}

  async start(): Promise<void> {
    if (this.#closed) throw new Error("validation actuator is closed");
    this.#started = true;
  }

  async sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#assertStarted();
    const cloned = structuredClone(message);
    this.twists.push(cloned);
    const previous = this.ros.pose;
    const angularDt = 0.2;
    const linearDt = 0.4;
    const yaw = normalizeAngle(previous.yaw + cloned.angular.z * angularDt);
    const dx = (Math.cos(previous.yaw) * cloned.linear.x
      - Math.sin(previous.yaw) * cloned.linear.y) * linearDt;
    const dy = (Math.sin(previous.yaw) * cloned.linear.x
      + Math.cos(previous.yaw) * cloned.linear.y) * linearDt;
    this.ros.setPose({ x: previous.x + dx, y: previous.y + dy, yaw });
    signal?.throwIfAborted();
  }

  async sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#assertStarted();
    this.jointCommands.push(structuredClone(message));
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#assertStarted();
  }

  async zeroAndStand(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.#assertStarted();
    this.twists.push({
      linear: { x: 0, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: 0 },
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#started = false;
  }

  #assertStarted(): void {
    if (!this.#started || this.#closed) throw new Error("validation actuator is not active");
  }
}

export interface ValidationPlatformFactoryOptions {
  readonly sensorRefreshMs?: number;
  readonly onCreate?: (platform: G1Platform, ros: ValidationRosPort) => void;
}

export function createValidationPlatformFactory(
  options: ValidationPlatformFactoryOptions = {},
): G1PlatformFactory {
  return Object.freeze({
    create(config: Parameters<G1PlatformFactory["create"]>[0]) {
      const ros = new ValidationRosPort(options.sensorRefreshMs ?? 50);
      const shadow = config.mode === "shadow";
      const actuator = shadow ? undefined : new ValidationActuator(ros);
      const platform = new G1Platform({
        ros,
        shadow,
        ...(actuator === undefined ? {} : { actuator }),
        walkTimeoutMs: 5_000,
        turnTimeoutMs: 5_000,
        odometryWaitMs: 1_000,
      });
      options.onCreate?.(platform, ros);
      return platform;
    },
  });
}

function jointState(): JointStateMessage {
  return {
    name: ["left_hip_pitch", "right_hip_pitch"],
    position: [-0.2, -0.2],
    velocity: [0, 0],
    effort: [0, 0],
  };
}

function imu(): ImuMessage {
  return {
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    angular_velocity: { x: 0, y: 0, z: 0 },
    linear_acceleration: { x: 0, y: 0, z: 9.81 },
  };
}

function battery(): BatteryStateMessage {
  return { percentage: 0.82, voltage: 48, current: -0.7, present: true };
}

function rgbImage(): ImageMessage {
  return {
    width: 2,
    height: 2,
    encoding: "rgb8",
    is_bigendian: 0,
    step: 6,
    data: Uint8Array.from([
      255, 0, 0, 0, 255, 0,
      0, 0, 255, 255, 255, 255,
    ]),
  };
}

function depthImage(): ImageMessage {
  return {
    width: 2,
    height: 2,
    encoding: "16UC1",
    is_bigendian: 0,
    step: 4,
    data: Uint8Array.from([
      0xe8, 0x03, 0xdc, 0x05,
      0xd0, 0x07, 0xb8, 0x0b,
    ]),
  };
}

function cameraInfo(): CameraInfoMessage {
  return {
    width: 2,
    height: 2,
    distortion_model: "plumb_bob",
    d: [],
    k: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    r: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    p: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
  };
}

function odometry(pose: ValidationPose): OdometryMessage {
  return {
    header: { frame_id: "world" },
    child_frame_id: "base_link",
    pose: {
      pose: {
        position: { x: pose.x, y: pose.y, z: 0 },
        orientation: {
          x: 0,
          y: 0,
          z: Math.sin(pose.yaw / 2),
          w: Math.cos(pose.yaw / 2),
        },
      },
    },
    twist: {
      twist: {
        linear: { x: 0, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: 0 },
      },
    },
  };
}

function normalizeAngle(value: number): number {
  return Math.atan2(Math.sin(value), Math.cos(value));
}
