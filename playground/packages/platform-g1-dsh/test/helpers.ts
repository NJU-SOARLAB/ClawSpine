import type {
  AttachmentStore,
  Context,
  ImageAttachmentRef,
  SaveImageAttachment,
  ToolDefinition,
  ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import {
  stableAgentSessionId,
  type ClawSpineDomainToolsPort,
} from "@clawspine/dsh-runtime";
import {
  G1Platform,
  type ActuatorChannel,
  type BatteryStateMessage,
  type CameraInfoMessage,
  type Clock,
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
import { G1_TOPICS } from "@clawspine/platform-g1";
import G1DshPlugin, {
  type G1PlatformFactory,
} from "../src/index.js";
import type { Config } from "../src/config.js";

export type SafetyBehavior = "allow" | "block" | "emergency" | "invalid" | "unavailable" | "timeout";

export interface SafetyDispatchGate {
  readonly started: Promise<void>;
  release(): void;
}

export class FakeRosPort implements RosPort {
  readonly subscriptions: Array<{
    topic: RosTopic<unknown>;
    listener: (message: unknown) => void;
    closed: boolean;
  }> = [];
  startCount = 0;
  closeCount = 0;

  async start(): Promise<void> {
    this.startCount += 1;
  }

  async subscribe<T>(
    topic: RosTopic<T>,
    listener: (message: T) => void,
  ): Promise<RosSubscription> {
    const record = {
      topic: topic as RosTopic<unknown>,
      listener: listener as (message: unknown) => void,
      closed: false,
    };
    this.subscriptions.push(record);
    return { close: () => { record.closed = true; } };
  }

  async createPublisher<T>(topic: RosTopic<T>): Promise<RosPublisher<T>> {
    return { topic, publish() {}, close() {} };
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
  readonly ownerId = "fake-watchdog-lease";
  readonly twists: TwistMessage[] = [];
  readonly joints: JointStateMessage[] = [];
  startCount = 0;
  stopCount = 0;
  closeCount = 0;

  constructor(readonly timeline?: string[]) {}

  async start(): Promise<void> { this.startCount += 1; }
  async sendTwist(message: TwistMessage, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.twists.push(structuredClone(message));
  }
  async sendJointCommand(message: JointStateMessage, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.joints.push(structuredClone(message));
  }
  async heartbeat(signal?: AbortSignal): Promise<void> { signal?.throwIfAborted(); }
  async zeroAndStand(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.stopCount += 1;
    this.timeline?.push("zero_and_stand");
  }
  async close(): Promise<void> { this.closeCount += 1; }
}

export class ManualClock implements Clock {
  now = 0;
  nowMs(): number { return this.now; }
  async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    this.now += ms;
  }
}

export class BlockingClock extends ManualClock {
  override sleep(_ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(signal.reason);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }
}

export class FakeTools {
  readonly definitions = new Map<string, ToolDefinition>();
  register(definition: ToolDefinition): () => void {
    if (this.definitions.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
    this.definitions.set(definition.name, definition);
    return () => { this.definitions.delete(definition.name); };
  }
}

export class FakeAttachments {
  readonly saved: SaveImageAttachment[] = [];
  readonly imageLimits = {
    maxImageBytes: 8 * 1024 * 1024,
    maxImagesPerMessage: 20,
    maxMessageImageBytes: 16 * 1024 * 1024,
    maxImagePixels: 40_000_000,
    mediaTypes: ["image/png"] as const,
  };

  async validateImage(input: SaveImageAttachment): Promise<void> {
    assertPng(input.data);
  }

  async saveImage(input: SaveImageAttachment): Promise<ImageAttachmentRef> {
    await this.validateImage(input);
    this.saved.push({ ...input, data: Uint8Array.from(input.data) });
    return {
      attachmentId: `attachment-${this.saved.length}` as ImageAttachmentRef["attachmentId"],
      mediaType: "image/png",
      bytes: input.data.byteLength,
      width: input.data[16]! * 0x1000000 + input.data[17]! * 0x10000
        + input.data[18]! * 0x100 + input.data[19]!,
      height: input.data[20]! * 0x1000000 + input.data[21]! * 0x10000
        + input.data[22]! * 0x100 + input.data[23]!,
      ...(input.name === undefined ? {} : { name: input.name }),
    };
  }

  async readImage(): Promise<never> {
    throw new Error("not needed by G1 boundary tests");
  }
}

interface HarnessOptions {
  readonly ctx: Context;
  readonly config: Config;
  readonly clock?: Clock;
  readonly modalities?: readonly string[];
  readonly safetyBehavior?: SafetyBehavior;
  readonly configureSafety?: boolean;
  readonly blockAgentIdle?: boolean;
  readonly domainTools?: ClawSpineDomainToolsPort;
  readonly agentSpecs?: Readonly<Record<string, Readonly<{
    toolAllowlist: readonly string[];
    requiredModalities: readonly string[];
    subscriptions: readonly string[];
  }>>>;
}

export async function createHarness(options: HarnessOptions) {
  const timeline: string[] = [];
  const ros = new FakeRosPort();
  const actuator = new FakeActuator(timeline);
  const clock = options.clock ?? new ManualClock();
  const tools = new FakeTools();
  const attachments = new FakeAttachments();
  const factoryCalls: unknown[] = [];
  const factory: G1PlatformFactory = {
    create(config) {
      factoryCalls.push(structuredClone(config));
      return new G1Platform({
        ros,
        actuator,
        clock,
        shadow: config.mode === "shadow",
      });
    },
  };
  const opened = new Set<string>();
  const openCalls: unknown[] = [];
  const disposeAgentCalls: unknown[] = [];
  const followups: unknown[] = [];
  const steers: unknown[] = [];
  const dispatches: unknown[] = [];
  const safetyDispatchGates: Array<{
    readonly started: Promise<void>;
    start(): void;
    readonly released: Promise<void>;
    release(): void;
  }> = [];
  const idleWaiters = new Map<string, Array<() => void>>();
  const defaultSpec = {
    toolAllowlist: [
      "read_safety_sensors",
      "emergency_stop",
      "idle_robot",
      "read_health_metrics",
      "read_camera",
      "read_depth",
      "read_pose",
      "walk",
      "turn",
    ],
    requiredModalities: options.modalities ?? ["text", "image"],
    subscriptions: ["*"] as const,
  };
  const specs = options.agentSpecs ?? { "test-agent-plugin": defaultSpec };
  let safetyBehavior = options.safetyBehavior ?? "allow";
  const dshRuntime = {
    registerTool(definition: ToolDefinition, _descriptor: unknown) {
      return tools.register(definition);
    },
    agentPlugins: {
      get(pluginId: string) {
        return specs[pluginId];
      },
    },
    supervisor: {
      async open(input: { robotId: string; pluginId: string; mode: string }) {
        if (specs[input.pluginId] === undefined) throw new Error("provider/plugin unavailable");
        openCalls.push(structuredClone(input));
        opened.add(input.pluginId);
        return { sessionId: `stable:${input.robotId}:${input.pluginId}` };
      },
      get(_robotId: string, pluginId: string) {
        return opened.has(pluginId) ? { status: "idle" } : undefined;
      },
      async dispatch(_robotId: string, pluginId: string, invocation: { runId: string }, options?: { signal?: AbortSignal }) {
        dispatches.push({ pluginId, invocation: structuredClone(invocation) });
        const gate = safetyDispatchGates.shift();
        if (gate !== undefined) {
          gate.start();
          await Promise.race([
            gate.released,
            abortPromise(options?.signal),
          ]);
        }
        const behavior = safetyBehavior;
        if (behavior === "timeout") {
          return new Promise((resolve) => {
            options?.signal?.addEventListener("abort", () => resolve({
              status: "aborted",
              errorCode: "TIMEOUT",
              reason: "fake provider timed out",
            }), { once: true });
          });
        }
        if (behavior === "unavailable") {
          return { status: "failed", errorCode: "EXECUTION_ERROR", reason: "provider unavailable" };
        }
        if (behavior === "invalid") {
          return { status: "succeeded", canonicalJson: { auditId: "wrong", verdict: "ALLOW" } };
        }
        return {
          status: "succeeded",
          canonicalJson: {
            auditId: invocation.runId,
            verdict: behavior,
            reason: `fake ${behavior}`,
            risk: behavior === "emergency" ? "critical" : "low",
          },
        };
      },
      followup(robotId: string, pluginId: string, input: unknown) {
        followups.push({ robotId, pluginId, input });
      },
      steer(robotId: string, pluginId: string, input: unknown) {
        timeline.push(`steer:${pluginId}`);
        steers.push({ robotId, pluginId, input });
      },
      whenIdle(_robotId: string, pluginId: string) {
        if (options.blockAgentIdle !== true) return Promise.resolve();
        return new Promise<void>((resolve) => {
          const waiters = idleWaiters.get(pluginId) ?? [];
          waiters.push(resolve);
          idleWaiters.set(pluginId, waiters);
        });
      },
      async disposeAgent(robotId: string, pluginId: string) {
        disposeAgentCalls.push({ robotId, pluginId });
        opened.delete(pluginId);
        for (const resolve of idleWaiters.get(pluginId) ?? []) resolve();
        idleWaiters.delete(pluginId);
      },
    },
  };
  const disposers = [
    options.ctx.provide("clawspineDsh", dshRuntime as never),
    options.ctx.provide("tools", tools as never),
    options.ctx.provide("attachments", attachments as unknown as AttachmentStore),
    options.ctx.provide("clawspineG1PlatformFactory", factory as never),
  ];
  if (options.domainTools !== undefined) {
    disposers.push(options.ctx.provide("clawspineDomainTools", options.domainTools));
  }
  const safetyDefaults: Config = options.configureSafety === false ? {} : {
    agents: [{ pluginId: "test-agent-plugin", mode: "restore-or-create" }],
    safetyAgentPluginId: "test-agent-plugin",
  };
  const config: Config = {
    ...safetyDefaults,
    ...options.config,
  };
  const fiber = options.ctx.plugin(G1DshPlugin, config);
  await fiber;
  const plugin = options.ctx.get("clawspineG1") as G1DshPlugin;
  await plugin.start();
  return {
    plugin,
    fiber,
    ros,
    actuator,
    clock,
    tools,
    attachments,
    factoryCalls,
    timeline,
    dsh: {
      opened,
      openCalls,
      disposeAgentCalls,
      followups,
      steers,
      dispatches,
      setSafetyBehavior(value: SafetyBehavior) { safetyBehavior = value; },
      holdNextSafetyDispatch(): SafetyDispatchGate {
        let markStarted!: () => void;
        let release!: () => void;
        const started = new Promise<void>((resolve) => { markStarted = resolve; });
        const released = new Promise<void>((resolve) => { release = resolve; });
        safetyDispatchGates.push({ started, start: markStarted, released, release });
        return { started, release };
      },
      releaseIdle(pluginId: string) {
        idleWaiters.get(pluginId)?.shift()?.();
      },
    },
    async dispose() {
      await fiber.dispose();
      for (const dispose of disposers.reverse()) await dispose();
    },
  };
}

function abortPromise(signal?: AbortSignal): Promise<never> {
  if (signal?.aborted === true) return Promise.reject(signal.reason);
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

export function principalConfig() {
  return {
    pluginId: "test-agent-plugin",
    principalId: "agent:test-g1",
    kind: "agent" as const,
    roles: ["navigation"],
    toolAllowlist: [
      "read_safety_sensors",
      "emergency_stop",
      "idle_robot",
      "read_health_metrics",
      "read_camera",
      "read_depth",
      "read_pose",
      "walk",
      "turn",
    ],
    classifications: ["read", "actuate", "emergency"] as const,
    priorityTier: "high-reflex" as const,
  };
}

export function toolExecution(
  name: string,
  signal = new AbortController().signal,
  agentPluginId = "test-agent-plugin",
): ToolRunContext {
  return {
    name,
    callId: `call-${name}`,
    rootCallId: `run-${name}`,
    token: Symbol(name),
    arguments: {},
    signal,
    agent: { id: stableAgentSessionId("g1-unit-01", agentPluginId) },
    deferContext() {},
    concludeTurn() {},
  } as unknown as ToolRunContext;
}

export function emitHealthySensors(ros: FakeRosPort): void {
  const joint: JointStateMessage = {
    name: ["left_hip_pitch_joint"],
    position: [0],
    velocity: [0],
    effort: [0],
  };
  const imu: ImuMessage = {
    orientation: { x: 0, y: 0, z: 0, w: 1 },
    angular_velocity: { x: 0, y: 0, z: 0 },
    linear_acceleration: { x: 0, y: 0, z: 9.81 },
  };
  const battery: BatteryStateMessage = { percentage: 0.8, voltage: 48, current: -1 };
  const rgb: ImageMessage = {
    width: 2,
    height: 1,
    encoding: "bgr8",
    is_bigendian: 0,
    step: 6,
    data: Uint8Array.from([0, 0, 255, 0, 255, 0]),
  };
  const depth: ImageMessage = {
    width: 2,
    height: 1,
    encoding: "16UC1",
    is_bigendian: 0,
    step: 4,
    data: Uint8Array.from([0xe8, 0x03, 0xd0, 0x07]),
  };
  const camera: CameraInfoMessage = {
    width: 2,
    height: 1,
    d: [],
    k: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    r: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    p: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
  };
  const odom: OdometryMessage = {
    pose: {
      pose: {
        position: { x: 0, y: 0, z: 0 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    },
  };
  ros.emit(G1_TOPICS.jointStates, joint);
  ros.emit(G1_TOPICS.imu, imu);
  ros.emit(G1_TOPICS.battery, battery);
  ros.emit(G1_TOPICS.rgbImage, rgb);
  ros.emit(G1_TOPICS.depthImage, depth);
  ros.emit(G1_TOPICS.cameraInfo, camera);
  ros.emit(G1_TOPICS.odometry, odom);
}

export function emitFallenImu(ros: FakeRosPort): void {
  const half = Math.sin(Math.PI / 4);
  ros.emit(G1_TOPICS.imu, {
    orientation: { x: half, y: 0, z: 0, w: half },
    angular_velocity: { x: 0, y: 0, z: 0 },
    linear_acceleration: { x: 0, y: 0, z: 9.81 },
  });
}

function assertPng(data: Uint8Array): void {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10];
  if (signature.some((value, index) => data[index] !== value)) {
    throw new Error("attachment is not a PNG");
  }
}
