import type {
  Invocation,
  JsonObject,
  JsonValue,
  SafetyDecision,
  ToolDescriptor,
  ToolExecutionGuard,
} from "@clawspine/core";

/** Lightweight Agent/runtime heartbeat budget; not a semantic model deadline. */
export const SAFETY_HR_LIVENESS_TIMEOUT_MS = 1_000;
/** Existing deployments retain their one-second semantic review budget. */
export const DEFAULT_SAFETY_REVIEW_TIMEOUT_MS = 1_000;

export type SafetyVerdictKind = "allow" | "block" | "emergency";
export type SafetyRisk = "low" | "medium" | "high" | "critical";

export interface SafetyVerdict {
  readonly auditId: string;
  readonly verdict: SafetyVerdictKind;
  readonly reason: string;
  readonly risk: SafetyRisk;
}

export interface SafetyAuditRequest {
  readonly auditId: string;
  readonly kind: "actuation" | "health_probe";
  readonly robotId: string;
  readonly deadlineMs: number;
  readonly invocation?: Invocation;
  readonly tool?: ToolDescriptor;
  /** Host-captured authoritative latest state for a one-turn health verdict. */
  readonly sensorEvidence?: JsonObject;
}

/** Harness-neutral structured safety boundary; it must never parse Assistant text. */
export interface SafetyAuditPort {
  audit(request: SafetyAuditRequest, signal?: AbortSignal): Promise<SafetyVerdict>;
}

export interface DshSafetySupervisorPort {
  get(robotId: string, pluginId: string): { readonly status: string } | undefined;
  dispatch(
    robotId: string,
    pluginId: string,
    invocation: Invocation,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{
    readonly status: string;
    readonly canonicalJson?: JsonValue;
    readonly errorCode?: string;
    readonly reason?: string;
  }>;
}

/** Adapts DSH's typed terminal result to the Harness-neutral audit port. */
export class DshSupervisorSafetyAuditPort implements SafetyAuditPort {
  // A single terminal Safeguard Agent cannot accept concurrent dispatches.
  // Keep the queue tail fulfilled so one failed audit cannot poison later
  // health/actuation audits, while every caller still receives its own error.
  #dispatchTail: Promise<void> = Promise.resolve();
  #scheduledCount = 0;
  #healthController: AbortController | undefined;

  constructor(
    readonly supervisor: DshSafetySupervisorPort,
    readonly robotId: string,
    readonly pluginId: string,
    readonly now: () => number = Date.now,
    readonly reviewTimeoutMs: number = DEFAULT_SAFETY_REVIEW_TIMEOUT_MS,
  ) {
    assertReviewTimeout(reviewTimeoutMs);
  }

  audit(request: SafetyAuditRequest, signal?: AbortSignal): Promise<SafetyVerdict> {
    // Periodic health is observational and coalescible. Never enqueue it
    // behind an actuation audit (which previously produced a busy Agent run),
    // and never let two health probes accumulate.
    if (request.kind === "health_probe" && this.#scheduledCount > 0) {
      return Promise.reject(new SafetyAuditError(
        "DEFERRED",
        "Periodic Safeguard health probe coalesced behind a command audit",
      ));
    }
    // Semantic review time begins on admission, including FIFO wait. It never
    // extends the caller's physical invocation or the independent heartbeat.
    const deadlineMs = Math.min(
      request.deadlineMs,
      request.invocation?.deadlineMs ?? request.deadlineMs,
      this.now() + this.reviewTimeoutMs,
    );
    if (deadlineMs <= this.now()) {
      return Promise.reject(new SafetyAuditError("TIMEOUT", "Safeguard HR probe deadline elapsed"));
    }
    const queuedSignal = linkedController(signal);
    this.#scheduledCount += 1;
    if (request.kind === "health_probe") {
      this.#healthController = queuedSignal.controller;
    } else if (this.#healthController !== undefined
      && !this.#healthController.signal.aborted) {
      // Command audits take priority. Cancellation still waits for the active
      // Agent run to settle before the FIFO tail releases, so no overlap is
      // introduced and the semantic review deadline remains strict.
      this.#healthController.abort(new SafetyAuditError(
        "DEFERRED",
        "Periodic Safeguard health probe yielded to a command audit",
      ));
    }
    const timer = setTimeout(() => {
      queuedSignal.controller.abort(new SafetyAuditError(
        "TIMEOUT",
        `Safeguard semantic review exceeded ${this.reviewTimeoutMs}ms including queue wait or its caller deadline`,
      ));
    }, Math.max(0, deadlineMs - this.now()));
    timer.unref?.();
    const scheduled = this.#dispatchTail.then(() => this.#auditExclusive(
      { ...request, deadlineMs },
      queuedSignal.controller.signal,
    ));
    const current = scheduled.then(
      (verdict) => {
        clearTimeout(timer);
        queuedSignal.dispose();
        this.#completeScheduled(request.kind, queuedSignal.controller);
        return verdict;
      },
      (error: unknown) => {
        clearTimeout(timer);
        queuedSignal.dispose();
        this.#completeScheduled(request.kind, queuedSignal.controller);
        throw error;
      },
    );
    this.#dispatchTail = current.then(
      () => undefined,
      () => undefined,
    );
    // Reject the individual caller as soon as it is cancelled/times out, but
    // retain its queue node until the predecessor settles. This prevents a
    // later audit from jumping past an aborted waiter and overlapping the
    // still-running Safeguard Agent.
    return rejectOnAuditAbort(current, queuedSignal.controller.signal);
  }

  #completeScheduled(kind: SafetyAuditRequest["kind"], controller: AbortController): void {
    this.#scheduledCount -= 1;
    if (kind === "health_probe" && this.#healthController === controller) {
      this.#healthController = undefined;
    }
  }

  async #auditExclusive(
    request: SafetyAuditRequest,
    signal?: AbortSignal,
  ): Promise<SafetyVerdict> {
    signal?.throwIfAborted();
    if (this.supervisor.get(this.robotId, this.pluginId) === undefined) {
      throw new SafetyAuditError("UNAVAILABLE", `Safeguard Agent '${this.pluginId}' is not active`);
    }
    const deadlineMs = Math.min(request.deadlineMs, this.now() + this.reviewTimeoutMs);
    if (deadlineMs <= this.now()) {
      throw new SafetyAuditError("TIMEOUT", "Safeguard HR probe deadline elapsed");
    }
    const linked = linkedController(signal);
    const timer = setTimeout(() => {
      linked.controller.abort(new SafetyAuditError(
        "TIMEOUT",
        `Safeguard semantic review exceeded ${this.reviewTimeoutMs}ms or its caller deadline`,
      ));
    }, Math.max(0, deadlineMs - this.now()));
    timer.unref?.();
    const invocation: Invocation = {
      commandId: `safety-audit:${request.auditId}`,
      runId: request.auditId,
      robotId: this.robotId,
      principal: { id: "core:safety-audit", kind: "service", roles: ["safety"] },
      // This is already in the Safeguard plugin's minimum tool scope and tells
      // the Agent to ground its typed verdict in current sensor evidence.
      toolName: "safety_review",
      args: auditEnvelope(request),
      deadlineMs,
      sourceAgentId: "core:safety-audit",
      sourceSessionId: "core:safety-audit",
      priorityTier: "safety",
    };
    try {
      const result = await this.supervisor.dispatch(
        this.robotId,
        this.pluginId,
        invocation,
        { signal: linked.controller.signal },
      );
      if (this.now() > deadlineMs) {
        throw new SafetyAuditError("LATE", `Safety verdict '${request.auditId}' arrived late`);
      }
      if (result.status !== "succeeded") {
        throw new SafetyAuditError(
          result.errorCode === "TIMEOUT" ? "TIMEOUT" : "UNAVAILABLE",
          result.reason ?? `Safeguard run ended with ${result.status}`,
        );
      }
      return parseVerdict(result.canonicalJson, request.auditId);
    } catch (error) {
      if (linked.controller.signal.aborted && !(error instanceof SafetyAuditError)) {
        throw new SafetyAuditError("TIMEOUT", "Safeguard HR probe was cancelled or timed out", { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      linked.dispose();
    }
  }
}

export class FailClosedSafetyAuditPort implements SafetyAuditPort {
  async audit(): Promise<never> {
    throw new SafetyAuditError("UNAVAILABLE", "No structured Safeguard audit port is available");
  }
}

export interface AsyncSafetyIntentAuditTransitionPort {
  failStop(reason: string): Promise<void>;
  latchEmergency(reason: string): Promise<void>;
}

/**
 * Starts one semantic Safeguard review for an executable intent and returns
 * immediately. The action never waits for the LLM; a later block/error stops
 * work through the independent SafetySupervisor path.
 */
export class AsyncSafetyIntentAuditGuard implements ToolExecutionGuard {
  readonly name = "asynchronous-safeguard-intent-review";

  constructor(
    readonly port: SafetyAuditPort,
    readonly transitions: AsyncSafetyIntentAuditTransitionPort,
    readonly sensorEvidence: () => JsonObject,
    readonly now: () => number = Date.now,
    readonly onError?: (error: unknown) => void,
    readonly onAllow?: (verdict: SafetyVerdict) => void,
    readonly reviewTimeoutMs: number = DEFAULT_SAFETY_REVIEW_TIMEOUT_MS,
  ) {
    assertReviewTimeout(reviewTimeoutMs);
  }

  async evaluate(invocation: Invocation, tool: ToolDescriptor): Promise<SafetyDecision> {
    if (tool.classification !== "actuate") return { allowed: true };
    const auditId = `${invocation.runId}:${invocation.commandId}`;
    void this.port.audit({
      auditId,
      kind: "actuation",
      robotId: invocation.robotId,
      deadlineMs: Math.min(invocation.deadlineMs, this.now() + this.reviewTimeoutMs),
      invocation,
      tool,
      sensorEvidence: this.sensorEvidence(),
    }).then(async (verdict) => {
      if (verdict.verdict === "allow") {
        this.onAllow?.(verdict);
      } else if (verdict.verdict === "emergency") {
        await this.transitions.latchEmergency(`Asynchronous Safeguard emergency: ${verdict.reason}`);
      } else {
        await this.transitions.failStop(`Asynchronous Safeguard block: ${verdict.reason}`);
      }
    }).catch(async (error: unknown) => {
      this.onError?.(error);
      try {
        await this.transitions.failStop(`Asynchronous Safeguard review failed: ${errorMessage(error)}`);
      } catch (transitionError) {
        this.onError?.(transitionError);
      }
    });
    return { allowed: true };
  }
}

export class SafetyAuditError extends Error {
  constructor(
    readonly code: "UNAVAILABLE" | "TIMEOUT" | "INVALID" | "LATE" | "DEFERRED",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "SafetyAuditError";
  }
}

function assertReviewTimeout(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("Safeguard semantic review timeout must be a positive integer");
  }
}

function parseVerdict(value: JsonValue | undefined, auditId: string): SafetyVerdict {
  if (value === null || value === undefined || typeof value !== "object" || Array.isArray(value)) {
    throw new SafetyAuditError("INVALID", "Safeguard terminal result is missing or not an object");
  }
  const verdict = value.verdict;
  const reason = value.reason;
  const risk = value.risk;
  if (value.auditId !== auditId) {
    throw new SafetyAuditError("INVALID", `Safeguard auditId mismatch for '${auditId}'`);
  }
  if (verdict !== "allow" && verdict !== "block" && verdict !== "emergency") {
    throw new SafetyAuditError("INVALID", "Safeguard verdict is invalid");
  }
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new SafetyAuditError("INVALID", "Safeguard reason is missing");
  }
  if (risk !== "low" && risk !== "medium" && risk !== "high" && risk !== "critical") {
    throw new SafetyAuditError("INVALID", "Safeguard risk is invalid");
  }
  return Object.freeze({ auditId, verdict, reason, risk });
}

function auditEnvelope(request: SafetyAuditRequest): JsonObject {
  if (request.kind === "health_probe") {
    return {
      kind: request.kind,
      auditId: request.auditId,
      ...(request.sensorEvidence === undefined
        ? {}
        : { sensorEvidence: structuredClone(request.sensorEvidence) }),
    };
  }
  return {
    kind: request.kind,
    auditId: request.auditId,
    ...(request.sensorEvidence === undefined
      ? {}
      : { sensorEvidence: structuredClone(request.sensorEvidence) }),
    proposedInvocation: request.invocation as unknown as JsonObject,
    tool: {
      name: request.tool!.name,
      classification: request.tool!.classification,
      exclusiveResources: [...request.tool!.exclusiveResources],
      preemptible: request.tool!.preemptible,
      deadlineMs: request.tool!.deadlineMs,
    },
  };
}

function linkedController(signal?: AbortSignal): { controller: AbortController; dispose(): void } {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(signal?.reason);
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    dispose: () => signal?.removeEventListener("abort", onAbort),
  };
}

function rejectOnAuditAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(auditAbortReason(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      signal.removeEventListener("abort", onAbort);
      reject(auditAbortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

function auditAbortReason(signal: AbortSignal): SafetyAuditError {
  return signal.reason instanceof SafetyAuditError
    ? signal.reason
    : new SafetyAuditError(
      "TIMEOUT",
      "Safeguard HR probe was cancelled while waiting or running",
      { cause: signal.reason },
    );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
