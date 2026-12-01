import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Invocation, Principal, ToolExecutionGuard, ToolExecutionService } from "@clawspine/core";
import { stableAgentSessionId, type TrustedToolInvocation } from "@clawspine/dsh-runtime";
import { createManipulationCompleteContract, type ManipulationExecutionReceipt, type ManipulationPolicyProvenance,
  type ManipulationReceiptPort } from "@clawspine/hr-manipulation";
import { ARENA_DRAIN_PROTOCOL, ARENA_RESOURCES, type ArenaAdmission, type ArenaBackendPort,
  type ArenaEpisodeIdentity, type ArenaGoal, type ArenaPhysicalDrain } from "./backend-port.js";

function identifier(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 256
    || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error(`ARENA_INVALID_${label}`);
}
function integer(value: number, maximum: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) throw new Error("ARENA_INVALID_BUDGET");
}
function frozen<T>(value: T): Readonly<T> {
  const copy = structuredClone(value);
  const freeze = (item: unknown): void => {
    if (item === null || typeof item !== "object") return;
    for (const child of Object.values(item)) freeze(child);
    Object.freeze(item);
  };
  freeze(copy);
  return copy;
}
function validateAdmission(admission: ArenaAdmission): void {
  for (const [key, value] of Object.entries(admission.identity)) identifier(value, key);
  for (const [key, value] of Object.entries(admission.goal)) identifier(value, key);
  for (const [key, value] of Object.entries(admission.policy)) identifier(value, key);
  if (admission.identity.sourceSessionId !== stableAgentSessionId(admission.identity.robotId, "hr-manipulation")
    || admission.coreReservationId !== admission.identity.physicalInvocationId
    || admission.goal.sourceId === admission.goal.destinationId
    || !/^[a-f0-9]{64}$/u.test(admission.policy.checkpointSha256)
    || !["live", "test"].includes(admission.policy.executionMode)) throw new Error("ARENA_INVALID_ADMISSION");
  integer(admission.maxDurationMs, 600_000);
  integer(admission.maxSimSteps, 100_000);
  integer(admission.maxPolicyQueries, 10_000);
  integer(admission.deadlineMs, Number.MAX_SAFE_INTEGER);
}

/** Only call with supervisor.requireToolInvocation(exec), never a decoded model envelope. */
export function createArenaAdmission(scope: TrustedToolInvocation, options: Readonly<{
  physicalCallId: string;
  ownerId: string;
  approvedGoal: ArenaGoal;
  policy: ManipulationPolicyProvenance;
  maxDurationMs?: number;
  maxSimSteps?: number;
  maxPolicyQueries?: number;
  now?: () => number;
  newEpisodeId?: () => string;
}>): Readonly<ArenaAdmission> {
  if (scope.pluginId !== "hr-manipulation" || scope.invocation.toolName !== "manipulation_goal"
    || scope.robotId !== scope.invocation.robotId
    || scope.sessionId !== stableAgentSessionId(scope.robotId, "hr-manipulation")
    // snapshotJson intentionally uses null-prototype maps. Normalize prototypes
    // without making insertion order part of the approved goal identity.
    || !isDeepStrictEqual(JSON.parse(JSON.stringify(scope.invocation.args.goal ?? null)), options.approvedGoal)) {
    throw new Error("ARENA_PARENT_GOAL_MISMATCH");
  }
  const now = (options.now ?? Date.now)();
  const maxDurationMs = Math.min(options.maxDurationMs ?? 180_000, scope.invocation.deadlineMs - now);
  const admission: ArenaAdmission = {
    identity: { robotId: scope.robotId, ownerId: options.ownerId, runId: scope.invocation.runId,
      sourceSessionId: String(scope.sessionId), episodeId: (options.newEpisodeId ?? randomUUID)(),
      physicalInvocationId: options.physicalCallId },
    goal: structuredClone(options.approvedGoal), policy: structuredClone(options.policy),
    coreReservationId: options.physicalCallId, deadlineMs: now + maxDurationMs,
    maxDurationMs, maxSimSteps: options.maxSimSteps ?? 36_000, maxPolicyQueries: options.maxPolicyQueries ?? 1_000,
  };
  validateAdmission(admission);
  return frozen(admission);
}

/** Supply this SAME guard to Core and the finalizer to cover the post-release IPC phase. */
export class ArenaFinalizationLatch implements ToolExecutionGuard {
  readonly name = "arena-episode-finalization";
  #owner: string | undefined;
  claim(commandId: string): void {
    if (this.#owner !== undefined) throw new Error("ARENA_EPISODE_BUSY_OR_UNDRAINED");
    this.#owner = commandId;
  }
  release(commandId: string): void {
    if (this.#owner !== commandId) throw new Error("ARENA_FOREIGN_FINALIZATION_RELEASE");
    this.#owner = undefined;
  }
  evaluate: ToolExecutionGuard["evaluate"] = async (invocation, descriptor) =>
    descriptor.classification !== "actuate" || this.#owner === undefined || this.#owner === invocation.commandId
      ? { allowed: true }
      : { allowed: false, reason: "Arena episode is executing, finalizing, or awaiting verified recovery" };
}

export interface ArenaRunClaimPort {
  /** Production must durably/atomically consume runId, episodeId and physicalInvocationId. */
  claim(identity: ArenaEpisodeIdentity): Promise<boolean>;
}

/**
 * Core-based two-phase finalizer component, NOT a Cordis platform/plugin.
 * The host must register a cooperative execute_manipulation Core handler which
 * reads getAdmission(), drives the authenticated backend with independent owner
 * heartbeat/stop, and returns drainJson() ONLY after physically quiescent.
 * A failed/aborted execution retains the latch: missing drain is never success.
 */
export class ArenaCoreReceiptFinalizer implements ManipulationReceiptPort {
  readonly #pending = new Map<string, ArenaAdmission>();
  readonly #receipts = new Map<string, Readonly<ManipulationExecutionReceipt>>();
  readonly #principal: Principal;
  constructor(readonly options: Readonly<{
    execution: ToolExecutionService;
    backend: Pick<ArenaBackendPort, "acknowledgeCoreRelease"> & Partial<Pick<ArenaBackendPort, "drain">>;
    latch: ArenaFinalizationLatch;
    claims: ArenaRunClaimPort;
    principal: Principal;
    now?: () => number;
  }>) { this.#principal = frozen(options.principal); }

  readonly get = (runId: string): Readonly<ManipulationExecutionReceipt> | undefined => this.#receipts.get(runId);

  /** Host Core handler lookup; nested/model-supplied identity is never accepted. */
  getAdmission(invocation: Invocation): Readonly<ArenaAdmission> {
    const admission = this.#pending.get(invocation.commandId);
    if (admission === undefined || invocation.toolName !== "execute_manipulation"
      || invocation.runId !== admission.identity.runId || invocation.robotId !== admission.identity.robotId
      || invocation.sourceSessionId !== admission.identity.sourceSessionId
      || invocation.sourceAgentId !== "hr-manipulation" || invocation.priorityTier !== "high-reflex"
      || invocation.deadlineMs !== admission.deadlineMs
      || !isDeepStrictEqual(invocation.principal, this.#principal)
      || !isDeepStrictEqual(invocation.args, { goal: { ...admission.goal } })) {
      throw new Error("ARENA_CORE_ADMISSION_UNBOUND");
    }
    for (const resource of ARENA_RESOURCES) {
      if (this.options.execution.arbitrator.holder(resource) !== invocation.commandId) {
        throw new Error("ARENA_CORE_RESERVATION_MISSING");
      }
    }
    return admission;
  }

  async execute(input: ArenaAdmission, signal: AbortSignal): Promise<Readonly<ManipulationExecutionReceipt>> {
    const admission = frozen(input);
    validateAdmission(admission);
    signal.throwIfAborted();
    const { identity } = admission;
    this.options.latch.claim(identity.physicalInvocationId);
    let mayReleaseLatch = false;
    try {
      if (!await this.options.claims.claim(identity)) {
        mayReleaseLatch = true;
        throw new Error("ARENA_ADMISSION_ALREADY_CONSUMED");
      }
      this.#pending.set(identity.physicalInvocationId, admission);
      const invocation: Invocation = {
        commandId: identity.physicalInvocationId, runId: identity.runId, robotId: identity.robotId,
        principal: this.#principal, toolName: "execute_manipulation", args: { goal: { ...admission.goal } },
        deadlineMs: admission.deadlineMs, sourceAgentId: "hr-manipulation",
        sourceSessionId: identity.sourceSessionId, priorityTier: "high-reflex",
      };
      const result = await this.options.execution.execute(invocation, { signal });
      // Awaiting this public Core result is essential: its finally releases the
      // physical lease. The handler cannot truthfully acknowledge Core release.
      if (result.status !== "succeeded") {
        mayReleaseLatch = result.status === "rejected";
        // Cancellation still drains the physical controller before Core's
        // finally releases leases. Recover admission only with fresh measured
        // drain and a host-only release acknowledgement, never the abort bit.
        if (!mayReleaseLatch && this.options.backend.drain) {
          const failedDrain = await this.options.backend.drain(identity);
          if (failedDrain.controllerQuiescent && isDeepStrictEqual(failedDrain.identity, identity)
            && failedDrain.protocol === ARENA_DRAIN_PROTOCOL && ["completed", "failed", "cancelled"].includes(failedDrain.outcome)
            && Number.isSafeInteger(failedDrain.capturedAtMs) && failedDrain.capturedAtMs <= Date.now()
            && Date.now() - failedDrain.capturedAtMs < 1_000) {
            this.#requireReleased();
            await this.options.backend.acknowledgeCoreRelease(identity, {
              signal: AbortSignal.timeout(5_000), deadlineMs: Date.now() + 5_000,
            });
            this.#requireReleased();
            mayReleaseLatch = true;
          }
        }
        throw new Error(`ARENA_CORE_${result.status.toUpperCase()}: ${result.reason}`);
      }
      signal.throwIfAborted();
      const drain = result.canonicalJson as unknown as ArenaPhysicalDrain;
      const now = (this.options.now ?? Date.now)();
      if (drain?.protocol !== ARENA_DRAIN_PROTOCOL || !["completed", "cancelled", "failed"].includes(drain.outcome)
        || drain.controllerQuiescent !== true || !isDeepStrictEqual(drain.identity, identity)
        || !Number.isSafeInteger(drain.capturedAtMs) || drain.capturedAtMs > now
        || now - drain.capturedAtMs >= 1_000) throw new Error("ARENA_PHYSICAL_DRAIN_UNVERIFIED");
      this.#requireReleased();
      if (now >= admission.deadlineMs) throw new Error("ARENA_FINALIZATION_DEADLINE");
      const receipt = await this.options.backend.acknowledgeCoreRelease(identity, { signal, deadlineMs: admission.deadlineMs });
      signal.throwIfAborted();
      this.#requireReleased();
      const completedNow = (this.options.now ?? Date.now)();
      if (completedNow >= admission.deadlineMs || receipt.completedAtMs < drain.capturedAtMs
        || receipt.completedAtMs > completedNow) throw new Error("ARENA_RECEIPT_TIME_INVALID");
      if (receipt.runId !== identity.runId || receipt.robotId !== identity.robotId
        || receipt.sourceSessionId !== identity.sourceSessionId || receipt.episodeId !== identity.episodeId
        || receipt.physicalInvocationId !== identity.physicalInvocationId
        || !isDeepStrictEqual(receipt.policy, admission.policy)
        || receipt.objectId !== admission.goal.objectId || receipt.sourceId !== admission.goal.sourceId
        || receipt.destinationId !== admission.goal.destinationId
        || receipt.verification.resourcesReleased !== true || receipt.verification.robotStopped !== true
        || (drain.outcome === "completed" ? receipt.status !== "completed" : receipt.status !== "failed")) {
        throw new Error("ARENA_RECEIPT_BINDING_MISMATCH");
      }
      const { protocol: _protocol, sourceSessionId: _session, completedAtMs: _at, verification: _checks, ...value } = receipt;
      createManipulationCompleteContract(() => receipt).parse({ ...value,
        reason: drain.outcome === "completed" ? "Host-verified Arena physical completion" : "Physical episode failed; measured stop and Core resource release verified" });
      const snapshot = frozen(receipt);
      this.#receipts.set(identity.runId, snapshot);
      mayReleaseLatch = true;
      return snapshot;
    } finally {
      this.#pending.delete(identity.physicalInvocationId);
      if (mayReleaseLatch) this.options.latch.release(identity.physicalInvocationId);
    }
  }

  #requireReleased(): void {
    if (ARENA_RESOURCES.some((resource) => this.options.execution.arbitrator.holder(resource) !== undefined)) {
      throw new Error("ARENA_CORE_RESOURCES_NOT_RELEASED");
    }
  }
}
