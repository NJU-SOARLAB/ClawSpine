import { Arbitrator, type ResourceLease } from "./arbitrator.js";
import { BoundedEventQueue } from "./event-queue.js";
import { SafetyStateMachine } from "./safety-state.js";
import {
  cloneJson,
  priorityRank,
  stableJson,
  type CancellationCode,
  type CancellationReason,
  type CommandId,
  type EventEnqueueResult,
  type ExecutionOptions,
  type JsonObject,
  type ResourceName,
  type RobotEvent,
  type SafetyDecision,
  type ToolCommand,
  type ToolDefinition,
  type ToolExecutionGuard,
  type ToolExecutionResult,
  type ToolHandler,
} from "./types.js";

export interface ToolExecutionServiceOptions {
  readonly safety: SafetyStateMachine;
  readonly arbitrator?: Arbitrator;
  readonly eventQueue?: BoundedEventQueue;
  readonly guards?: readonly ToolExecutionGuard[];
  /** Number of completed command results retained for idempotent replay. */
  readonly completedCommandCapacity?: number;
  readonly now?: () => number;
}

interface CommandRecord {
  readonly fingerprint: string;
  readonly promise: Promise<ToolExecutionResult>;
  completed: boolean;
}

interface LinkedSignal {
  readonly dispose: () => void;
}

type ExecutionOutcome =
  | { readonly type: "succeeded"; readonly output: Awaited<ReturnType<ToolHandler["execute"]>> }
  | { readonly type: "failed"; readonly error: unknown };

type GuardOutcome =
  | { readonly type: "decided"; readonly decision: SafetyDecision }
  | { readonly type: "failed"; readonly error: unknown }
  | { readonly type: "aborted" };

/**
 * The sole framework-neutral tool execution pipeline.
 *
 * It centralizes command idempotency, safety/policy checks, arbitration,
 * timeout/cancellation, event delivery and resource cleanup. Adapters should
 * call this service instead of invoking a ToolHandler directly.
 */
export class ToolExecutionService {
  readonly #safety: SafetyStateMachine;
  readonly #arbitrator: Arbitrator;
  readonly #eventQueue: BoundedEventQueue | undefined;
  readonly #guards: readonly ToolExecutionGuard[];
  readonly #completedCommandCapacity: number;
  readonly #now: () => number;
  readonly #tools = new Map<string, ToolHandler>();
  readonly #commands = new Map<CommandId, CommandRecord>();
  readonly #completedOrder: CommandId[] = [];
  readonly #controllers = new Map<CommandId, AbortController>();
  #disposed = false;

  constructor(options: ToolExecutionServiceOptions) {
    const capacity = options.completedCommandCapacity ?? 1_000;
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("completedCommandCapacity must be a positive safe integer");
    }
    this.#safety = options.safety;
    this.#arbitrator = options.arbitrator ?? new Arbitrator();
    this.#eventQueue = options.eventQueue;
    this.#guards = [...(options.guards ?? [])];
    this.#completedCommandCapacity = capacity;
    this.#now = options.now ?? Date.now;
  }

  register(handler: ToolHandler): void {
    this.#assertUsable();
    validateDefinition(handler.descriptor);
    if (this.#tools.has(handler.descriptor.name)) {
      throw new Error(`Tool '${handler.descriptor.name}' is already registered`);
    }
    this.#tools.set(handler.descriptor.name, handler);
  }

  unregister(toolName: string): boolean {
    this.#assertUsable();
    return this.#tools.delete(toolName);
  }

  listTools(): ToolDefinition[] {
    return [...this.#tools.values()]
      .map(({ descriptor }) => cloneDefinition(descriptor))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  execute(
    input: ToolCommand,
    options: ExecutionOptions = {},
  ): Promise<ToolExecutionResult> {
    this.#assertUsable();
    const command = cloneCommand(input);
    const fingerprint = commandFingerprint(command);
    const existing = this.#commands.get(command.commandId);
    if (existing !== undefined) {
      if (existing.fingerprint === fingerprint) {
        return existing.promise;
      }
      const timestampMs = this.#now();
      return Promise.resolve({
        commandId: command.commandId,
        runId: command.runId,
        robotId: command.robotId,
        toolName: command.toolName,
        mediaRefs: [],
        startedAtMs: timestampMs,
        completedAtMs: timestampMs,
        durationMs: 0,
        finalResources: [],
        status: "rejected",
        errorCode: "COMMAND_ID_CONFLICT",
        reason: `Command id '${command.commandId}' was already used for a different command`,
      });
    }

    const promise = this.#run(command, options);
    const record: CommandRecord = { fingerprint, promise, completed: false };
    this.#commands.set(command.commandId, record);
    void promise.then(
      () => this.#markCompleted(command.commandId, record),
      () => this.#markCompleted(command.commandId, record),
    );
    return promise;
  }

  cancel(commandId: CommandId, reason?: CancellationReason): boolean {
    const controller = this.#controllers.get(commandId);
    if (controller === undefined) {
      return false;
    }
    const normalized = reason ?? {
      code: "CANCELLED" as const,
      message: `Command '${commandId}' was cancelled`,
    };
    if (!controller.signal.aborted) {
      controller.abort({ ...normalized });
    }
    // This requests cancellation only. The lease remains held until the
    // cooperative handler settles and #run reaches its finally block.
    this.#arbitrator.cancel(commandId, normalized);
    return true;
  }

  cancelAll(reason?: CancellationReason): number {
    const ids = [...this.#controllers.keys()];
    for (const commandId of ids) {
      this.cancel(commandId, reason);
    }
    return ids.length;
  }

  /** Cancels active work and prevents new registration/execution. */
  dispose(reason?: CancellationReason): number {
    if (this.#disposed) {
      return 0;
    }
    this.#disposed = true;
    return this.cancelAll(
      reason ?? { code: "CANCELLED", message: "Tool execution service was disposed" },
    );
  }

  get activeCount(): number {
    return this.#controllers.size;
  }

  get arbitrator(): Arbitrator {
    return this.#arbitrator;
  }

  async #run(
    command: ToolCommand,
    options: ExecutionOptions,
  ): Promise<ToolExecutionResult> {
    const startedAt = this.#now();
    const controller = new AbortController();
    this.#controllers.set(command.commandId, controller);
    const linkedSignals: LinkedSignal[] = [];
    let lease: ResourceLease | undefined;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimeout: ReturnType<typeof setTimeout> | undefined;

    if (options.signal !== undefined) {
      linkedSignals.push(linkAbortSignal(options.signal, controller));
    }
    const deadlineDelayMs = command.deadlineMs - this.#now();
    if (deadlineDelayMs <= 0) {
      controller.abort({
        code: "TIMEOUT",
        message: `Invocation '${command.runId}' deadline has elapsed`,
      } satisfies CancellationReason);
    } else {
      deadlineTimeout = setTimeout(() => {
        if (!controller.signal.aborted) {
          const reason: CancellationReason = {
            code: "TIMEOUT",
            message: `Invocation '${command.runId}' deadline has elapsed`,
          };
          controller.abort(reason);
          this.#arbitrator.cancel(command.commandId, reason);
        }
      }, deadlineDelayMs);
    }

    try {
      const earlyAbort = this.#abortedResult(command, startedAt, controller.signal);
      if (earlyAbort !== undefined) {
        return earlyAbort;
      }

      const handler = this.#tools.get(command.toolName);
      if (handler === undefined) {
        return this.#rejected(
          command,
          startedAt,
          "TOOL_NOT_FOUND",
          `Tool '${command.toolName}' is not registered`,
        );
      }

      const safetyDecision = this.#safety.evaluate(handler.descriptor);
      if (!safetyDecision.allowed) {
        return this.#rejected(
          command,
          startedAt,
          "UNSAFE_STATE",
          safetyDecision.reason ?? "Tool is not allowed in the current safety state",
        );
      }

      for (const guard of this.#guards) {
        const guardOutcome = await Promise.race<GuardOutcome>([
          Promise.resolve()
            .then(() => guard.evaluate(command, handler.descriptor))
            .then<GuardOutcome, GuardOutcome>(
              (decision) => ({ type: "decided", decision }),
              (error: unknown) => ({ type: "failed", error }),
            ),
          abortOutcome(controller.signal),
        ]);
        if (guardOutcome.type === "aborted") {
          return this.#abortedResult(command, startedAt, controller.signal)!;
        }
        if (guardOutcome.type === "failed") {
          throw new Error(
            `Execution guard '${guard.name}' failed: ${errorMessage(guardOutcome.error)}`,
            { cause: guardOutcome.error },
          );
        }
        const { decision } = guardOutcome;
        if (!decision.allowed) {
          return this.#rejected(
            command,
            startedAt,
            "POLICY_REJECTED",
            decision.reason ?? `Execution guard '${guard.name}' rejected the command`,
          );
        }
      }

      const arbitration = await this.#arbitrator.acquire(
        {
          commandId: command.commandId,
          priorityTier: command.priorityTier,
          resources: executionResources(handler.descriptor),
          preemptible: handler.descriptor.preemptible,
        },
        controller.signal,
      );
      if (arbitration.status === "aborted") {
        if (!controller.signal.aborted) controller.abort(arbitration.reason);
        return this.#abortedResult(command, startedAt, controller.signal)!;
      }
      if (arbitration.status === "rejected") {
        const completedAtMs = this.#now();
        return {
          commandId: command.commandId,
          runId: command.runId,
          robotId: command.robotId,
          toolName: command.toolName,
          mediaRefs: [],
          startedAtMs: startedAt,
          completedAtMs,
          durationMs: elapsed(completedAtMs, startedAt),
          finalResources: [],
          status: "rejected",
          errorCode: arbitration.code,
          reason: arbitration.reason,
          ...(arbitration.holderCommandId === undefined
            ? {}
            : { lockHolderCommandId: arbitration.holderCommandId }),
        };
      }
      lease = arbitration.lease;
      linkedSignals.push(linkAbortSignal(lease.signal, controller));

      const abortBeforeExecution = this.#abortedResult(
        command,
        startedAt,
        controller.signal,
      );
      if (abortBeforeExecution !== undefined) {
        return abortBeforeExecution;
      }

      if (handler.descriptor.deadlineMs > 0) {
        timeout = setTimeout(() => {
          if (!controller.signal.aborted) {
            controller.abort({
              code: "TIMEOUT",
              message: `Tool '${command.toolName}' exceeded ${handler.descriptor.deadlineMs} ms`,
            } satisfies CancellationReason);
            this.#arbitrator.cancel(command.commandId, {
              code: "TIMEOUT",
              message: `Tool '${command.toolName}' exceeded ${handler.descriptor.deadlineMs} ms`,
            });
          }
        }, handler.descriptor.deadlineMs);
      }

      let outcome: ExecutionOutcome;
      try {
        const output = await handler.execute(cloneJson(command.args), {
          invocation: command,
          signal: controller.signal,
          emit: (event) => this.#emit(event),
        });
        outcome = { type: "succeeded", output };
      } catch (error) {
        outcome = { type: "failed", error };
      }
      const abortAfterDrain = this.#abortedResult(command, startedAt, controller.signal);
      if (abortAfterDrain !== undefined) {
        return abortAfterDrain;
      }
      if (outcome.type === "failed") {
        const completedAtMs = this.#now();
        return {
          commandId: command.commandId,
          runId: command.runId,
          robotId: command.robotId,
          toolName: command.toolName,
          mediaRefs: [],
          startedAtMs: startedAt,
          completedAtMs,
          durationMs: elapsed(completedAtMs, startedAt),
          finalResources: [],
          status: "failed",
          errorCode: "EXECUTION_ERROR",
          reason: errorMessage(outcome.error),
        };
      }
      const completedAtMs = this.#now();
      return {
        commandId: command.commandId,
        runId: command.runId,
        robotId: command.robotId,
        toolName: command.toolName,
        mediaRefs: [],
        startedAtMs: startedAt,
        completedAtMs,
        durationMs: elapsed(completedAtMs, startedAt),
        finalResources: [],
        status: "succeeded",
        canonicalJson: cloneJson(outcome.output),
      };
    } catch (error) {
      const aborted = this.#abortedResult(command, startedAt, controller.signal);
      if (aborted !== undefined) {
        return aborted;
      }
      const completedAtMs = this.#now();
      return {
        commandId: command.commandId,
        runId: command.runId,
        robotId: command.robotId,
        toolName: command.toolName,
        mediaRefs: [],
        startedAtMs: startedAt,
        completedAtMs,
        durationMs: elapsed(completedAtMs, startedAt),
        finalResources: [],
        status: "failed",
        errorCode: "EXECUTION_ERROR",
        reason: errorMessage(error),
      };
    } finally {
      if (timeout !== undefined) {
        clearTimeout(timeout);
      }
      if (deadlineTimeout !== undefined) {
        clearTimeout(deadlineTimeout);
      }
      for (const linkedSignal of linkedSignals) {
        linkedSignal.dispose();
      }
      lease?.release();
      if (this.#controllers.get(command.commandId) === controller) {
        this.#controllers.delete(command.commandId);
      }
    }
  }

  #emit(event: RobotEvent): EventEnqueueResult {
    if (this.#eventQueue === undefined) {
      return {
        status: "dropped",
        droppedEvent: { ...event, payload: cloneJson(event.payload) },
      };
    }
    return this.#eventQueue.enqueue(event);
  }

  #rejected(
    command: ToolCommand,
    startedAt: number,
    errorCode: Extract<ToolExecutionResult, { status: "rejected" }>["errorCode"],
    reason: string,
  ): ToolExecutionResult {
    const completedAtMs = this.#now();
    return {
      commandId: command.commandId,
      runId: command.runId,
      robotId: command.robotId,
      toolName: command.toolName,
      mediaRefs: [],
      startedAtMs: startedAt,
      completedAtMs,
      durationMs: elapsed(completedAtMs, startedAt),
      finalResources: [],
      status: "rejected",
      errorCode,
      reason,
    };
  }

  #abortedResult(
    command: ToolCommand,
    startedAt: number,
    signal: AbortSignal,
  ): ToolExecutionResult | undefined {
    if (!signal.aborted) {
      return undefined;
    }
    const reason = cancellationReason(signal.reason);
    const completedAtMs = this.#now();
    return {
      commandId: command.commandId,
      runId: command.runId,
      robotId: command.robotId,
      toolName: command.toolName,
      mediaRefs: [],
      startedAtMs: startedAt,
      completedAtMs,
      durationMs: elapsed(completedAtMs, startedAt),
      finalResources: [],
      status: "aborted",
      errorCode: reason.code,
      reason: reason.message,
      ...(reason.byCommandId === undefined ? {} : { byCommandId: reason.byCommandId }),
    };
  }

  #markCompleted(commandId: CommandId, record: CommandRecord): void {
    if (record.completed || this.#commands.get(commandId) !== record) {
      return;
    }
    record.completed = true;
    this.#completedOrder.push(commandId);
    while (this.#completedOrder.length > this.#completedCommandCapacity) {
      const oldestId = this.#completedOrder.shift();
      if (oldestId === undefined) {
        break;
      }
      const oldest = this.#commands.get(oldestId);
      if (oldest?.completed === true) {
        this.#commands.delete(oldestId);
      }
    }
  }

  #assertUsable(): void {
    if (this.#disposed) {
      throw new Error("Tool execution service has been disposed");
    }
  }
}

function validateDefinition(definition: ToolDefinition): void {
  if (definition.name.length === 0) {
    throw new RangeError("tool name cannot be empty");
  }
  if (!Number.isFinite(definition.deadlineMs) || definition.deadlineMs < 0) {
    throw new RangeError("tool deadlineMs must be a non-negative finite number");
  }
  for (const resource of definition.exclusiveResources) {
    if (resource.length === 0) {
      throw new RangeError("tool resource names cannot be empty");
    }
  }
}

function cloneDefinition(definition: ToolDefinition): ToolDefinition {
  return {
    ...definition,
    inputSchema: cloneJson(definition.inputSchema as JsonObject),
    outputSchema: cloneJson(definition.outputSchema as JsonObject),
    exclusiveResources: [...definition.exclusiveResources],
  };
}

function cloneCommand(command: ToolCommand): ToolCommand {
  priorityRank(command.priorityTier);
  if (!Number.isFinite(command.deadlineMs)) {
    throw new RangeError("invocation deadline must be finite");
  }
  return {
    commandId: command.commandId,
    runId: command.runId,
    robotId: command.robotId,
    principal: {
      id: command.principal.id,
      kind: command.principal.kind,
      roles: [...command.principal.roles],
      ...(command.principal.attributes === undefined
        ? {}
        : { attributes: cloneJson(command.principal.attributes) }),
    },
    toolName: command.toolName,
    args: cloneJson(command.args),
    deadlineMs: command.deadlineMs,
    sourceAgentId: command.sourceAgentId,
    sourceSessionId: command.sourceSessionId,
    priorityTier: command.priorityTier,
  };
}

function commandFingerprint(command: ToolCommand): string {
  return JSON.stringify([
    command.runId,
    command.robotId,
    command.principal.id,
    command.principal.kind,
    [...command.principal.roles].sort(),
    command.principal.attributes === undefined
      ? null
      : stableJson(command.principal.attributes),
    command.toolName,
    command.priorityTier,
    stableJson(command.args),
    command.deadlineMs,
    command.sourceAgentId,
    command.sourceSessionId,
  ]);
}

function executionResources(definition: ToolDefinition): ResourceName[] {
  const resources = [...definition.exclusiveResources];
  if (!definition.isConcurrencySafe) {
    resources.push(`tool:${definition.name}`);
  }
  return [...new Set(resources)];
}

function linkAbortSignal(source: AbortSignal, target: AbortController): LinkedSignal {
  const forward = (): void => {
    if (!target.signal.aborted) {
      target.abort(cancellationReason(source.reason));
    }
  };
  if (source.aborted) {
    forward();
    return { dispose: () => undefined };
  }
  source.addEventListener("abort", forward, { once: true });
  return { dispose: () => source.removeEventListener("abort", forward) };
}

function abortOutcome(signal: AbortSignal): Promise<{ readonly type: "aborted" }> {
  if (signal.aborted) {
    return Promise.resolve({ type: "aborted" });
  }
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve({ type: "aborted" }), { once: true });
  });
}

function cancellationReason(reason: unknown): CancellationReason {
  if (isCancellationReason(reason)) {
    return {
      code: reason.code,
      message: reason.message,
      ...(reason.byCommandId === undefined ? {} : { byCommandId: reason.byCommandId }),
    };
  }
  if (reason instanceof Error) {
    return { code: "CANCELLED", message: reason.message };
  }
  return {
    code: "CANCELLED",
    message: typeof reason === "string" ? reason : "Command was cancelled",
  };
}

function isCancellationReason(value: unknown): value is CancellationReason {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const candidate = value as {
    code?: unknown;
    message?: unknown;
    byCommandId?: unknown;
  };
  return (
    isCancellationCode(candidate.code) &&
    typeof candidate.message === "string" &&
    (candidate.byCommandId === undefined || typeof candidate.byCommandId === "string")
  );
}

function isCancellationCode(value: unknown): value is CancellationCode {
  return value === "CANCELLED" || value === "PREEMPTED" || value === "TIMEOUT";
}

function elapsed(now: number, startedAt: number): number {
  return Math.max(0, now - startedAt);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
