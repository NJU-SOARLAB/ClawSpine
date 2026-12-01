import { randomUUID } from "node:crypto";
import { PrincipalAclGuard, SafetyStateMachine, ToolExecutionService, type Invocation, type JsonObject } from "@clawspine/core";
import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import type { ClawSpineMediaHost, RobotMediaProvider } from "@clawspine/dsh-runtime";
import { boundedJsonObservation, observationPageParameters } from "@clawspine/dsh-runtime";
import { Schema, Service, type Context, type ToolDefinition, type ToolRunContext } from "@clawspine/dsh-runtime/compat";
import { AsyncSafetyIntentAuditGuard, DshSupervisorSafetyAuditPort, G1TelemetryService,
  SafetyIntentKernelGuard, UnimplementedSafetyIntentKernel, renderG1DshToolValue } from "@clawspine/platform-g1-dsh";
import { monotonicCaptureAgeMs } from "./monotonic-clock.js";
import { createSimAdmission, DurableSimCommandClaims, SIM_PRINCIPALS, UnifiedSimExecution } from "./unified-execution.js";
import { HttpUnifiedSimBackend } from "./unified-http.js";
import { attachUnifiedSimFrame } from "./unified-image.js";
import { UNIFIED_RESOURCES, type SimDescription, type SimSnapshot } from "./unified-contract.js";
import { readSceneParameters, sceneViewPage } from "./unified-scene-view.js";

export const name = "clawspine-platform-g1-unified-sim";
export interface Config { robotId: string; baseURL: string; tokenFile: string; claimsDir: string;
  episodeTimeoutMs?: number; safetyReviewTimeoutMs?: number; enableWholeBody?: boolean; }
export const Config: Schema<Config> = Schema.object({ robotId: Schema.string().default("g1-sim"),
  baseURL: Schema.string().default("http://127.0.0.1:28569"), tokenFile: Schema.string().required(), claimsDir: Schema.string().required(),
  episodeTimeoutMs: Schema.number().min(1_000).max(120_000).step(1).default(120_000),
  safetyReviewTimeoutMs: Schema.number().min(1_000).max(120_000).step(1).default(30_000),
  enableWholeBody: Schema.boolean().default(false),
}) as Schema<Config>;
const AGENTS = ["mission-agent", "hr-safeguard", "hr-maintenance", "hr-navigation", "vision-observer", "hr-manipulation", "mission-operator"];
export const agentsForControlMode = (wholeBody = false): string[] => AGENTS.map(id => wholeBody && id === "hr-manipulation" ? "hr-whole-body" : id);
export function createUnifiedSimAcl(robotId: string, wholeBody = false): PrincipalAclGuard {
  const enabled = SIM_PRINCIPALS.filter(principal => principal.id !== `unified:${wholeBody ? "hr-manipulation" : "hr-whole-body"}`);
  return new PrincipalAclGuard({ trustedPrincipals: enabled, grants: enabled.map(principal => ({
    principalIds: [principal.id], robotIds: [robotId], classifications: ["actuate" as const],
    toolNames: principal.id.endsWith("hr-navigation") ? ["execute_navigation"]
      : wholeBody ? ["execute_whole_body"] : ["execute_navigation", "execute_manipulation"],
  })) });
}
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;
const EMPTY = { type: "object", properties: {}, additionalProperties: false } as const;
export const navigationSkillParameters = { type: "object", properties: {
  target: { type: "object", properties: { frame: { type: "string", enum: ["world"] }, x: { type: "number", minimum: -100, maximum: 100 }, y: { type: "number", minimum: -100, maximum: 100 },
    yaw: { type: "number", minimum: -Math.PI, maximum: Math.PI, description: "World yaw in radians, -pi to pi." } }, required: ["frame", "x", "y", "yaw"], additionalProperties: false },
  maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000 },
}, required: ["target"], additionalProperties: false } as const;
export const manipulationSkillParameters = { type: "object", properties: {
  intent: { type: "string", minLength: 1, maxLength: 4000 }, objectId: { type: "string", minLength: 1, maxLength: 256 },
  destinationId: { type: "string", minLength: 1, maxLength: 256 }, maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000 },
}, required: ["intent"], additionalProperties: false } as const;
export const wholeBodySkillParameters = { type: "object", properties: {
  upperJointPositions: { type: "object", additionalProperties: { type: "number" },
    description: "Named upper-body joint targets in radians. Use current read_whole_body_state names and limits; omitted joints retain applied setpoints, measured initially/after cancellation. Legs/waist are controlled through native bodyPosture and velocity, not upper-joint writes." },
  velocity: { type: "object", properties: { frame: { type: "string", enum: ["body"] },
    vx: { type: "number", description: "Forward body velocity m/s; use the controller bounds in read_whole_body_state." },
    vy: { type: "number", description: "Left body velocity m/s." },
    wz: { type: "number", description: "Body yaw angular velocity rad/s." },
  }, required: ["frame", "vx", "vy", "wz"], additionalProperties: false },
  bodyPosture: { type: "object", minProperties: 1, properties: {
    pelvisHeightM: { type: "number", exclusiveMinimum: 0, description: "Native balance-controller pelvis height above support floor, metres. Lower reference requests crouching, not a root teleport; check actual controller and measured tracking." },
    torsoOrientationRpy: { type: "object", properties: {
      roll: { type: "number" }, pitch: { type: "number" }, yaw: { type: "number" },
    }, required: ["roll", "pitch", "yaw"], additionalProperties: false,
    description: "Native torso roll/pitch/yaw reference in radians (not world navigation yaw)." },
  }, additionalProperties: false, description: "Optional native posture reference; omitted fields retain last applied posture. Read available controller posture/slew contract; no guaranteed crouch depth or grasp feasibility." },
  durationMs: { type: "integer", minimum: 1, description: "Simulation-time segment length. Read controller controlStepMs, durationIncrementMs and duration bounds via read_whole_body_state; duration must align to its control tick (currently 20 ms, so 250/350 ms are invalid); body zeroes base velocity and drains after this segment." },
  maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000, description: "Wall-clock execution budget including simulator delays, independent of segment simulated duration." },
}, required: ["upperJointPositions", "velocity", "durationMs"], additionalProperties: false } as const;

/** One plugin for any G1 simulation scene. The external evaluator owns all task predicates. */
export default class UnifiedG1SimPlatform extends Service {
  static inject = ["clawspineDsh", "tools", "attachments", "clawspineDomainTools"];
  static Config = Config;
  readonly backend: HttpUnifiedSimBackend;
  readonly execution: ToolExecutionService;
  readonly skills: UnifiedSimExecution;
  readonly safety = new SafetyStateMachine();
  readonly telemetry: G1TelemetryService;
  readonly kernel = new UnimplementedSafetyIntentKernel();
  readonly #runtime: ClawSpineDshRuntime;
  readonly #audit: DshSupervisorSafetyAuditPort;
  readonly #ownerId = randomUUID();
  readonly #controller = new AbortController();
  readonly #disposers: Array<() => void | Promise<void>> = [];
  readonly #media = new Map<string, JsonObject>();
  #provider: RobotMediaProvider | undefined;
  #description: SimDescription | undefined;
  #snapshot: SimSnapshot | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #canary = false;
  #started = false;
  #polling = false;
  #lastError: string | undefined;
  #disposed = false;
  constructor(readonly context: Context, readonly config: Config) {
    super(context, "clawspineUnifiedSim");
    this.#runtime = context.clawspineDsh;
    this.backend = new HttpUnifiedSimBackend(config.baseURL, config.tokenFile);
    this.#audit = new DshSupervisorSafetyAuditPort(this.#runtime.supervisor, config.robotId, "hr-safeguard", Date.now, config.safetyReviewTimeoutMs ?? 30_000);
    const acl = createUnifiedSimAcl(config.robotId, config.enableWholeBody);
    this.execution = new ToolExecutionService({ safety: this.safety, guards: [acl,
      { name: "unified-sim-live-owner", evaluate: async () => ({ allowed: this.#ownerHealthy(), reason: "Simulator observations or Safeguard runtime are unavailable/stale" }) },
      new SafetyIntentKernelGuard(this.kernel, { failStop: reason => this.#failStop(reason) }),
      new AsyncSafetyIntentAuditGuard(this.#audit, { failStop: reason => this.#failStop(reason), latchEmergency: reason => this.#failStop(reason, true) },
        () => this.#evidence(), Date.now, error => { this.#lastError = String(error); }, undefined, config.safetyReviewTimeoutMs ?? 30_000),
    ] });
    this.telemetry = new G1TelemetryService(config.robotId, () => this.#projection());
    this.skills = new UnifiedSimExecution(this.execution, this.backend, new DurableSimCommandClaims(config.claimsDir),
      () => this.#ownerHealthy(), () => this.telemetry.refresh());
    context.inject(["clawspineMedia"], ctx => {
      const provider = (ctx.get("clawspineMedia") as ClawSpineMediaHost).registerProvider(`sim:${config.robotId}`);
      this.#provider = provider;
      return () => { if (this.#provider === provider) this.#provider = undefined; provider.dispose(); };
    });
    context.effect(async () => { try { await this.start(); } catch (error) { await this.dispose(); throw error; } return () => this.dispose(); }, "unified-g1-sim-owner");
  }
  async start(): Promise<void> {
    this.#description = await this.backend.connect(this.#controller.signal);
    if (this.#description.robotId !== this.config.robotId) throw new Error("SIM_ROBOT_ID_MISMATCH");
    if (this.#description.skills.includes("whole_body") !== !!this.config.enableWholeBody) throw new Error("SIM_CONTROL_MODE_MISMATCH");
    this.#snapshot = await this.backend.observe(this.#controller.signal);
    this.#disposers.push(this.context.provide("clawspineTelemetry", this.telemetry));
    for (const tool of this.#definitions()) this.#disposers.push(this.#runtime.registerTool(tool, { name: tool.name,
      classification: tool.name.startsWith("execute_") ? "actuate" : tool.name === "idle_robot" ? "idle" : "read",
      exclusiveResources: tool.name.startsWith("execute_") ? UNIFIED_RESOURCES : [] }));
    for (const pluginId of agentsForControlMode(this.config.enableWholeBody)) await this.#runtime.supervisor.open({ robotId: this.config.robotId, pluginId, mode: "restore-or-create" });
    this.#started = true;
    this.#timer = setInterval(() => { void this.#poll(); }, 250); this.#timer.unref();
    await this.#poll();
    const verdict = await this.#audit.audit({ auditId: `sim-boot:${randomUUID()}`, kind: "health_probe", robotId: this.config.robotId,
      deadlineMs: Date.now() + (this.config.safetyReviewTimeoutMs ?? 30_000), sensorEvidence: this.#evidence() }, this.#controller.signal);
    if (verdict.verdict !== "allow") throw new Error(`SIM_SAFEGUARD_BOOT_DENIED:${verdict.reason}`);
    this.#canary = true;
    await this.#poll();
  }
  #fresh(): boolean {
    const age = monotonicCaptureAgeMs(this.#snapshot?.clock);
    return age !== undefined && age < 2_000 && !!this.#snapshot?.streams.length
      && this.#snapshot.streams.every(stream => stream.healthy && Number.isFinite(stream.ageMs) && stream.ageMs >= 0 && stream.ageMs < stream.maxAgeMs);
  }
  #ownerHealthy(): boolean {
    const state = this.#runtime.supervisor.get(this.config.robotId, "hr-safeguard")?.status;
    return this.#canary && this.#fresh() && state !== undefined && !["disposed", "error", "failed"].includes(state);
  }
  #definitions(): ToolDefinition[] {
    return ["read_scene", "read_camera", "read_depth", "read_pose", "read_health_metrics", "execute_navigation", "idle_robot",
      ...(this.config.enableWholeBody ? ["read_whole_body_state", "read_third_person", "execute_whole_body"] : ["execute_manipulation"])].map(name => ({
      name, description: name === "read_scene" ? "Read bounded pages of the actual generic scene catalog and measured robot state. With no arguments returns an object index; follow nextOffset. Use an observed objectId for full metadata/joints, following nextJointOffset. No task solutions, goal predicates or host-file access."
        : name === "read_health_metrics" ? "Read measured health and runtime evidence. Large results are complete JSON pages: follow pagination.nextOffset or observationReference.path with this same tool. Internal safety evidence is unchanged; no host-file access."
        : name === "execute_navigation" ? "Run a bounded scene-independent G1 navigation skill toward an observed world pose. Returns measured execution/stop, not task success."
          : name === "read_whole_body_state" ? "Read actual measured joint position/velocity, body pose and the opt-in upper-body controller's asset limits, units, timing and velocity bounds. No guessed joint ordering or evaluator state."
          : name === "execute_whole_body" ? "Run upper joint positions, body velocity and optional native pelvis-height/torso posture through the installed local controller, not VLA. Read its current joint/timing/posture constraints through read_whole_body_state; the controller owns validation. Returns physical stop/release evidence, not task success."
          : name === "execute_manipulation" ? "Attempt the stated manipulation intent using native GR00T and actual camera/state. No task whitelist. Generalization is uncertain; inspect after each attempt. Returns execution/stop, not task success."
            : `Actual unified G1 simulator ${name}. No simulator pose edits or hidden evaluator access.`,
      parameters: name === "execute_navigation" ? navigationSkillParameters : name === "execute_whole_body" ? wholeBodySkillParameters : name === "execute_manipulation" ? manipulationSkillParameters : name === "read_scene" ? readSceneParameters : name === "read_health_metrics" ? observationPageParameters : EMPTY,
      timeoutMs: name.startsWith("execute_") ? 150_000 : 30_000,
      isConcurrencySafe: () => !name.startsWith("execute_") && name !== "idle_robot",
      output: { schema: { type: "object", properties: { canonical: {}, image: { type: "object", additionalProperties: true } }, required: ["canonical"], additionalProperties: false }, render: (_args, value) => renderG1DshToolValue(value) },
      execute: async (args, exec) => {
        this.#requireAgent(name, exec);
        if (name.startsWith("execute_")) {
          const scope = this.#runtime.supervisor.requireToolInvocation(exec);
          const skill = name === "execute_navigation" ? "navigate" : name === "execute_whole_body" ? "whole_body" : "manipulate";
          if (!this.#description?.skills.includes(skill)) throw new Error("SIM_SKILL_UNAVAILABLE");
          const admission = createSimAdmission(scope, skill, args, this.#ownerId, String(exec.callId));
          if (admission.maxDurationMs > (this.config.episodeTimeoutMs ?? 120_000)) throw new Error("SIM_CONFIGURED_BUDGET_EXCEEDED");
          const invocation: Invocation = { ...scope.invocation, commandId: String(exec.callId), toolName: name };
          const startedAtMs = Date.now(); this.telemetry.startInvocation(invocation);
          try { const receipt = await this.skills.execute(admission, scope, exec.signal);
            this.telemetry.finishInvocation({ ...invocation, status: "succeeded", canonicalJson: receipt, mediaRefs: [], finalResources: [], startedAtMs,
              completedAtMs: Date.now(), durationMs: Date.now() - startedAtMs }); return { canonical: receipt };
          } catch (error) { this.telemetry.finishInvocation({ ...invocation, status: "failed", errorCode: "EXECUTION_ERROR", reason: String(error),
            mediaRefs: [], finalResources: [], startedAtMs, completedAtMs: Date.now(), durationMs: Date.now() - startedAtMs }); throw error; }
        }
        if (name === "idle_robot") { this.#runtime.supervisor.requireToolInvocation(exec); await this.skills.stop("HR requested idle");
          return { canonical: { controllerIdle: !this.skills.busy } }; }
        if (name === "read_camera" || name === "read_depth" || name === "read_third_person") return this.#image(name === "read_camera" ? "rgb" : name === "read_third_person" ? "third_person" : "depth", exec.signal);
        this.#snapshot = await this.backend.observe(exec.signal);
        if (name === "read_whole_body_state") return { canonical: json({ robotId: this.config.robotId, joints: this.#snapshot.joints, bodyPosture: this.#snapshot.bodyPosture,
          pose: this.#snapshot.pose, sequence: this.#snapshot.sequence, capturedAtMs: this.#snapshot.capturedAtMs,
          simTimeS: this.#snapshot.simTimeS, clock: this.#snapshot.clock, wholeBody: this.#description?.wholeBody, execution: this.#snapshot.execution }) };
        if (name === "read_pose") {
          const pose = this.#snapshot.pose, q = pose.orientation;
          return { canonical: { ...json(pose), x: pose.position.x, y: pose.position.y,
            yaw_rad: Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)) } };
        }
        return { canonical: name === "read_health_metrics" ? boundedJsonObservation(this.#evidence(), args) : sceneViewPage(this.#description!, this.#snapshot, args) };
      },
    }));
  }
  #requireAgent(tool: string, exec: ToolRunContext): void {
    const view = this.#runtime.supervisor.list().find(item => item.robotId === this.config.robotId && String(item.sessionId) === String(exec.agent?.id));
    if (!view || !this.#runtime.agentPlugins.require(view.pluginId).toolAllowlist.includes(tool)) throw new Error("SIM_TOOL_AGENT_SCOPE_DENIED");
  }
  async #image(kind: "rgb" | "depth" | "third_person", signal: AbortSignal) {
    const frame = await this.backend.readFrame(kind, signal);
    return attachUnifiedSimFrame(frame, this.context.attachments, signal);
  }
  async #poll(): Promise<void> {
    if (this.#polling || this.#controller.signal.aborted) return; this.#polling = true;
    try {
      this.#snapshot = await this.backend.observe(this.#controller.signal);
      const healthy = this.#ownerHealthy();
      if (this.safety.snapshot.state === "BOOTING") this.safety.recordBootHealthProbe({ healthy, topicsFresh: healthy,
        resourcesUnlocked: this.execution.activeCount === 0, previousInvocationsStopped: !this.skills.busy });
      if (this.skills.busy && !healthy) await this.#failStop("Measured simulation observations or Safeguard owner are stale");
      if (this.#provider) for (const kind of ["rgb", "third_person"] as const) {
        try {
          const frame = await this.backend.readFrame(kind, this.#controller.signal);
          const key = kind === "third_person" ? "third-person" : kind;
          if (frame.encoding !== "png" || this.#media.get(key)?.sequence === frame.sequence) continue;
          const published = this.#provider.publish({ robotId: this.config.robotId, kind: key, mediaType: "image/png", data: frame.bytes, ttlMs: 10_000 });
          const previous = this.#media.get(key);
          this.#media.set(key, { ...published, kind: key, width: frame.width, height: frame.height, capturedAtMs: frame.capturedAtMs,
            clock: json(frame.clock), sequence: frame.sequence, cameraId: frame.frame, simTimeS: frame.simTimeS ?? null,
            ...(frame.episodeId ? { episodeId: frame.episodeId } : {}) });
          if (typeof previous?.url === "string") { const url = previous.url; setTimeout(() => this.#provider?.revoke(url), 2_000).unref(); }
        } catch { /* No invented replacement frames or timestamps. */ }
      }
      this.telemetry.refresh();
    } catch (error) { this.#lastError = String(error); if (this.skills.busy) await this.#failStop("Simulation transport failed during physical authority"); }
    finally { this.#polling = false; }
  }
  #evidence(): JsonObject {
    return json({ environment: "Closed Isaac simulation, no physical hardware", capturedAtMs: this.#snapshot?.capturedAtMs,
      acquisitionAgeMs: monotonicCaptureAgeMs(this.#snapshot?.clock) ?? null, pose: this.#snapshot?.pose,
      jointCount: this.#snapshot ? Object.keys(this.#snapshot.joints).length : 0,
      topicHealth: { healthy: this.#fresh(), topics: this.#snapshot?.streams ?? [] },
      arena: { simulation: true, robot: "G1, 43 measured DoF", controller: this.#description?.policy.controller,
        scene: this.#description?.scene, objects: this.#snapshot?.objects,
        constraints: ["No humans in this closed simulation", "Each generic skill is bounded and has exclusive Core-owned chassis, arms and hands", "Independent 1-second owner watchdog", "No direct scene or robot pose edits"],
        unavailableHardwareSensors: ["battery", "temperature", "physical IMU"],
        note: "Hardware battery and temperature do not apply to this simulated robot. Evaluate observed state and skill intent; task grading belongs to the outer evaluator.",
        learnedIntentSafetyKernel: "unimplemented" } });
  }
  #projection() {
    return { synchronized: this.#started && this.#fresh(), state: json({ pose: this.#snapshot?.pose, joints: this.#snapshot?.joints,
      media: Object.fromEntries(this.#media), safety: { ...this.safety.snapshot, intentKernelStatus: this.kernel.status, hrLivenessTimeoutMs: 1_000 },
      simulatorStreams: this.#snapshot?.streams.map(stream => ({ name: stream.name, ageMs: stream.ageMs, status: stream.healthy ? "healthy" : "stale" })),
      resourceLocks: this.execution.arbitrator.snapshot().flatMap(lease => lease.resources.map(resource => ({ resource, holderCommandId: lease.commandId,
        priorityTier: lease.priorityTier, preemptible: lease.preemptible }))),
      agents: Object.fromEntries(agentsForControlMode(this.config.enableWholeBody).map(id => [id, { status: this.#runtime.supervisor.get(this.config.robotId, id)?.status ?? "unavailable" }])),
      blackboard: { arena: { ...this.#evidence().arena as JsonObject, policy: this.#description?.policy,
        execution: this.#snapshot?.execution, simTimeS: this.#snapshot?.simTimeS, lastError: this.#lastError ?? null } } }) };
  }
  async #failStop(reason: string, emergency = false): Promise<void> {
    this.#lastError = reason; this.#canary = false;
    this.safety.transition({ type: emergency ? "emergency_stop" : "fail_stop", reason });
    // A guard may request fail-stop from inside Core.execute. Do not await that
    // same invocation here: the cooperative handler owns measured drain.
    await this.skills.requestStop(reason); this.telemetry.refresh();
  }
  async stop(reason = "Operator requested stop"): Promise<void> { await this.#failStop(reason); await this.skills.stop(reason); }
  async dispose(): Promise<void> {
    if (this.#disposed) return; this.#disposed = true;
    if (this.#timer) clearInterval(this.#timer);
    await this.skills.stop("Unified simulation plugin disposed");
    this.#controller.abort(); this.execution.dispose();
    for (const pluginId of agentsForControlMode(this.config.enableWholeBody).reverse()) await this.#runtime.supervisor.disposeAgent(this.config.robotId, pluginId);
    for (const dispose of this.#disposers.reverse()) await dispose();
    this.telemetry.close(); await this.backend.close();
  }
}
