import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { SafetyStateMachine, ToolExecutionService, type JsonObject } from "@clawspine/core";
import type NativeRobotRuntime from "@clawspine/dsh-runtime/native";
import type { RobotRecoveryRequest } from "@clawspine/dsh-runtime/native";
import { boundedJsonObservation, observationPageParameters, POINT_CLOUD_MEDIA_TYPE, type ClawSpineMediaHost, type RobotMediaProvider } from "@clawspine/dsh-runtime";
import { Schema, Service, type Context, type ToolDefinition, type ToolRunContext } from "@clawspine/dsh-runtime/compat";
import { encodeG1LiveImage, G1TelemetryService, renderG1DshToolValue } from "@clawspine/platform-g1-dsh";
import { monotonicCaptureAgeMs, monotonicNowMs } from "./monotonic-clock.js";
import { FirstStaleEventRecorder, type FreshnessWitness } from "./first-stale-event.js";
import { createNativeSimAdmission, DurableSimCommandClaims, SIM_DRAIN_FEEDBACK_MS, UnifiedSimExecution, type SimExecutionScope } from "./unified-execution.js";
import { HttpUnifiedSimBackend } from "./unified-http.js";
import { attachUnifiedSimFrame, depthVisualizationRange } from "./unified-image.js";
import { type SimDescription, type SimSnapshot, type SimSkill } from "./unified-contract.js";
import { navigationSkillParameters, wholeBodySkillParameters } from "./unified-platform.js";
import { readSceneParameters, sceneViewPage } from "./unified-scene-view.js";
import { nativeObservationEnabled, permittedNativeObservation, permittedNativeReceipt } from "./native-observations.js";

export const name = "clawspine-native-g1-sim";
export interface Config { robotId: string; baseURL: string; tokenFile: string; claimsDir: string; episodeTimeoutMs?: number; }
export const Config: Schema<Config> = Schema.object({ robotId: Schema.string().default("g1-sim"),
  baseURL: Schema.string().default("http://127.0.0.1:28569"), tokenFile: Schema.string().required(), claimsDir: Schema.string().required(),
  episodeTimeoutMs: Schema.number().min(1000).max(120000).step(1).default(120000),
}) as Schema<Config>;
declare module "@clawspine/dsh-runtime/compat" {
  interface ClawSpineCordisContextServices { clawspineNativeSim: NativeG1SimPlatform; }
}
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
const EMPTY = { type: "object", properties: {}, additionalProperties: false } as const;
const string = { type: "string", minLength: 1 } as const;
export const lowReflexParameters = { type: "object", properties: {
  name: string, version: string, parameters: { type: "object", additionalProperties: true },
  durationMs: { type: "integer", minimum: 1, description: "Simulation-time segment length. Read controller controlStepMs, durationIncrementMs and duration bounds via read_whole_body_state; duration must align to its control tick (currently 20 ms, so 250/350 ms are invalid)." }, maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000 },
}, required: ["name", "durationMs"], additionalProperties: false } as const;

/** Independent observation views prevent a large Jacobian from hiding every scene object. */
export function nativeSceneView(description: SimDescription, snapshot: SimSnapshot, args: unknown): JsonObject {
  const { robotModel: _robotModel, ...sceneDescription } = description as SimDescription & { robotModel?: unknown };
  const { kinematics: _kinematics, robotLinks: _robotLinks, contacts: _contacts, ...sceneSnapshot } = snapshot as SimSnapshot & {
    kinematics?: unknown; robotLinks?: unknown; contacts?: unknown;
  };
  return sceneViewPage(sceneDescription, sceneSnapshot, args);
}

/** One ordinary platform service. No Mission dispatch, fixed HR list or model identity gate. */
export default class NativeG1SimPlatform extends Service {
  static inject = ["clawspineRobot", "tools", "attachments"];
  static Config = Config;
  readonly #backend: HttpUnifiedSimBackend;
  readonly execution: ToolExecutionService;
  readonly skills: UnifiedSimExecution;
  readonly telemetry: G1TelemetryService;
  readonly safety = new SafetyStateMachine();
  readonly ready: Promise<void>;
  readonly #robot: NativeRobotRuntime;
  readonly #ownerId = randomUUID();
  readonly #controller = new AbortController();
  readonly #media = new Map<string, JsonObject>();
  #provider: RobotMediaProvider | undefined;
  #description: SimDescription | undefined;
  #snapshot: SimSnapshot | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #polling = false;
  #started = false;
  #disposed = false;
  #lastError: string | undefined;
  #maintenance = false;
  #pointCloud: JsonObject | undefined;
  #pointCloudError: string | undefined;
  #lastDepthPollMs = 0;
  readonly #firstStale = new FirstStaleEventRecorder(event => { console.warn(JSON.stringify(event)); });

  constructor(readonly context: Context, readonly config: Config) {
    super(context, "clawspineNativeSim");
    this.#robot = context.clawspineRobot;
    this.#backend = new HttpUnifiedSimBackend(config.baseURL, config.tokenFile);
    this.execution = new ToolExecutionService({ safety: this.safety, guards: [{ name: "native-sim-owner", evaluate: async () => ({
      allowed: this.#fresh() && !this.#robot.stoppedReason, reason: this.#robot.stoppedReason ?? "Measured simulator observations unavailable or stale",
    }) }] });
    this.telemetry = new G1TelemetryService(config.robotId, () => this.#projection());
    this.skills = new UnifiedSimExecution(this.execution, this.#backend, new DurableSimCommandClaims(config.claimsDir),
      () => this.#fresh() && !this.#robot.stoppedReason, () => this.telemetry.refresh());
    context.effect(() => this.#robot.registerStop(reason => this.stop(reason)), "human stop cancels and drains the actual body");
    context.effect(() => this.#robot.registerRecovery(request => this.recover(request)), "explicit robot recovery / owned simulation restart");
    context.effect(() => this.#robot.onSettingsChange(() => {
      // Revocation is immediate, including stale URLs after a privacy change.
      for (const media of this.#media.values()) if (typeof media.url === "string") this.#provider?.revoke(media.url);
      if (typeof this.#pointCloud?.url === "string") this.#provider?.revoke(this.#pointCloud.url);
      this.#media.clear(); this.#pointCloud = undefined; this.#lastDepthPollMs = 0; this.telemetry.refresh();
    }), "human observation settings revoke previous live media");
    context.inject(["clawspineMedia"], ctx => {
      const provider = (ctx.get("clawspineMedia") as ClawSpineMediaHost).registerProvider(`native-sim:${config.robotId}`);
      this.#provider = provider;
      return () => { if (this.#provider === provider) this.#provider = undefined; provider.dispose(); };
    });
    this.ready = this.start();
    context.effect(async () => { try { await this.ready; } catch (error) { await this.dispose(); throw error; } return () => this.dispose(); }, "native simulator owner");
  }

  async start(): Promise<void> {
    await this.#robot.ready;
    this.#description = await this.#backend.connect(this.#controller.signal);
    if (this.#description.robotId !== this.config.robotId || this.#robot.config.robotId !== this.config.robotId) throw new Error("SIM_ROBOT_BINDING_MISMATCH");
    if (!this.#description.skills.includes("whole_body")) throw new Error("SIM_WHOLE_BODY_UNAVAILABLE");
    this.#snapshot = await this.#backend.observe(this.#controller.signal);
    this.context.provide("clawspineTelemetry", this.telemetry);
    for (const tool of this.#definitions()) this.context.tools.register(tool);
    this.#started = true;
    this.#timer = setInterval(() => { void this.#poll(); }, 250); this.#timer.unref();
    await this.#poll();
  }

  #fresh(witness?: FreshnessWitness): boolean {
    const readMonotonicMs = monotonicNowMs();
    const age = monotonicCaptureAgeMs(this.#snapshot?.clock, readMonotonicMs);
    if (witness) Object.assign(witness, { snapshotAgeMs: age, readMonotonicMs, readAtMs: Date.now() });
    return !this.#maintenance && age !== undefined && age < 2000 && !!this.#snapshot?.streams.length
      && this.#snapshot.streams.every(stream => stream.healthy && Number.isFinite(stream.ageMs) && stream.ageMs >= 0 && stream.ageMs < stream.maxAgeMs);
  }

  #definitions(): ToolDefinition[] {
    const descriptions: Record<string, string> = {
      read_scene: "Privileged simulator scene catalogue, available only when the human enables privilegedInfo in ClawSpine Plugin Settings (default off). This is not sensor perception. Follow nextOffset for bounded pages. No private evaluator goals or robot action solution.",
      read_camera: "Read the actual binocular ego RGB camera. Prefer default resolution=half (960x540), eye=left for routine perception; request eye=right for stereo evidence or resolution=full (native 1920x1080) for fine detail. Both preserve the approximately 120x88.5 degree FOV with square pixels (fx=fy). Metadata reports measured per-eye calibration; custom rigs may differ. Match capture clock/sequence before triangulating a pair.",
      read_third_person: "Read actual current third-person simulator camera as an image. This additional development observation is explicitly allowed.",
      read_depth: "Read actual ego metric image-plane depth, eye=left (default) or right. Native depth is half RGB resolution per axis (960x540), same FOV; it is simulator measured depth, not stereo-matching output. Includes calibration and capture identity.",
      read_pose: "Read actual robot world position and orientation.",
      read_whole_body_state: "Read measured q/dq, link transforms, kinematics/Jacobians, contacts and actual controller capabilities including bodyPosture pelvis height / torso RPY, bounds, timing and units. No IK or task solution is supplied.",
      read_health_metrics: "Read actual runtime, stream and control evidence. Large results use JSON pointer pagination with this same tool.",
      execute_navigation: "Run the installed scene-independent navigation Low Reflex to a world pose; returns measured stop/release, never semantic task success.",
      execute_whole_body: "Execute upper-joint positions plus body-frame velocity and optional bodyPosture through the installed local controller. Read read_whole_body_state for its actual identity, supported references and units. Omitted joints/posture retain applied setpoints. Normal completion holds applied setpoints; cancel/error uses measured stop/drain.",
      execute_low_reflex: "Run a registered Python Low Reflex supplying upper targets, base velocity and optional bodyPosture per local tick; same actual controller and measured stop/Core release. Policy outputs may be prepared by workspace code; this local callback supplies robot references.",
      list_low_reflexes: "Read the body's actual registered Python Low Reflex versions, source digests and step interface.",
      register_low_reflex: "Load a Python .py sourcePath from the mounted robot workspace. Module exports step(observation, elapsed_s, parameters) -> {upperJointPositions, velocity, bodyPosture?}. Actual body control tick executes it; do not import this as a DSH .mjs file plugin. Versions bind at each action admission.",
      unregister_low_reflex: "Unregister a Python Low Reflex name/version for future actions; an admitted action retains its bound version until stop.",
      idle_robot: "Cancel current motion and wait for measured stop and Core release. Returns pending-drain after a bounded wait when release is unconfirmed; read health metrics for current state. Unlike emergency_stop, this does not permanently latch the native service.",
    };
    return Object.entries(descriptions).map(([name, description]) => ({ name,
      description: description + (name.startsWith("execute_") ? " If measured stop/release is delayed, returns pending-drain within maxDurationMs plus 5 seconds. This is not completion: physical ownership remains held and new motion is blocked until confirmed release; read health metrics for current state." : ""),
      parameters: name === "execute_whole_body" ? wholeBodySkillParameters : name === "execute_navigation" ? navigationSkillParameters
        : name === "execute_low_reflex" ? lowReflexParameters : name === "read_scene" ? readSceneParameters
          : name === "read_camera" || name === "read_depth" ? { type: "object", properties: {
              eye: { type: "string", enum: ["left", "right"], default: "left" },
              ...(name === "read_camera" ? { resolution: { type: "string", enum: ["half", "full"], default: "half" } } : {}) }, additionalProperties: false }
          : name === "read_health_metrics" || name === "read_whole_body_state" ? observationPageParameters
            : name === "register_low_reflex" ? { type: "object", properties: { name: string, sourcePath: string, description: { type: "string" } }, required: ["name", "sourcePath"], additionalProperties: false }
              : name === "unregister_low_reflex" ? { type: "object", properties: { name: string, version: string }, required: ["name"], additionalProperties: false } : EMPTY,
      timeoutMs: name.startsWith("execute_") || name === "idle_robot" ? 150000 : 30000,
      isConcurrencySafe: () => name.startsWith("read_") || name === "list_low_reflexes" || name === "idle_robot",
      output: { schema: { type: "object", properties: { canonical: {}, image: { type: "object", additionalProperties: true } }, required: ["canonical"], additionalProperties: false },
        render: (_args, value) => renderG1DshToolValue(value) },
      execute: async (args, exec) => this.#call(name, args, exec),
    }));
  }

  async #call(name: string, args: unknown, exec: ToolRunContext): Promise<unknown> {
    this.#robot.requireCaller(exec);
    let settings = this.#robot.getSettings();
    if (name === "read_scene" && !settings.privilegedInfo) throw new Error("ROBOT_PRIVILEGED_INFORMATION_DISABLED:Use permitted cameras, joint/odometry/contact sensors; the human can change Plugin Settings.");
    const channel = ({ read_camera: "rgb", read_depth: "depth", read_third_person: "thirdPerson", read_pose: "odometry" } as const)[name as "read_camera" | "read_depth" | "read_third_person" | "read_pose"];
    if (channel && !nativeObservationEnabled(settings, channel)) throw new Error(`ROBOT_OBSERVATION_DISABLED:${channel}`);
    if (name.startsWith("execute_")) {
      const value = args as Record<string, unknown>;
      const request = name === "execute_low_reflex" ? { reflex: { name: value.name,
        ...(value.version === undefined ? {} : { version: value.version }), parameters: value.parameters ?? {} }, durationMs: value.durationMs,
        ...(value.maxDurationMs === undefined ? {} : { maxDurationMs: value.maxDurationMs }) } : value;
      const budget = typeof value.maxDurationMs === "number" ? value.maxDurationMs : 30000;
      if (budget > (this.config.episodeTimeoutMs ?? 120000)) throw new Error("SIM_CONFIGURED_BUDGET_EXCEEDED");
      const invocation = this.#robot.invocation(exec, name, json(request), budget);
      const scope: SimExecutionScope = { robotId: this.config.robotId, pluginId: invocation.sourceAgentId,
        sessionId: invocation.sourceSessionId, invocation, native: true };
      const skill: SimSkill = name === "execute_navigation" ? "navigate" : "whole_body";
      const admission = createNativeSimAdmission(scope, skill, request, this.#ownerId, invocation.commandId);
      const startedAtMs = Date.now(); this.telemetry.startInvocation(invocation);
      const physical = this.skills.execute(admission, scope, exec.signal).then(receipt => {
        this.telemetry.finishInvocation({ ...invocation, status: "succeeded", canonicalJson: receipt, mediaRefs: [], finalResources: [],
          startedAtMs, completedAtMs: Date.now(), durationMs: Date.now() - startedAtMs });
        return receipt;
      }, error => {
        this.telemetry.finishInvocation({ ...invocation, status: "failed", errorCode: "EXECUTION_ERROR", reason: String(error), mediaRefs: [], finalResources: [],
          startedAtMs, completedAtMs: Date.now(), durationMs: Date.now() - startedAtMs }); throw error;
      });
      const receipt = await this.skills.waitForFeedback(physical, admission.deadlineMs + SIM_DRAIN_FEEDBACK_MS, exec.signal);
      return { canonical: permittedNativeReceipt(receipt, this.#robot.getSettings()) };
    }
    if (name === "idle_robot") return { canonical: await this.skills.waitForFeedback(
      this.skills.stop("Native agent requested idle").then(() => ({ controllerIdle: !this.skills.busy })),
      Date.now() + SIM_DRAIN_FEEDBACK_MS, exec.signal) };
    if (name === "list_low_reflexes") return { canonical: await this.#backend.json("/v1/low-reflexes", undefined, exec.signal) };
    if (name === "register_low_reflex" || name === "unregister_low_reflex") return { canonical: await this.#backend.json(
      `/v1/low-reflex/${name === "register_low_reflex" ? "register" : "unregister"}`, args, exec.signal) };
    if (["read_camera", "read_depth", "read_third_person"].includes(name)) {
      const selector = args as { eye?: "left" | "right"; resolution?: "half" | "full" };
      const frame = await this.#backend.readFrame(name === "read_camera" ? "rgb" : name === "read_depth" ? "depth" : "third_person", exec.signal,
        name === "read_third_person" ? {} : selector);
      const { cameraPose, ...withoutPose } = frame;
      if (channel && !nativeObservationEnabled(this.#robot.getSettings(), channel)) throw new Error(`ROBOT_OBSERVATION_DISABLED:${channel}`);
      return attachUnifiedSimFrame(nativeObservationEnabled(this.#robot.getSettings(), "odometry") ? frame : withoutPose, this.context.attachments, exec.signal);
    }
    this.#snapshot = await this.#backend.observe(exec.signal);
    settings = this.#robot.getSettings();
    if (name === "read_scene" && !settings.privilegedInfo) throw new Error("ROBOT_PRIVILEGED_INFORMATION_DISABLED");
    if (channel && !nativeObservationEnabled(settings, channel)) throw new Error(`ROBOT_OBSERVATION_DISABLED:${channel}`);
    if (name === "read_whole_body_state") {
      const snapshot = this.#snapshot as SimSnapshot & { robotLinks?: unknown; kinematics?: unknown; contacts?: unknown; bodyPosture?: unknown };
      const description = this.#description as SimDescription & { robotModel?: unknown };
      return { canonical: boundedJsonObservation(json({ ...permittedNativeObservation({ robotId: this.config.robotId, joints: snapshot.joints, pose: snapshot.pose,
        robotLinks: snapshot.robotLinks, kinematics: snapshot.kinematics, contacts: snapshot.contacts, robotContacts: snapshot.robotContacts, robotModel: description.robotModel,
        bodyPosture: snapshot.bodyPosture,
        sequence: snapshot.sequence, capturedAtMs: snapshot.capturedAtMs,
        simTimeS: snapshot.simTimeS, clock: snapshot.clock, execution: snapshot.execution }, settings), wholeBody: this.#description?.wholeBody }), args) };
    }
    if (name === "read_pose") { const pose = this.#snapshot.pose, q = pose.orientation; return { canonical: { ...json(pose), x: pose.position.x, y: pose.position.y,
      yaw_rad: Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)) } }; }
    if (name === "read_health_metrics") return { canonical: boundedJsonObservation(this.#evidence(), args) };
    // Keep the scene catalogue independent of large robot-model/Jacobian blocks.
    // Those are exposed, with complete pointer paging, by read_whole_body_state.
    return { canonical: nativeSceneView(this.#description!, permittedNativeObservation(this.#snapshot, settings) as unknown as SimSnapshot, args) };
  }

  async #poll(): Promise<void> {
    if (this.#polling || this.#maintenance || this.#controller.signal.aborted) return;
    this.#polling = true;
    try {
      this.#snapshot = await this.#backend.observe(this.#controller.signal);
      const witness: FreshnessWitness = {};
      const fresh = this.#fresh(witness);
      const healthy = fresh && !this.#robot.stoppedReason;
      if (this.safety.snapshot.state === "BOOTING") this.safety.recordBootHealthProbe({ healthy, topicsFresh: healthy,
        resourcesUnlocked: this.execution.activeCount === 0, previousInvocationsStopped: !this.skills.busy });
      if (this.skills.busy && !healthy) {
        this.#firstStale.record({ identity: this.skills.activeIdentity, snapshot: this.#snapshot,
          freshnessAccepted: fresh, maintenance: this.#maintenance, humanStopReason: this.#robot.stoppedReason, ...witness });
        await this.skills.requestStop("Actual simulator observations unavailable/stale or human stop");
      }
      const settings = this.#robot.getSettings();
      if (this.#provider) for (const kind of ["rgb", "third_person"] as const) {
        if (!nativeObservationEnabled(settings, kind === "rgb" ? "rgb" : "thirdPerson")) continue;
        try {
          const frame = await this.#backend.readFrame(kind, this.#controller.signal);
          if (!nativeObservationEnabled(this.#robot.getSettings(), kind === "rgb" ? "rgb" : "thirdPerson")) continue;
          const key = kind === "third_person" ? "third-person" : kind;
          if (frame.encoding !== "png" || this.#media.get(key)?.sequence === frame.sequence) continue;
          const published = this.#provider.publish({ robotId: this.config.robotId, kind: key, mediaType: "image/png", data: frame.bytes, ttlMs: 10000 });
          const previous = this.#media.get(key);
          this.#media.set(key, { ...published, kind: key, width: frame.width, height: frame.height, capturedAtMs: frame.capturedAtMs,
            clock: json(frame.clock), sequence: frame.sequence, cameraId: frame.frame, simTimeS: frame.simTimeS ?? null,
            ...(frame.eye ? { eye: frame.eye } : {}), ...(frame.fov ? { fov: frame.fov } : {}),
            ...(frame.intrinsics ? { intrinsics: frame.intrinsics } : {}), ...(frame.resolution ? { resolution: frame.resolution } : {}) });
          if (typeof previous?.url === "string") { const url = previous.url; setTimeout(() => this.#provider?.revoke(url), 2000).unref(); }
        } catch { /* Never invent replacement frames. */ }
      }
      if (this.#provider && this.#description?.cameraKinds.includes("depth") && nativeObservationEnabled(settings, "depth") && Date.now() - this.#lastDepthPollMs > 1000) {
        this.#lastDepthPollMs = Date.now();
        await this.#publishDepth();
      }
      this.telemetry.refresh();
    } catch (error) { this.#lastError = String(error); if (this.skills.busy) await this.skills.requestStop("Simulation transport failed"); }
    finally { this.#polling = false; }
  }

  async #publishDepth(): Promise<void> {
    const provider = this.#provider;
    if (!provider) return;
    try {
      const frame = await this.#backend.readFrame("depth", this.#controller.signal);
      if (this.#media.get("depth")?.sequence !== frame.sequence && nativeObservationEnabled(this.#robot.getSettings(), "depth")) {
        const depthRangeM = frame.encoding === "png" ? undefined : depthVisualizationRange(frame);
        const data = frame.encoding === "png" ? frame.bytes : (await encodeG1LiveImage("get_camera_depth", {
          width: frame.width, height: frame.height, encoding: frame.encoding, timestamp_ms: frame.capturedAtMs,
          step: frame.width * (frame.encoding === "16UC1" ? 2 : 4), is_bigendian: 0,
          raw_data_base64: Buffer.from(frame.bytes).toString("base64"), near_m: depthRangeM!.near, far_m: depthRangeM!.far,
        }, this.#controller.signal)).data;
        if (!nativeObservationEnabled(this.#robot.getSettings(), "depth")) return;
        const previous = this.#media.get("depth");
        const published = provider.publish({ robotId: this.config.robotId, kind: "depth", mediaType: "image/png", data, ttlMs: 10000 });
        this.#media.set("depth", { ...published, kind: "depth", width: frame.width, height: frame.height,
          capturedAtMs: frame.capturedAtMs, sequence: frame.sequence, clock: json(frame.clock), cameraId: frame.frame,
          simTimeS: frame.simTimeS ?? null, ...(depthRangeM ? { depthRangeM } : {}), ...(frame.intrinsics ? { intrinsics: frame.intrinsics } : {}) });
        if (typeof previous?.url === "string") { const url = previous.url; setTimeout(() => provider.revoke(url), 2000).unref(); }
      }
    } catch (error) { this.#pointCloudError = `Depth unavailable: ${String(error)}`; }
    try {
      const cloud = await this.#backend.json<{ points: number[][]; cameraPoints: number[][]; colors?: number[][]; sequence: number;
        capturedAtMs: number; frameId?: string; stride?: number; clock?: unknown; intrinsics?: JsonObject; cameraPose?: JsonObject }>("/v1/pointcloud", undefined, this.#controller.signal);
      const settings = this.#robot.getSettings();
      if (!nativeObservationEnabled(settings, "depth")) return;
      const points = nativeObservationEnabled(settings, "odometry") ? cloud.points : cloud.cameraPoints;
      if (!Array.isArray(points) || !points.length || points.length > 10000 || points.some(point => point.length !== 3 || point.some(value => !Number.isFinite(value)))) {
        throw new Error("SIM_POINTCLOUD_INVALID_OR_EMPTY");
      }
      const colors = nativeObservationEnabled(settings, "rgb") && Array.isArray(cloud.colors) && cloud.colors.length === points.length ? cloud.colors : undefined;
      const bytes = new Uint8Array(points.length * (colors ? 15 : 12)), view = new DataView(bytes.buffer);
      points.forEach((point, index) => point.forEach((value, axis) => view.setFloat32(index * 12 + axis * 4, value, true)));
      if (colors) colors.forEach((color, index) => color.forEach((value, axis) => { if (axis < 3) bytes[points.length * 12 + index * 3 + axis] = Math.max(0, Math.min(255, Math.round(value))); }));
      const published = provider.publish({ robotId: this.config.robotId, kind: "point-cloud", mediaType: POINT_CLOUD_MEDIA_TYPE, data: bytes, ttlMs: 10000 });
      const previous = this.#pointCloud;
      this.#pointCloud = { ...published, pointCount: points.length, hasColor: !!colors, sequence: cloud.sequence,
        capturedAtMs: cloud.capturedAtMs, frame: nativeObservationEnabled(settings, "odometry") ? "world" : "camera-optical", stride: cloud.stride ?? 1,
        ...(cloud.intrinsics ? { intrinsics: cloud.intrinsics } : {}),
        ...(nativeObservationEnabled(settings, "odometry") && cloud.cameraPose ? { cameraPose: cloud.cameraPose } : {}) };
      if (typeof previous?.url === "string") { const url = previous.url; setTimeout(() => provider.revoke(url), 2000).unref(); }
      this.#pointCloudError = undefined;
    } catch (error) {
      if (typeof this.#pointCloud?.url === "string") provider.revoke(this.#pointCloud.url);
      this.#pointCloud = undefined; this.#pointCloudError = `Measured depth point cloud unavailable: ${String(error)}`;
    }
  }

  #evidence(): JsonObject {
    const settings = this.#robot.getSettings();
    return json({ simulation: true, robotId: this.config.robotId, controller: this.#description?.policy,
      ...(settings.privilegedInfo ? { scene: this.#description?.scene } : {}),
      snapshot: permittedNativeObservation(this.#snapshot, settings), observationSettings: settings.observations, privilegedInfo: settings.privilegedInfo,
      core: { executionBusy: this.skills.busy, activeCount: this.execution.activeCount, resourceLocks: this.execution.arbitrator.snapshot() },
      safety: { ...this.safety.snapshot, humanStop: this.#robot.stopSource === "human" ? this.#robot.stoppedReason : null,
        stopSource: this.#robot.stopSource ?? null, stoppedReason: this.#robot.stoppedReason ?? null,
        policy: "Human rules always injected; no mandatory HR hierarchy or semantic risk classifier; not a hardened safety boundary." }, lastError: this.#lastError ?? null });
  }
  #projection() {
    const settings = this.#robot.getSettings(), snapshot = permittedNativeObservation(this.#snapshot, settings);
    return { synchronized: this.#started && this.#fresh(), state: json({ pose: snapshot.pose, joints: snapshot.joints,
      media: Object.fromEntries(this.#media), safety: { ...this.safety.snapshot, humanStop: this.#robot.stopSource === "human" ? this.#robot.stoppedReason : null,
        stopSource: this.#robot.stopSource ?? null, stoppedReason: this.#robot.stoppedReason ?? null },
      simulatorStreams: this.#snapshot?.streams.map(stream => ({ name: stream.name, ageMs: stream.ageMs, status: stream.healthy ? "healthy" : "stale" })),
      resourceLocks: this.execution.arbitrator.snapshot().flatMap(lease => lease.resources.map(resource => ({ resource, holderCommandId: lease.commandId,
        priorityTier: lease.priorityTier, preemptible: lease.preemptible }))),
      pointCloud: this.#pointCloud, pointCloudUnavailableReason: !nativeObservationEnabled(settings, "depth") ? "Depth observation disabled in Plugin Settings" : this.#pointCloudError,
      blackboard: { arena: { ...(settings.privilegedInfo ? { scene: this.#description?.scene } : {}), policy: this.#description?.policy, execution: snapshot.execution,
        simTimeS: this.#snapshot?.simTimeS, lastError: this.#lastError ?? null } } }) };
  }
  readonly stop = async (reason = "Human requested stop"): Promise<void> => {
    this.safety.transition({ type: "emergency_stop", reason });
    await this.skills.stop(reason); this.telemetry.refresh();
  };
  readonly recover = async ({ reason, restart }: RobotRecoveryRequest): Promise<JsonObject> => {
    this.#maintenance = true;
    try {
      const draining = this.skills.stop(reason);
      if (restart) {
        // Simulation reset may deliberately terminate an irrecoverable body.
        // First offer normal physical drain; expiry alone releases nothing.
        const grace = new AbortController();
        try { await Promise.race([draining, delay(5000, undefined, { signal: grace.signal })]); }
        finally { grace.abort(); }
        this.skills.suspendForSimulationReset(reason);
      } else {
        await draining;
        if (this.skills.busy || this.execution.activeCount) throw new Error("SIM_RECOVERY_RESOURCES_NOT_RELEASED");
      }
      while (this.#polling) await delay(10, undefined, { signal: this.#controller.signal });
      let receipt: JsonObject = {};
      if (restart) {
        this.#snapshot = undefined;
        for (const media of this.#media.values()) if (typeof media.url === "string") this.#provider?.revoke(media.url);
        this.#media.clear(); this.telemetry.refresh();
        if (typeof this.#pointCloud?.url === "string") this.#provider?.revoke(this.#pointCloud.url);
        this.#pointCloud = undefined;
        try { receipt = await restart(); }
        catch (error) {
          const failed = (error as { simulationResetReceipt?: JsonObject }).simulationResetReceipt;
          if (failed?.previousBodyTerminated === true) await this.skills.terminateForSimulationReset(reason);
          throw error;
        }
        if (receipt.previousBodyTerminated !== true) throw new Error("SIM_RESET_TERMINATION_UNVERIFIED");
        await this.skills.terminateForSimulationReset(reason);
        if (this.skills.busy || this.execution.activeCount) throw new Error("SIM_RECOVERY_RESOURCES_NOT_RELEASED");
        this.#description = await this.#backend.connect(this.#controller.signal, { acceptRestartedClock: true });
        if (this.#description.robotId !== this.config.robotId || !this.#description.skills.includes("whole_body")) throw new Error("SIM_RESTART_BINDING_MISMATCH");
      }
      this.#snapshot = await this.#backend.observe(this.#controller.signal);
      // Re-use existing BOOTING health checks; never manufacture ACTIVE.
      this.safety.transition({ type: "emergency_stop", reason: "Explicit recovery revalidation" });
      this.safety.transition({ type: "manual_reset", reason });
      this.#lastError = undefined;
      return json({ ...receipt, controllerIdle: !this.skills.busy, resourcesReleased: this.execution.activeCount === 0,
        safetyState: this.safety.snapshot.state, healthValidationPending: true, sceneReset: !!restart,
        lowReflexRegistrationsReset: !!restart });
    } finally { this.#maintenance = false; this.telemetry.refresh(); }
  };
  readonly dispose = async (): Promise<void> => {
    if (this.#disposed) return; this.#disposed = true;
    if (this.#timer) clearInterval(this.#timer);
    await this.skills.stop("Native simulator plugin disposed");
    this.#controller.abort(); this.execution.dispose(); this.telemetry.close(); await this.#backend.close();
  };
}
