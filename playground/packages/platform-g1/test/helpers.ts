import type {
  EventEnqueueResult,
  Invocation,
  JsonObject,
  RobotEvent,
  ToolExecutionContext,
} from "@clawspine/core";
import type { ActuatorChannel } from "../src/actuator.js";
import type {
  Clock,
  JointStateMessage,
  OdometryMessage,
  RosPort,
  RosPublisher,
  RosSubscription,
  RosTopic,
  TwistMessage,
} from "../src/ros-port.js";

export interface FakeSubscriptionRecord {
  readonly topic: RosTopic<unknown>;
  readonly listener: (message: unknown) => void;
  closed: boolean;
}

export interface FakePublisherRecord {
  readonly topic: RosTopic<unknown>;
  readonly messages: unknown[];
  closed: boolean;
}

export class FakeRosPort implements RosPort {
  readonly subscriptions: FakeSubscriptionRecord[] = [];
  readonly publishers: FakePublisherRecord[] = [];
  startCount = 0;
  closeCount = 0;

  async start(): Promise<void> {
    this.startCount += 1;
  }

  async subscribe<T>(
    topic: RosTopic<T>,
    listener: (message: T) => void,
  ): Promise<RosSubscription> {
    const record: FakeSubscriptionRecord = {
      topic: topic as RosTopic<unknown>,
      listener: listener as (message: unknown) => void,
      closed: false,
    };
    this.subscriptions.push(record);
    return {
      close: () => {
        record.closed = true;
      },
    };
  }

  async createPublisher<T>(topic: RosTopic<T>): Promise<RosPublisher<T>> {
    const record: FakePublisherRecord = {
      topic: topic as RosTopic<unknown>,
      messages: [],
      closed: false,
    };
    this.publishers.push(record);
    return {
      topic,
      publish: (message) => {
        if (record.closed) throw new Error("publisher closed");
        record.messages.push(structuredClone(message));
      },
      close: () => {
        record.closed = true;
      },
    };
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }

  emit<T>(topic: RosTopic<T>, message: T): void {
    for (const subscription of this.subscriptions) {
      if (!subscription.closed && subscription.topic.name === topic.name) {
        subscription.listener(structuredClone(message));
      }
    }
  }
}

export class FakeActuator implements ActuatorChannel {
  readonly ownerId: string;
  readonly twists: TwistMessage[] = [];
  readonly jointCommands: JointStateMessage[] = [];
  startCount = 0;
  heartbeatCount = 0;
  stopCount = 0;
  closeCount = 0;
  onTwist?: (message: TwistMessage) => void | Promise<void>;
  onStop?: () => void | Promise<void>;

  constructor(ownerId = "fake-actuator") {
    this.ownerId = ownerId;
  }

  async start(): Promise<void> {
    this.startCount += 1;
  }

  async sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const cloned = structuredClone(message);
    this.twists.push(cloned);
    await this.onTwist?.(cloned);
    signal?.throwIfAborted();
  }

  async sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.jointCommands.push(structuredClone(message));
    signal?.throwIfAborted();
  }

  async heartbeat(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.heartbeatCount += 1;
  }

  async zeroAndStand(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.stopCount += 1;
    await this.onStop?.();
    signal?.throwIfAborted();
  }

  async close(): Promise<void> {
    this.closeCount += 1;
  }
}

export class AdvancingClock implements Clock {
  now = 0;
  readonly sleeps: number[] = [];
  onSleep?: (ms: number) => void;

  nowMs(): number {
    return this.now;
  }

  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.sleeps.push(ms);
    this.now += ms;
    this.onSleep?.(ms);
    await Promise.resolve();
    signal?.throwIfAborted();
  }
}

export class BlockingClock implements Clock {
  nowMs(): number {
    return 0;
  }

  sleep(_ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
}

export function odometry(x: number, y: number, yaw: number, z = 0): OdometryMessage {
  return {
    header: { frame_id: "world" },
    child_frame_id: "base_link",
    pose: {
      pose: {
        position: { x, y, z },
        orientation: {
          x: 0,
          y: 0,
          z: Math.sin(yaw / 2),
          w: Math.cos(yaw / 2),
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

export function toolContext(
  toolName: string,
  signal: AbortSignal = new AbortController().signal,
): { readonly context: ToolExecutionContext; readonly events: RobotEvent[] } {
  const events: RobotEvent[] = [];
  const invocation: Invocation = {
    commandId: `command-${toolName}`,
    runId: `run-${toolName}`,
    robotId: "g1-unit-01",
    principal: { id: "test", kind: "service", roles: ["test"] },
    toolName,
    args: {},
    deadlineMs: 10_000,
    sourceAgentId: "test-agent",
    sourceSessionId: "test-session",
    priorityTier: toolName === "zero_and_stand" ? "emergency" : "low-reflex",
  };
  return {
    events,
    context: {
      invocation,
      signal,
      emit: (event): EventEnqueueResult => {
        events.push(structuredClone(event));
        return { status: "enqueued" };
      },
    },
  };
}

export function asObject(value: unknown): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("expected object result");
  }
  return value as JsonObject;
}
