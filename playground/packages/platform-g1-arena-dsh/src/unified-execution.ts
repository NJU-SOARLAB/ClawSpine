import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { Invocation, JsonObject, Principal, ToolExecutionService } from "@clawspine/core";
import { stableAgentSessionId, type TrustedToolInvocation } from "@clawspine/dsh-runtime";
import { ArenaHttpError } from "./http-backend.js";
import { parseSkillArguments, simSkillToolName, UNIFIED_DRAIN_PROTOCOL, UNIFIED_PROTOCOL, UNIFIED_RESOURCES,
  type SimAdmission, type SimBackend, type SimDrain, type SimExecutionStatus, type SimSkill } from "./unified-contract.js";

/** A caller may resume reasoning while the physical handler continues draining. */
export const SIM_DRAIN_FEEDBACK_MS = 5_000;

/** Body status responses may contain raw observation/request fields at runtime.
 * Retain only coordination facts for feedback, independently of sensor settings. */
function executionStatusSummary(status: SimExecutionStatus): SimExecutionStatus {
  return { identity: structuredClone(status.identity), state: status.state,
    ...(typeof status.reason === "string" ? { reason: status.reason } : {}) };
}

export const SIM_PRINCIPALS = Object.freeze(["hr-navigation", "hr-manipulation", "hr-whole-body"].map(id => Object.freeze({
  id: `unified:${id}`, kind: "agent" as const, roles: Object.freeze(["unified-sim-skill"]),
})));
/** Body ownership is independent of Agent organization. Legacy typed HR scopes remain compatible. */
export interface SimExecutionScope {
  readonly robotId: string;
  readonly pluginId: string;
  readonly sessionId: string;
  readonly invocation: Invocation;
  readonly native?: true;
}
export function createNativeSimAdmission(scope: SimExecutionScope, skill: SimSkill, args: unknown,
  ownerId: string, physicalCallId: string, now = Date.now()): SimAdmission {
  if (scope.robotId !== scope.invocation.robotId || scope.sessionId !== scope.invocation.sourceSessionId
    || !ownerId || !physicalCallId) throw new Error("SIM_NATIVE_SCOPE_INVALID");
  const parsed = parseSkillArguments(skill, args);
  const maxDurationMs = Math.min(parsed.maxDurationMs, scope.invocation.deadlineMs - now);
  if (maxDurationMs < 1_000) throw new Error("SIM_NATIVE_DEADLINE");
  return { identity: { robotId: scope.robotId, ownerId, runId: scope.invocation.runId,
    sourceSessionId: scope.sessionId, episodeId: randomUUID(), physicalInvocationId: physicalCallId },
    coreReservationId: physicalCallId, skill, request: structuredClone(parsed.request),
    deadlineMs: now + maxDurationMs, maxDurationMs, maxSimSteps: Math.min(24_000, Math.ceil(maxDurationMs / 5)),
    maxPolicyQueries: skill === "whole_body" ? 0 : 100 };
}
export function createSimAdmission(scope: TrustedToolInvocation, skill: SimSkill, args: unknown,
  ownerId: string, physicalCallId: string, now = Date.now()): SimAdmission {
  if (!["hr-navigation", "hr-manipulation", "hr-whole-body"].includes(scope.pluginId)
    || (scope.pluginId === "hr-navigation" && skill !== "navigate")
    || (scope.pluginId === "hr-manipulation" && skill === "whole_body")
    || (scope.pluginId === "hr-whole-body" && skill !== "whole_body")
    || scope.invocation.toolName !== (scope.pluginId === "hr-navigation" ? "navigation_goal" : scope.pluginId === "hr-manipulation" ? "manipulation_goal" : "whole_body_goal")
    || scope.robotId !== scope.invocation.robotId
    || String(scope.sessionId) !== stableAgentSessionId(scope.robotId, scope.pluginId)
    || !ownerId || !physicalCallId || physicalCallId.length > 256) throw new Error("SIM_SKILL_SCOPE_DENIED");
  const parsed = parseSkillArguments(skill, args);
  const maxDurationMs = Math.min(parsed.maxDurationMs, scope.invocation.deadlineMs - now - 1_000);
  if (maxDurationMs < 1_000) throw new Error("SIM_SKILL_PARENT_DEADLINE");
  return { identity: { robotId: scope.robotId, ownerId, runId: scope.invocation.runId,
    sourceSessionId: String(scope.sessionId), episodeId: randomUUID(), physicalInvocationId: physicalCallId },
    coreReservationId: physicalCallId, skill, request: structuredClone(parsed.request),
    deadlineMs: now + maxDurationMs, maxDurationMs, maxSimSteps: Math.min(24_000, Math.ceil(maxDurationMs / 5)), maxPolicyQueries: skill === "whole_body" ? 0 : 100 };
}

/** Claim individual physical commands, not an entire HR run: long-horizon skills compose sequentially. */
export class DurableSimCommandClaims {
  constructor(readonly directory: string) { if (!isAbsolute(directory)) throw new Error("SIM_CLAIMS_DIRECTORY_MUST_BE_ABSOLUTE"); }
  async claim(admission: SimAdmission): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const info = await lstat(this.directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077)) throw new Error("SIM_CLAIMS_DIRECTORY_INSECURE");
    const key = createHash("sha256").update(admission.identity.physicalInvocationId).digest("hex");
    try { await writeFile(join(this.directory, `${key}.json`), JSON.stringify(admission), { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("SIM_COMMAND_ALREADY_CONSUMED"); throw error; }
  }
}

/** Core owns all movement. Ordinary cancellation retains leases until measured
 * quiescence; an explicitly destroyed simulation has a separate interruption path. */
export class UnifiedSimExecution {
  #pending: { admission: SimAdmission; invocation: Invocation; accepted: boolean; refused: boolean; sequence: number;
    cancelling?: string; lastStatus?: SimExecutionStatus; terminated: AbortController } | undefined;
  #busy = false;
  #resetReason: string | undefined;
  #terminationProven = false;
  #dispatchController = new AbortController();
  #wire: Promise<unknown> = Promise.resolve();
  #run: Promise<JsonObject> | undefined;
  readonly #backend: SimBackend;
  constructor(readonly core: ToolExecutionService, backend: SimBackend,
    readonly claims: Pick<DurableSimCommandClaims, "claim">, readonly healthyOwner: () => boolean,
    readonly onChange: () => void = () => undefined) {
    this.#backend = backend;
    for (const skill of ["navigate", "manipulate", "whole_body"] as const) core.register({ descriptor: {
      name: simSkillToolName(skill), classification: "actuate",
      inputSchema: { type: "object" }, outputSchema: { type: "object" }, exclusiveResources: UNIFIED_RESOURCES,
      preemptible: true, deadlineMs: 120_000, isConcurrencySafe: false,
    }, execute: (_args, context) => this.#physical(context.invocation, context.signal) });
  }
  get busy(): boolean { return this.#busy; }
  get activeIdentity() { return this.#pending?.accepted ? structuredClone(this.#pending.admission.identity) : undefined; }
  /** Bound only the caller's wait, never the physical handler or its Core lease.
   * The original operation remains observed and owns release/ACK even after the
   * caller receives pending-drain. Cancellation also gets a bounded grace period. */
  waitForFeedback(operation: Promise<JsonObject>, deadlineMs: number, signal?: AbortSignal): Promise<JsonObject> {
    return new Promise((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      let feedbackAtMs = deadlineMs;
      const cleanup = () => { clearTimeout(timeout); signal?.removeEventListener("abort", cancelled); };
      const feedback = () => {
        cleanup();
        const pending = this.#pending;
        resolve(JSON.parse(JSON.stringify({ protocol: "clawspine.unified-sim-feedback.v1", state: "pending-drain",
          reason: pending?.lastStatus?.reason ?? pending?.cancelling ?? "Measured stop and release have not completed",
          identity: pending?.admission.identity, resourcesReleased: false, controllerQuiescence: "unconfirmed",
          lastBodyStatus: pending?.lastStatus, core: { activeCount: this.core.activeCount, resourceLocks: this.core.arbitrator.snapshot() },
          semantics: "Nonterminal feedback only. Physical ownership is retained until verified drain and release. Read health metrics for current state; new motion remains blocked while execution is busy." })) as JsonObject);
      };
      const arm = () => { clearTimeout(timeout); timeout = setTimeout(feedback, Math.max(0, feedbackAtMs - Date.now())); };
      const cancelled = () => { feedbackAtMs = Math.min(feedbackAtMs, Date.now() + SIM_DRAIN_FEEDBACK_MS); arm(); };
      signal?.addEventListener("abort", cancelled, { once: true });
      if (signal?.aborted) cancelled(); else arm();
      operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
    });
  }
  execute(admission: SimAdmission, scope: SimExecutionScope, signal: AbortSignal): Promise<JsonObject> {
    if (this.#resetReason) return Promise.reject(new Error("SIM_RESET_PENDING_TERMINATION_PROOF"));
    if (this.#busy) return Promise.reject(new Error("SIM_EXECUTION_BUSY_OR_UNDRAINED"));
    if (admission.identity.robotId !== scope.robotId || admission.identity.runId !== scope.invocation.runId
      || admission.identity.sourceSessionId !== String(scope.sessionId)
      || admission.coreReservationId !== admission.identity.physicalInvocationId
      || admission.deadlineMs > scope.invocation.deadlineMs || admission.deadlineMs <= Date.now()
      || !Number.isSafeInteger(admission.maxDurationMs) || admission.maxDurationMs < 1_000 || admission.maxDurationMs > 120_000
      || !Number.isSafeInteger(admission.maxSimSteps) || admission.maxSimSteps < 1 || admission.maxSimSteps > 24_000
      || !Number.isSafeInteger(admission.maxPolicyQueries) || (admission.skill === "whole_body"
        ? admission.maxPolicyQueries !== 0 : admission.maxPolicyQueries < 1 || admission.maxPolicyQueries > 100)) {
      return Promise.reject(new Error("SIM_ADMISSION_SCOPE_OR_BUDGET_INVALID"));
    }
    signal.throwIfAborted(); this.#busy = true;
    this.#run = this.#execute(admission, scope, signal);
    return this.#run;
  }
  async #execute(input: SimAdmission, scope: SimExecutionScope, signal: AbortSignal): Promise<JsonObject> {
    const admission = structuredClone(input); let unlock = false;
    try {
      await this.claims.claim(admission);
      if (this.#resetReason) throw new Error(this.#terminationProven ? "SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET" : "SIM_RESET_PENDING_TERMINATION_PROOF");
      const principal = scope.native ? scope.invocation.principal : SIM_PRINCIPALS.find(item => item.id === `unified:${scope.pluginId}`);
      if (!principal) { unlock = true; throw new Error("SIM_PRINCIPAL_INVALID"); }
      const invocation: Invocation = { ...scope.invocation, commandId: admission.identity.physicalInvocationId,
        sourceAgentId: scope.pluginId, sourceSessionId: admission.identity.sourceSessionId,
        principal: principal as Principal, priorityTier: scope.native ? scope.invocation.priorityTier : "high-reflex", deadlineMs: admission.deadlineMs,
        toolName: simSkillToolName(admission.skill),
        args: { skill: admission.skill, request: JSON.parse(JSON.stringify(admission.request)) as JsonObject } };
      this.#pending = { admission, invocation, accepted: false, refused: false, sequence: 0, terminated: new AbortController() };
      this.onChange();
      const result = await this.core.execute(invocation, { signal });
      const pending = this.#pending;
      pending.terminated.signal.throwIfAborted();
      if (result.status === "rejected" || pending.refused || !pending.accepted && result.status !== "succeeded") {
        // #physical never settles an ambiguous admission without actual drain.
        this.#requireReleased(); unlock = true;
        throw new Error(`SIM_CORE_${result.status.toUpperCase()}: ${result.status === "succeeded" ? "skill not admitted" : result.reason}`);
      }
      const drain = await this.#drain();
      this.#requireReleased();
      const receipt = await this.#untilTermination(this.#backend.acknowledgeCoreRelease(admission.identity), pending.terminated.signal);
      this.#verifyDrain(receipt);
      if (receipt.resourcesReleased !== true || !isDeepStrictEqual(receipt.identity, drain.identity)) throw new Error("SIM_RELEASE_RECEIPT_INVALID");
      this.#requireReleased(); unlock = true;
      return JSON.parse(JSON.stringify({ ...receipt, skill: admission.skill, request: admission.request,
        core: { status: result.status, commandId: result.commandId, runId: result.runId,
          finalResources: result.finalResources, durationMs: result.durationMs },
        semantics: "Physical execution/stop evidence only; NOT a task-success judgment." })) as JsonObject;
    } catch (error) {
      if (!this.#pending) unlock = true;
      else if (this.#pending.terminated.signal.aborted) {
        // The platform has independently confirmed process destruction. Core
        // must still finish its own finally/release; this is never a body ACK.
        this.#requireReleased(); unlock = true;
        throw new Error("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
      }
      throw error;
    } finally {
      if (unlock) { this.#pending = undefined; this.#busy = false; }
      this.onChange();
    }
  }
  async #physical(invocation: Invocation, signal: AbortSignal): Promise<JsonObject> {
    const pending = this.#pending;
    if (!pending || !isDeepStrictEqual(invocation, pending.invocation)
      || UNIFIED_RESOURCES.some(resource => this.core.arbitrator.holder(resource) !== invocation.commandId)) throw new Error("SIM_CORE_ADMISSION_UNBOUND");
    const heartbeat = setInterval(() => {
      if (!this.healthyOwner()) pending.cancelling ??= "Safeguard owner heartbeat or measured observation unavailable";
      void this.#control(pending.cancelling ? "cancel" : "heartbeat", pending.cancelling).catch(() => {
        pending.cancelling ??= "Owner transport unavailable";
      });
    }, 250); heartbeat.unref();
    try {
      try {
        if (this.#resetReason) throw new Error("SIM_RESET_PENDING_TERMINATION_PROOF");
        const status = await this.#untilTermination(this.#backend.execute(pending.admission, signal), pending.terminated.signal);
        pending.accepted = true;
        if (!isDeepStrictEqual(status.identity, pending.admission.identity)) throw new Error("SIM_ADMISSION_IDENTITY_MISMATCH");
        pending.lastStatus = executionStatusSummary(status);
      } catch (error) {
        if (!pending.accepted && error instanceof ArenaHttpError && [400, 401, 403, 404, 409, 422].includes(error.status)) {
          pending.refused = true; throw error;
        }
        // POST may have reached the robot even if its response was lost.
        pending.accepted = true; throw error;
      }
      while (!signal.aborted) {
        const status = await this.#control("status");
        if (status.state !== "active") break;
        await delay(100);
      }
      if (signal.aborted) { pending.cancelling = "Native DSH/Core cancellation"; await this.#control("cancel", pending.cancelling).catch(() => undefined); }
      return JSON.parse(JSON.stringify(await this.#drain())) as JsonObject;
    } catch (error) {
      if (!pending.refused) {
        pending.cancelling = "Physical skill execution error";
        await this.#control("cancel", pending.cancelling).catch(() => undefined);
        await this.#drain();
      }
      throw error;
    } finally { clearInterval(heartbeat); }
  }
  async #control(command: "heartbeat" | "status" | "cancel", reason?: string) {
    const pending = this.#pending;
    if (!pending) throw new Error("SIM_NO_ACTIVE_EXECUTION");
    const message = { protocol: UNIFIED_PROTOCOL, identity: pending.admission.identity,
      sequence: ++pending.sequence, command, ...(reason === undefined ? {} : { reason }) };
    const next = this.#untilTermination(this.#wire.catch(() => undefined).then(() => {
      if (this.#resetReason || pending.terminated.signal.aborted) throw new Error("SIM_RESET_PENDING_TERMINATION_PROOF");
      return this.#untilTermination(this.#backend.control(message), pending.terminated.signal);
    }), this.#dispatchController.signal);
    this.#wire = next;
    const value = await next;
    if (!isDeepStrictEqual(value.identity, pending.admission.identity)) throw new Error("SIM_CONTROL_IDENTITY_MISMATCH");
    pending.lastStatus = executionStatusSummary(value);
    return value;
  }
  #verifyDrain(drain: SimDrain): void {
    if (drain.protocol !== UNIFIED_DRAIN_PROTOCOL || drain.controllerQuiescent !== true
      || !isDeepStrictEqual(drain.identity, this.#pending?.admission.identity)
      || !["stopped", "failed", "cancelled"].includes(drain.outcome)
      || !Number.isSafeInteger(drain.capturedAtMs) || drain.capturedAtMs < 0
      || typeof drain.evidenceRef !== "string" || !drain.evidenceRef || typeof drain.executionId !== "string" || !drain.executionId
      || !drain.measurements || typeof drain.measurements !== "object") throw new Error("SIM_MEASURED_DRAIN_UNVERIFIED");
  }
  async #drain(): Promise<SimDrain> {
    if (!this.#pending) throw new Error("SIM_NO_ACTIVE_EXECUTION");
    // No timeout can manufacture a stopped robot. Keep Core leases on missing telemetry.
    while (true) {
      this.#pending.terminated.signal.throwIfAborted();
      if (this.#resetReason) { await delay(20); continue; }
      try {
        const drain = await this.#untilTermination(this.#backend.drain(this.#pending.admission.identity), this.#pending.terminated.signal);
        if (this.#resetReason) continue;
        this.#verifyDrain(drain); return drain;
      }
      catch { await delay(200); }
    }
  }
  #untilTermination<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) { void operation.catch(() => undefined); return Promise.reject(signal.reason); }
    return new Promise<T>((resolve, reject) => {
      const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
      signal.addEventListener("abort", abort, { once: true });
      operation.then(value => { signal.removeEventListener("abort", abort); resolve(value); },
        error => { signal.removeEventListener("abort", abort); reject(error); });
    });
  }
  /** Host-only simulation lifecycle: stop old-epoch dispatch before destroying
   * the owned process. This alone DOES NOT release any physical/Core lease. */
  suspendForSimulationReset(reason: string): void {
    this.#resetReason = reason;
    this.#dispatchController.abort(new Error("SIM_RESET_PENDING_TERMINATION_PROOF"));
    this.core.cancelAll({ code: "CANCELLED", message: reason });
    if (this.#pending) this.#pending.cancelling = reason;
  }
  /** Call only after independent launcher proof that the old simulation process
   * was terminated. Interrupted actions reject, without synthetic drain/ACK. */
  async terminateForSimulationReset(reason: string): Promise<void> {
    this.suspendForSimulationReset(reason);
    this.#terminationProven = true;
    this.#pending?.terminated.abort(new Error("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET"));
    await this.#run?.catch(() => undefined);
    this.#requireReleased();
    if (this.#busy) throw new Error("SIM_TERMINATED_EXECUTION_NOT_RELEASED");
    this.#resetReason = undefined; this.#terminationProven = false;
    this.#dispatchController = new AbortController(); this.#wire = Promise.resolve();
  }
  #requireReleased(): void {
    if (UNIFIED_RESOURCES.some(resource => this.core.arbitrator.holder(resource) !== undefined)) throw new Error("SIM_CORE_RESOURCES_STILL_HELD");
  }
  async requestStop(reason: string): Promise<void> {
    this.core.cancelAll({ code: "CANCELLED", message: reason });
    if (this.#pending) { this.#pending.cancelling = reason; await this.#control("cancel", reason).catch(() => undefined); }
  }
  async stop(reason: string): Promise<void> {
    await this.requestStop(reason);
    await this.#run?.catch(() => undefined);
  }
}
