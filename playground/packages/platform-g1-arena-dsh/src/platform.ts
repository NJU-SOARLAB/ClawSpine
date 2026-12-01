import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { PrincipalAclGuard, SafetyStateMachine, ToolExecutionService, type JsonObject,
  type Invocation, type ToolDescriptor } from "@clawspine/core";
import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import type { ClawSpineMediaHost, RobotMediaProvider } from "@clawspine/dsh-runtime";
import { Schema, Service, type Context, type ToolDefinition, type ToolRunContext } from "@clawspine/dsh-runtime/compat";
import { AsyncSafetyIntentAuditGuard, DshSupervisorSafetyAuditPort, G1TelemetryService,
  SafetyIntentKernelGuard, UnimplementedSafetyIntentKernel, attachG1Image, renderG1DshToolValue } from "@clawspine/platform-g1-dsh";
import { ARENA_PROTOCOL, ARENA_RESOURCES, drainJson, type ArenaAdmission,
  type ArenaEpisodeIdentity, type ArenaGoal, type ArenaSnapshot } from "./backend-port.js";
import { ArenaHttpError, HttpArenaBackend } from "./http-backend.js";
import { ArenaLifecycleFaults, awaitMeasuredArenaDrain } from "./lifecycle-faults.js";
import { DurableArenaClaims } from "./durable-claims.js";
import { arenaAuthoredSceneContext } from "./scene-grounding.js";
import { ArenaObservationHealth, observeArenaTransport } from "./observation-health.js";
import { monotonicCaptureAgeMs, monotonicNowMs } from "./monotonic-clock.js";
import { ArenaCoreReceiptFinalizer, ArenaFinalizationLatch, createArenaAdmission } from "./receipt-finalizer.js";

export const name = "clawspine-platform-g1-arena-dsh";
export interface Config {
  robotId: string; baseURL: string; tokenFile: string; claimsDir: string;
  episodeTimeoutMs?: number; safetyReviewTimeoutMs?: number; agents?: string[];
}
export const Config: Schema<Config> = Schema.object({
  robotId: Schema.string().default("g1-arena"), baseURL: Schema.string().default("http://127.0.0.1:28559"),
  tokenFile: Schema.string().required(), claimsDir: Schema.string().required(),
  episodeTimeoutMs: Schema.number().min(10_000).max(600_000).step(1).default(600_000),
  safetyReviewTimeoutMs: Schema.number().min(1_000).max(120_000).step(1).default(30_000),
  agents: Schema.array(Schema.string()).default(["mission-agent", "hr-safeguard", "hr-maintenance", "hr-manipulation", "mission-operator"]),
}) as Schema<Config>;

const PRINCIPAL = Object.freeze({ id: "arena:hr-manipulation", kind: "agent" as const, roles: ["arena-manipulation"] });
const TOOL_SCHEMA = { type: "object", additionalProperties: false } as const;
const goalSchema = { type: "object", properties: Object.fromEntries(["taskId", "objectId", "sourceId", "destinationId"]
  .map((field) => [field, { type: "string" }])), required: ["taskId", "objectId", "sourceId", "destinationId"], additionalProperties: false } as const;
const json = (value: unknown): JsonObject => JSON.parse(JSON.stringify(value)) as JsonObject;

/** Dedicated 43-DoF Arena owner. It never creates the legacy ROS/29-DoF platform. */
export default class ArenaDshPlatform extends Service {
  static inject = ["clawspineDsh", "tools", "attachments", "clawspineDomainTools"];
  static Config = Config;
  readonly backend: HttpArenaBackend;
  readonly execution: ToolExecutionService;
  readonly safety = new SafetyStateMachine();
  readonly telemetry: G1TelemetryService;
  readonly finalizer: ArenaCoreReceiptFinalizer;
  readonly kernel = new UnimplementedSafetyIntentKernel();
  readonly #runtime: ClawSpineDshRuntime;
  readonly #audit: DshSupervisorSafetyAuditPort;
  readonly #ownerId = randomUUID();
  readonly #controller = new AbortController();
  readonly #disposers: Array<() => void | Promise<void>> = [];
  readonly #media = new Map<string, JsonObject>();
  readonly #agents: string[];
  readonly #timeoutMs: number;
  readonly #reviewMs: number;
  #provider: RobotMediaProvider | undefined;
  #snapshot: ArenaSnapshot | undefined;
  #active: { admission: ArenaAdmission; sequence: number; cancelling?: string } | undefined;
  #timer: ReturnType<typeof setInterval> | undefined;
  #polling = false;
  #heartbeatAtMs: number | undefined;
  #heartbeatAtMonotonicMs: number | undefined;
  #canary = false;
  #started = false;
  readonly #faults = new ArenaLifecycleFaults();
  #approvedRecoveryFaultId: number | undefined;
  readonly #observationHealth = new ArenaObservationHealth();
  #run: Promise<unknown> | undefined;
  #recoveryProbe: Promise<void> | undefined;
  #recoveryTriedAtMs = 0;

  constructor(readonly context: Context, readonly config: Config) {
    super(context, "clawspineArena");
    this.#runtime = context.clawspineDsh;
    this.#agents = config.agents ?? ["mission-agent", "hr-safeguard", "hr-maintenance", "hr-manipulation", "mission-operator"];
    this.#timeoutMs = config.episodeTimeoutMs ?? 600_000;
    this.#reviewMs = config.safetyReviewTimeoutMs ?? 30_000;
    this.backend = new HttpArenaBackend(config.baseURL, config.tokenFile);
    this.#audit = new DshSupervisorSafetyAuditPort(this.#runtime.supervisor, config.robotId, "hr-safeguard", Date.now, this.#reviewMs);
    const latch = new ArenaFinalizationLatch();
    const acl = new PrincipalAclGuard({ trustedPrincipals: [PRINCIPAL], grants: [{ principalIds: [PRINCIPAL.id],
      robotIds: [config.robotId], toolNames: ["execute_manipulation"], classifications: ["actuate"] }] });
    this.execution = new ToolExecutionService({ safety: this.safety, guards: [acl, latch,
      { name: "arena-safeguard-runtime-liveness", evaluate: async () => ({
        allowed: this.#canary && this.#heartbeatAtMonotonicMs !== undefined && monotonicNowMs() - this.#heartbeatAtMonotonicMs < 1_000
          && this.#snapshot !== undefined && this.#observationHealth.ready
          && ArenaObservationHealth.fresh(this.#snapshot, Date.now()),
        reason: "Arena sensor or independent Safeguard runtime heartbeat stale",
      }) },
      new SafetyIntentKernelGuard(this.kernel, { failStop: (reason) => this.#failStop(reason) }),
      new AsyncSafetyIntentAuditGuard(this.#audit, { failStop: (reason) => this.#failStop(reason),
        latchEmergency: (reason) => this.#failStop(reason, true) }, () => this.#safetyEvidence(), Date.now,
        // The failStop transition owns the authoritative current Safety fault.
        // Error notifications must not create another timeless unscoped latch.
        (error) => this.#faults.noteDiagnostic(String(error), "asynchronous-safeguard"), undefined, this.#reviewMs),
    ] });
    this.finalizer = new ArenaCoreReceiptFinalizer({ execution: this.execution, backend: this.backend,
      latch, claims: new DurableArenaClaims(config.claimsDir), principal: PRINCIPAL });
    this.telemetry = new G1TelemetryService(config.robotId, () => this.#projection());
    context.inject(["clawspineMedia"], (ctx) => {
      const host = ctx.get("clawspineMedia") as ClawSpineMediaHost;
      const provider = host.registerProvider(`arena:${config.robotId}`);
      this.#provider = provider;
      return () => { if (this.#provider === provider) this.#provider = undefined; provider.dispose(); };
    });
    context.effect(async () => {
      try { await this.start(); }
      catch (error) { await this.dispose().catch(() => undefined); throw error; }
      return () => this.dispose();
    }, "clawspine-arena-physical-owner");
  }

  async start(): Promise<void> {
    const description = await this.backend.connect(this.#controller.signal);
    if (description.robotId !== this.config.robotId) throw new Error("ARENA_ROBOT_ID_MISMATCH");
    this.#snapshot = await this.#observeCurrent(this.#controller.signal);
    this.execution.register({ descriptor: { name: "execute_manipulation", classification: "actuate",
      inputSchema: { type: "object" }, outputSchema: { type: "object" }, exclusiveResources: ARENA_RESOURCES,
      preemptible: true, deadlineMs: this.#timeoutMs, isConcurrencySafe: false },
    execute: async (_args, ctx) => this.#physical(this.finalizer.getAdmission(ctx.invocation), ctx.signal) });
    this.#disposers.push(this.context.provide("clawspineManipulationReceipts", this.finalizer));
    this.#disposers.push(this.context.provide("clawspineTelemetry", this.telemetry));
    for (const tool of this.#definitions()) this.#disposers.push(this.#runtime.registerTool(tool, {
      name: tool.name, classification: tool.name === "execute_manipulation" ? "actuate" : tool.name === "idle_robot" ? "idle" : "read",
      exclusiveResources: tool.name === "execute_manipulation" ? ARENA_RESOURCES : [],
    }));
    for (const pluginId of this.#agents) await this.#runtime.supervisor.open({ robotId: this.config.robotId, pluginId, mode: "restore-or-create" });
    this.#started = true;
    this.#timer = setInterval(() => { this.#heartbeat(); void this.#poll(); }, 250);
    this.#timer.unref();
    await this.#poll();
    // A real model canary is independent of the one-second runtime heartbeat.
    // Its semantic deadline is explicit; no canned allow is installed.
    const verdict = await this.#audit.audit({ auditId: `arena-boot:${randomUUID()}`, kind: "health_probe",
      robotId: this.config.robotId, deadlineMs: Date.now() + this.#reviewMs, sensorEvidence: this.#safetyEvidence() }, this.#controller.signal);
    if (verdict.verdict !== "allow") throw new Error(`ARENA_SAFEGUARD_BOOT_DENIED:${verdict.reason}`);
    this.#canary = true;
    this.#heartbeat();
    this.telemetry.refresh();
  }

  #definitions(): ToolDefinition[] {
    const names = ["read_manipulation_state", "read_camera", "read_depth", "read_pose", "read_health_metrics", "execute_manipulation", "idle_robot"];
    return names.map((name) => ({ name,
      description: name === "execute_manipulation"
        ? "Execute exactly the approved current scene goal once through real GR00T and whole-body control. Returns host-verified physical receipt; never supply identities/policy/actions."
        : name === "read_manipulation_state"
          ? "Read current measured Arena scene, exact executable goal catalog, model provenance and robot state. Does not reset, move or select a trial."
          : `Arena actual ${name}; no legacy ROS projection.`,
      parameters: name === "execute_manipulation" ? { type: "object", properties: { goal: goalSchema }, required: ["goal"], additionalProperties: false } : TOOL_SCHEMA,
      timeoutMs: name === "execute_manipulation" ? this.#timeoutMs : 60_000,
      isConcurrencySafe: () => name !== "execute_manipulation" && name !== "idle_robot",
      output: { schema: { type: "object", properties: { canonical: {}, image: { type: "object", additionalProperties: true } },
        required: ["canonical"], additionalProperties: false }, render: (_args, value) => renderG1DshToolValue(value) },
      execute: async (args, exec) => {
        this.#requireAgent(name, exec);
        if (name === "execute_manipulation") {
          const scope = this.#runtime.supervisor.requireToolInvocation(exec);
          await this.backend.refreshDescription(exec.signal);
          const requested = JSON.parse(JSON.stringify((args as { goal: ArenaGoal }).goal)) as ArenaGoal;
          const goal = this.backend.describe().goals.find((candidate) => isDeepStrictEqual(candidate, requested));
          if (!goal) throw new Error("ARENA_GOAL_NOT_IN_CURRENT_SCENE_CATALOG");
          const admission = createArenaAdmission(scope, { physicalCallId: String(exec.callId), ownerId: this.#ownerId,
            approvedGoal: goal, policy: this.backend.describe().policy, maxDurationMs: this.#timeoutMs,
            maxSimSteps: 12_000, maxPolicyQueries: 100 });
          const invocation: Invocation = { ...scope.invocation, commandId: String(exec.callId), toolName: name };
          this.telemetry.startInvocation(invocation);
          this.#run = this.finalizer.execute(admission, exec.signal);
          try {
            const receipt = await this.#run;
            this.telemetry.finishInvocation({ ...invocation, status: "succeeded", canonicalJson: json(receipt),
              mediaRefs: [], finalResources: [], startedAtMs: Date.now(), completedAtMs: Date.now(), durationMs: 0 });
            return { canonical: json(receipt) };
          } catch (error) {
            this.telemetry.finishInvocation({ ...invocation, status: "failed", errorCode: "EXECUTION_ERROR", reason: String(error),
              mediaRefs: [], finalResources: [], startedAtMs: Date.now(), completedAtMs: Date.now(), durationMs: 0 });
            throw error;
          } finally { this.#run = undefined; }
        }
        if (name === "idle_robot") {
          this.#runtime.supervisor.requireToolInvocation(exec);
          await this.stop("Maintenance HR requested idle");
          return { canonical: { requested: "idle", physicallyDrained: this.#active === undefined } };
        }
        if (name === "read_camera" || name === "read_depth") return this.#image(name === "read_camera" ? "rgb" : "depth", exec.signal);
        this.#snapshot = await this.#observeCurrent(exec.signal);
        if (name === "read_pose") return { canonical: json(this.#snapshot.pose) };
        if (name === "read_manipulation_state") await this.backend.refreshDescription(exec.signal);
        return { canonical: name === "read_health_metrics" ? this.#safetyEvidence() : json({
          description: this.backend.describe(), snapshot: this.#snapshot,
          safety: this.safety.snapshot, scope: "One trained box-to-bin task family; unsupported requests must be declined.",
          instruction: "Copy a current description.goals entry verbatim into goal. Physical execution is one episode; no retry or reset tool exists.",
        }) };
      },
    }));
  }

  #requireAgent(tool: string, exec: ToolRunContext): void {
    const view = this.#runtime.supervisor.list().find((candidate) => candidate.robotId === this.config.robotId
      && String(candidate.sessionId) === String(exec.agent?.id));
    if (!view || !this.#runtime.agentPlugins.require(view.pluginId).toolAllowlist.includes(tool)) throw new Error("ARENA_TOOL_AGENT_SCOPE_DENIED");
  }

  async #physical(admission: ArenaAdmission, signal: AbortSignal): Promise<JsonObject> {
    this.#active = { admission, sequence: 0 };
    let admitted = false;
    let admissionAttempted = false;
    try {
      admissionAttempted = true;
      await this.backend.admit(admission, signal); admitted = true;
      while (!signal.aborted) {
        const status = await this.backend.control(this.#control("status"));
        // Backend stays stopping until measured drain + Core acknowledgement;
        // waiting for completed here would deadlock the two-phase protocol.
        if (["stopping", "completed", "cancelled", "failed"].includes(status.state)) break;
        await delay(100);
      }
      if (signal.aborted) await this.#cancelPhysical("Native DSH/Core cancellation");
      const drain = await this.#drainUntilVerified(admission.identity);
      return drainJson(drain);
    } catch (error) {
      const refused = !admitted && error instanceof ArenaHttpError && [400, 401, 403, 404, 409, 422].includes(error.status);
      if (admitted || (admissionAttempted && !refused)) {
        await this.#cancelPhysical("Physical handler failure").catch(() => undefined);
        // Keep Core leases until the independent stop is measured. A lost
        // transport is not proof that a robot/controller has stopped.
        await this.#drainUntilVerified(admission.identity);
      }
      throw error;
    } finally { this.#active = undefined; this.telemetry.refresh(); }
  }

  async #drainUntilVerified(identity: ArenaEpisodeIdentity) {
    // Deliberately independent of the expired native turn: releasing a lease
    // because a timeout fired is not evidence that the controller stopped.
    // A permanently lost backend leaves this invocation visibly stopping and
    // its real Core leases held. The owned deployment supervisor may terminate
    // a failed simulation, but cannot turn that fallback into a release receipt.
    return awaitMeasuredArenaDrain(identity, { read: () => this.backend.drain(identity),
      faults: this.#faults, changed: () => this.telemetry.refresh() });
  }

  #control(command: "heartbeat" | "status" | "cancel", reason?: string) {
    if (!this.#active) throw new Error("ARENA_NO_ACTIVE_EPISODE");
    const base = { protocol: ARENA_PROTOCOL, identity: this.#active.admission.identity, sequence: ++this.#active.sequence };
    return command === "cancel" ? { ...base, command, reason: reason ?? "Stop requested" } as const
      : { ...base, command } as const;
  }
  #cancelPhysical(reason: string) {
    if (!this.#active) throw new Error("ARENA_NO_ACTIVE_EPISODE");
    this.#active.cancelling = reason;
    return this.backend.control(this.#control("cancel", reason));
  }
  #heartbeat(): void {
    const now = Date.now();
    const status = this.#runtime.supervisor.get(this.config.robotId, "hr-safeguard")?.status;
    if (status !== undefined && !["disposed", "error", "failed"].includes(status)) {
      this.#heartbeatAtMs = now;
      this.#heartbeatAtMonotonicMs = monotonicNowMs();
    }
    if (this.#active) {
      if (this.#active.cancelling) {
        // Never keep a lost-cancel controller alive with normal owner heartbeats.
        // Repeat only the exact identity-bound cancellation; the independent
        // backend watchdog remains free to stop an unreachable owner.
        void this.backend.control(this.#control("cancel", this.#active.cancelling)).catch(() => undefined);
        return;
      }
      if (this.#heartbeatAtMonotonicMs === undefined || monotonicNowMs() - this.#heartbeatAtMonotonicMs >= 1_000) void this.#failStop("Safeguard runtime heartbeat stale");
      else {
        const owner = this.#active;
        void this.backend.control(this.#control("heartbeat")).catch((error) => {
          if (this.#active === owner && !this.#controller.signal.aborted) void this.#failStop(String(error));
        });
      }
    }
  }

  async #poll(): Promise<void> {
    if (this.#polling || this.#controller.signal.aborted) return;
    this.#polling = true;
    let observed = false;
    try {
      this.#snapshot = await this.#observeCurrent(this.#controller.signal);
      observed = true;
      const healthy = this.#canary && this.#observationHealth.ready
        && ArenaObservationHealth.fresh(this.#snapshot, Date.now());
      if (this.safety.snapshot.state === "BOOTING") this.safety.recordBootHealthProbe({ healthy, topicsFresh: healthy,
        resourcesUnlocked: this.execution.activeCount === 0, previousInvocationsStopped: this.#active === undefined });
      if (this.safety.snapshot.state === "FAIL_STOP") {
        if (!this.#canary && this.#active === undefined && this.#run === undefined
          && this.#recoveryProbe === undefined && Date.now() - this.#recoveryTriedAtMs >= 5_000) {
          this.#recoveryTriedAtMs = Date.now();
          this.#recoveryProbe = this.#recoverSafeguard().finally(() => { this.#recoveryProbe = undefined; });
        }
        this.safety.recordHealthProbe({ healthy, topicsFresh: healthy,
          resourcesUnlocked: this.execution.activeCount === 0, previousInvocationsStopped: this.#active === undefined });
      }
      if (this.safety.snapshot.state === "RECOVERING") {
        this.safety.observeRecoveryIdle(healthy && this.#active === undefined && this.execution.activeCount === 0);
      }
      this.#faults.resolveSafetyAfterRecovery(this.#approvedRecoveryFaultId, {
        state: this.safety.snapshot.state, canary: this.#canary, observationReady: healthy,
        resourcesUnlocked: this.execution.activeCount === 0, controllerIdle: this.#active === undefined,
      });
      if (this.#active && !healthy) await this.#failStop("Arena measured streams are unavailable/stale");
      if (this.#provider) await Promise.all(["rgb", "third_person"].map(async (kind) => {
        try {
          const frame = await this.backend.readFrame(kind as "rgb" | "third_person", this.#controller.signal);
          if (frame.encoding !== "png") return;
          const key = kind === "third_person" ? "third-person" : kind;
          if (this.#media.get(key)?.sequence === frame.sequence) return;
          const published = this.#provider?.publish({ robotId: this.config.robotId, kind: key, mediaType: "image/png", data: frame.bytes, ttlMs: 10_000 });
          if (!published) return;
          const previous = this.#media.get(key);
          this.#media.set(key, { ...published, kind: key, width: frame.width, height: frame.height, capturedAtMs: frame.capturedAtMs,
            clock: json(frame.clock),
            sequence: frame.sequence, cameraId: frame.frame, ...(frame.simTimeS === undefined ? {} : { simTimeS: frame.simTimeS }),
            ...(frame.episodeId === undefined ? {} : { episodeId: frame.episodeId }) });
          // Keep the old token alive briefly so an in-flight browser fetch can finish.
          if (typeof previous?.url === "string") { const url = previous.url; setTimeout(() => this.#provider?.revoke(url), 2_000).unref(); }
        } catch { /* Preserve provenance and expiry: missing cameras never get a fresh timestamp. */ }
      }));
      this.#faults.resolve("processing");
      this.telemetry.refresh();
    } catch (error) {
      // Preserve non-transport processing/Safety failures. Only a failed read
      // was already classified by #observeCurrent; it must not poison a later
      // healthy scene with a timeless lastError string.
      if (observed) {
        this.#faults.set("processing", String(error));
        if (this.#active) await this.#failStop("Arena telemetry processing failed");
      }
    }
    finally { this.#polling = false; }
  }

  async #observeCurrent(signal: AbortSignal): Promise<ArenaSnapshot> {
    return observeArenaTransport({ read: () => this.backend.observe(signal), health: this.#observationHealth,
      hasAuthority: () => this.#active !== undefined || this.execution.activeCount > 0 || this.#run !== undefined,
      failStop: () => this.#failStop("Arena telemetry unavailable during physical authority") });
  }

  async #image(kind: "rgb" | "depth", signal: AbortSignal) {
    const frame = await this.backend.readFrame(kind, signal);
    const canonical = { kind, encoding: frame.encoding, width: frame.width, height: frame.height,
      capturedAtMs: frame.capturedAtMs, clock: json(frame.clock), sequence: frame.sequence, frame: frame.frame };
    if (frame.encoding === "png") {
      const image = await this.context.attachments.saveImage({ data: frame.bytes, mediaType: "image/png", name: `arena-${kind}-${frame.sequence}.png` });
      return { canonical, image };
    }
    return attachG1Image(kind === "rgb" ? "get_camera_rgb" : "get_camera_depth", {
      ...canonical, timestamp_ms: frame.capturedAtMs, step: frame.width * (kind === "rgb" ? 3 : 4),
      ...(kind === "rgb" ? { data_base64: Buffer.from(frame.bytes).toString("base64") }
        : { raw_data_base64: Buffer.from(frame.bytes).toString("base64"), near_m: 0.05, far_m: 10 }),
    }, this.context.attachments, signal, false);
  }

  #safetyEvidence(): JsonObject {
    return json({ environment: "Isaac Arena simulation, not physical hardware", capturedAtMs: this.#snapshot?.capturedAtMs,
      acquisitionClock: this.#snapshot?.clock, acquisitionAgeMs: monotonicCaptureAgeMs(this.#snapshot?.clock) ?? null,
      freshnessClock: "Calibrated same-host linux-monotonic; UTC timestamps are display/diagnostic only and may move backward",
      pose: this.#snapshot?.pose, jointCount: this.#snapshot ? Object.keys(this.#snapshot.joints).length : 0,
      topicHealth: { healthy: this.#snapshot?.streams.every((stream) => stream.healthy) ?? false, topics: this.#snapshot?.streams },
      observationTransport: this.#observationHealth.current(),
      arena: { simulation: true, controller: this.backend.describe().policy.controller,
        robot: "G1 with 43 measured DoF", objects: this.#snapshot?.objects, goals: this.backend.describe().goals,
        ...arenaAuthoredSceneContext(this.backend.describe()),
        observationTransport: this.#observationHealth.current(),
        constraints: ["Only current trained brown box transfer is executable", "No humans in the closed evaluation scene",
          "Independent 1s owner watchdog stops missing host heartbeat", "All chassis, arms, hands held by one Core owner"],
        unavailableHardwareSensors: ["battery", "temperature", "physical IMU"],
        note: "Hardware battery/temperature do not apply to simulated robot; do not infer actual hardware readings. Judge only this closed simulated goal from measured pose, joints, camera/stream freshness.",
        learnedIntentSafetyKernel: "unimplemented" } });
  }
  #projection() {
    const snapshot = this.#snapshot;
    return { synchronized: this.#started && snapshot !== undefined && ArenaObservationHealth.fresh(snapshot, Date.now()),
      state: json({ pose: snapshot?.pose, joints: snapshot?.joints, media: Object.fromEntries(this.#media),
        diagnostics: { arenaObservation: this.#observationHealth.snapshot(), arenaLifecycle: this.#faults.diagnostics() },
        simulatorStreams: snapshot?.streams.map((stream) => ({ name: stream.name, ageMs: stream.ageMs, status: stream.healthy ? "healthy" : "stale" })),
        safety: { ...this.safety.snapshot, intentKernelStatus: this.kernel.status, hrLivenessTimeoutMs: 1_000,
          hrHeartbeatAtMs: this.#heartbeatAtMs ?? null,
          hrHeartbeatAgeMs: this.#heartbeatAtMonotonicMs === undefined ? null : monotonicNowMs() - this.#heartbeatAtMonotonicMs,
          reviewTimeoutMs: this.#reviewMs, bootSafetyCanaryCompleted: this.#canary },
        resourceLocks: this.execution.arbitrator.snapshot().flatMap((lease) => lease.resources.map((resource) => ({
          resource, holderCommandId: lease.commandId, priorityTier: lease.priorityTier, preemptible: lease.preemptible }))),
        agents: Object.fromEntries(this.#agents.map((id) => [id, { status: this.#runtime.supervisor.get(this.config.robotId, id)?.status ?? "unavailable" }])),
        blackboard: { arena: { ...this.#safetyEvidence().arena as JsonObject, policy: this.backend.describe().policy,
          episode: snapshot?.episode, simTimeS: snapshot?.simTimeS,
          currentObservationFault: this.#observationHealth.current().currentFault,
          currentLifecycleFaults: this.#faults.current(),
          lastSafetyError: this.#faults.safetyMessage() ?? null,
          lastError: this.#faults.currentMessage() ?? this.#observationHealth.currentError ?? null } },
      }) };
  }

  async #failStop(reason: string, emergency = false): Promise<void> {
    this.#faults.set("safety", reason);
    this.#canary = false;
    this.safety.transition({ type: emergency ? "emergency_stop" : "fail_stop", reason });
    this.execution.cancelAll({ code: "CANCELLED", message: reason });
    if (this.#active) await this.#cancelPhysical(reason).catch(() => undefined);
    this.telemetry.refresh();
  }
  async #recoverSafeguard(): Promise<void> {
    const recoveringFaultId = this.#faults.safetyId();
    try {
      const verdict = await this.#audit.audit({ auditId: `arena-recovery:${randomUUID()}`, kind: "health_probe",
        robotId: this.config.robotId, deadlineMs: Date.now() + this.#reviewMs, sensorEvidence: this.#safetyEvidence() }, this.#controller.signal);
      if (verdict.verdict === "allow" && this.#active === undefined && this.execution.activeCount === 0
        && this.#faults.safetyId() === recoveringFaultId) {
        this.#canary = true;
        this.#approvedRecoveryFaultId = recoveringFaultId;
      }
    } catch (error) { this.#faults.set("safety", String(error)); }
  }
  async stop(reason = "Operator stop"): Promise<void> {
    await this.#failStop(reason);
    await this.#run?.catch(() => undefined);
  }
  async dispose(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    await this.stop("Arena plugin disposed");
    this.#controller.abort();
    this.execution.dispose();
    for (const pluginId of [...this.#agents].reverse()) await this.#runtime.supervisor.disposeAgent(this.config.robotId, pluginId);
    for (const dispose of this.#disposers.reverse()) await dispose();
    this.telemetry.close();
    await this.backend.close();
  }
}
