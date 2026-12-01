import type { ToolHandler } from "@clawspine/core";
import type { ActuatorChannel } from "./actuator.js";
import { createG1LowReflexes, ImmediateZeroAndStandTool } from "./low-reflexes.js";
import type { G1LowReflexOptions, G1LowReflexRegistration } from "./low-reflexes.js";
import { MotionCoordinator } from "./motion-coordinator.js";
import {
  projectDepthToPointCloud,
  PointCloudUnavailableError,
  type PointCloudFrame,
  type PointCloudProjectionOptions,
} from "./point-cloud.js";
import { G1_ROBOT_PROFILE } from "./profile.js";
import { RclNodejsRosPort } from "./rclnodejs-port.js";
import type {
  BatteryStateMessage,
  CameraInfoMessage,
  Clock,
  ImageMessage,
  ImuMessage,
  JointStateMessage,
  OdometryMessage,
  RosPort,
  RosSubscription,
} from "./ros-port.js";
import { SystemClock } from "./ros-port.js";
import { G1SensorStore } from "./sensor-store.js";
import { createG1SensorTools } from "./sensor-tools.js";
import { createG1TopicHealthSnapshot } from "./topic-health.js";
import type { G1TopicHealthSnapshot } from "./topic-health.js";
import { SonicActuatorChannel } from "./sonic/channel.js";
import type { SonicLocomotionMode } from "./sonic/control-goal.js";
import { G1_TOPICS } from "./topics.js";
import { WatchdogClientChannel, type G1ControllerKind } from "./watchdog/client.js";

export const DEFAULT_G1_WATCHDOG_SOCKET = "/tmp/clawspine-g1-watchdog.sock";

export interface G1PlatformOptions extends Partial<Pick<
  G1LowReflexOptions,
  "odometryWaitMs" | "walkTimeoutMs" | "turnTimeoutMs"
>> {
  readonly ros: RosPort;
  readonly actuator?: ActuatorChannel;
  readonly clock?: Clock;
  readonly shadow?: boolean;
}

export class G1Platform {
  readonly profile = G1_ROBOT_PROFILE;
  readonly sensors: G1SensorStore;
  readonly sensorTools: readonly ToolHandler[];
  readonly lowReflexes: readonly G1LowReflexRegistration[];
  readonly immediateStopTool: ImmediateZeroAndStandTool;
  readonly tools: readonly ToolHandler[];
  readonly shadow: boolean;
  readonly #ros: RosPort;
  readonly #actuator: ActuatorChannel | undefined;
  readonly #motion = new MotionCoordinator();
  readonly #subscriptions: RosSubscription[] = [];
  #started = false;
  #closed = false;

  constructor(options: G1PlatformOptions) {
    this.#ros = options.ros;
    this.#actuator = options.actuator;
    this.shadow = options.shadow ?? false;
    if (!this.shadow && this.#actuator === undefined) {
      throw new TypeError("A non-shadow G1 platform requires an actuator channel");
    }
    const clock = options.clock ?? new SystemClock();
    this.sensors = new G1SensorStore(clock);
    this.sensorTools = createG1SensorTools(this.sensors);
    this.lowReflexes = createG1LowReflexes({
      sensors: this.sensors,
      clock,
      shadow: this.shadow,
      motionCoordinator: this.#motion,
      ...(this.#actuator === undefined ? {} : { actuator: this.#actuator }),
      ...(options.odometryWaitMs === undefined ? {} : { odometryWaitMs: options.odometryWaitMs }),
      ...(options.walkTimeoutMs === undefined ? {} : { walkTimeoutMs: options.walkTimeoutMs }),
      ...(options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
    });
    this.immediateStopTool = new ImmediateZeroAndStandTool({
      shadow: this.shadow,
      motionCoordinator: this.#motion,
      ...(this.#actuator === undefined ? {} : { actuator: this.#actuator }),
    });
    this.tools = Object.freeze([
      ...this.sensorTools,
      ...this.lowReflexes.map((registration) => registration.handler),
      this.immediateStopTool,
    ]);
  }

  async start(): Promise<void> {
    if (this.#closed) throw new Error("G1Platform is closed");
    if (this.#started) return;
    await this.#ros.start();
    try {
      this.#subscriptions.push(
        await this.#ros.subscribe<JointStateMessage>(
          G1_TOPICS.jointStates,
          (message) => this.sensors.update("joint_states", message),
        ),
      );
      this.#subscriptions.push(
        await this.#ros.subscribe<ImuMessage>(
          G1_TOPICS.imu,
          (message) => this.sensors.update("imu", message),
        ),
      );
      this.#subscriptions.push(
        await this.#ros.subscribe<BatteryStateMessage>(
          G1_TOPICS.battery,
          (message) => this.sensors.update("battery", message),
        ),
      );
      this.#subscriptions.push(
        await this.#ros.subscribe<ImageMessage>(
          G1_TOPICS.rgbImage,
          (message) => this.sensors.update("rgb_image", message),
        ),
      );
      this.#subscriptions.push(
        await this.#ros.subscribe<ImageMessage>(
          G1_TOPICS.depthImage,
          (message) => this.sensors.update("depth_image", message),
        ),
      );
      this.#subscriptions.push(
        await this.#ros.subscribe<CameraInfoMessage>(
          G1_TOPICS.cameraInfo,
          (message) => this.sensors.update("camera_info", message),
        ),
      );
      this.#subscriptions.push(
        await this.#ros.subscribe<OdometryMessage>(
          G1_TOPICS.odometry,
          (message) => this.sensors.update("odometry", message),
        ),
      );
      if (!this.shadow) await this.#actuator!.start();
      this.#started = true;
    } catch (error) {
      await this.#closeSubscriptions();
      await this.#ros.close();
      this.#closed = true;
      throw error;
    }
  }

  topicHealthSnapshot(): G1TopicHealthSnapshot {
    return createG1TopicHealthSnapshot(this.sensors);
  }

  /**
   * Project the latest depth frame into a bounded world-frame point block.
   *
   * Presentation-only: this reads the same latest-state cache the sensor tools
   * use and never publishes, actuates, or affects safety. Missing inputs raise
   * `PointCloudUnavailableError` so a caller reports the gap instead of drawing
   * a stale or invented cloud.
   */
  pointCloudFrame(options: PointCloudProjectionOptions = {}): PointCloudFrame {
    const depth = this.sensors.latest<ImageMessage>("depth_image");
    if (depth === undefined) {
      throw new PointCloudUnavailableError("DEPTH_UNAVAILABLE", "No G1 depth frame is available");
    }
    const cameraInfo = this.sensors.latest<CameraInfoMessage>("camera_info");
    if (cameraInfo === undefined) {
      throw new PointCloudUnavailableError("CAMERA_INFO_UNAVAILABLE", "No G1 camera info is available");
    }
    const odometry = this.sensors.latest<OdometryMessage>("odometry");
    if (odometry === undefined) {
      throw new PointCloudUnavailableError("ODOMETRY_UNAVAILABLE", "No G1 odometry is available");
    }
    const rgb = options.color === false ? undefined : this.sensors.latest<ImageMessage>("rgb_image");
    return projectDepthToPointCloud({
      depth: depth.message,
      cameraInfo: cameraInfo.message,
      odometry: odometry.message,
      capturedAtMs: depth.receivedAtMs,
      ...(rgb === undefined ? {} : { rgb: rgb.message }),
    }, options);
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      if (this.#started && !this.shadow && this.#actuator !== undefined) {
        try {
          await this.#motion.stopNow(this.#actuator);
        } finally {
          await this.#actuator.close();
        }
      }
    } finally {
      await this.#closeSubscriptions();
      await this.#ros.close();
      this.#started = false;
    }
  }

  async #closeSubscriptions(): Promise<void> {
    const subscriptions = this.#subscriptions.splice(0);
    await Promise.all(subscriptions.map(async (subscription) => subscription.close()));
  }
}

export interface ProductionG1PlatformOptions extends Partial<Pick<
  G1PlatformOptions,
  "clock" | "shadow" | "odometryWaitMs" | "walkTimeoutMs" | "turnTimeoutMs"
>> {
  readonly nodeName?: string;
  readonly watchdogSocketPath?: string;
  readonly ownerId?: string;
  /**
   * Low-level controller this deployment publishes to. `sonic` targets the
   * NVIDIA GEAR SONIC whole-body controller; the watchdog process must be
   * started with the matching `--controller` value.
   */
  readonly controller?: G1ControllerKind;
  readonly sonicBaseHeightM?: number;
  readonly sonicLocomotionMode?: SonicLocomotionMode;
}

/**
 * In-process composition that publishes directly to SONIC without the
 * out-of-process watchdog. Diagnostics and sim bring-up only: it has no
 * process-liveness guard, so it is not an accepted production authority.
 */
export function createDirectSonicG1Platform(options: ProductionG1PlatformOptions = {}): G1Platform {
  const ros = new RclNodejsRosPort({ nodeName: options.nodeName ?? "clawspine_platform_g1" });
  return new G1Platform({
    ros,
    shadow: false,
    actuator: new SonicActuatorChannel({
      ros,
      ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
      ...(options.sonicBaseHeightM === undefined
        ? {}
        : { baseHeightM: options.sonicBaseHeightM }),
      ...(options.sonicLocomotionMode === undefined
        ? {}
        : { locomotionMode: options.sonicLocomotionMode }),
    }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
  });
}

/** Production composition: rclnodejs sensors + out-of-process actuator watchdog. */
export function createProductionG1Platform(options: ProductionG1PlatformOptions = {}): G1Platform {
  const shadow = options.shadow ?? false;
  const ros = new RclNodejsRosPort({ nodeName: options.nodeName ?? "clawspine_platform_g1" });
  const actuator = shadow
    ? undefined
    : new WatchdogClientChannel({
      socketPath: options.watchdogSocketPath ?? DEFAULT_G1_WATCHDOG_SOCKET,
      controller: options.controller ?? "cmd_vel",
      ...(options.ownerId === undefined ? {} : { ownerId: options.ownerId }),
      ...(options.sonicBaseHeightM === undefined
        ? {}
        : { baseHeightM: options.sonicBaseHeightM }),
      ...(options.sonicLocomotionMode === undefined
        ? {}
        : { locomotionMode: options.sonicLocomotionMode }),
    });
  return new G1Platform({
    ros,
    shadow,
    ...(actuator === undefined ? {} : { actuator }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.odometryWaitMs === undefined ? {} : { odometryWaitMs: options.odometryWaitMs }),
    ...(options.walkTimeoutMs === undefined ? {} : { walkTimeoutMs: options.walkTimeoutMs }),
    ...(options.turnTimeoutMs === undefined ? {} : { turnTimeoutMs: options.turnTimeoutMs }),
  });
}
