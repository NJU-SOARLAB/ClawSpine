import {
  BoundedEventQueue,
  type AgentPluginSpec,
  type EventQueueStats,
  type ExecutionResult,
  type Invocation,
  type JsonObject,
  type JsonValue,
  type RobotEvent,
} from "@clawspine/core";
import { createHash, randomUUID } from "node:crypto";
import type {
  Agent,
  AgentCancelCause,
  AgentHandle,
  AgentSetup,
  CancelOptions,
  ContentBlock,
  Context,
  CreateAgentOptions,
  ResumeAgentOptions,
  SessionPersistence,
  SessionIdType,
  ToolExecution,
  ToolRunContext,
  UserMessage,
} from "./compat/index.js";
import { createUserMessage, SessionId } from "./compat/index.js";
import type {
  DshAgentPluginSpec,
  PreparedAgentPlugin,
} from "./agent-plugins.js";
import {
  defaultAgentSessionTitle,
  ensureAgentSessionTitle,
  type AgentSessionTitlePort,
} from "./agent-session-title.js";
import { ClawSpineDshError } from "./errors.js";
import { assertRunId, snapshotJson, stableJson } from "./json.js";
import type {
  TerminalResultChannel,
  TerminalResultValue,
  TerminalRun,
} from "./terminal-results.js";

export type UserInputBlock = Extract<ContentBlock, { type: "text" | "image" }>;
export type AgentOpenMode = "create" | "resume" | "restore-or-create";

export interface AgentOpenOptions {
  readonly robotId: string;
  readonly pluginId: string;
  /** Explicit: resume failures are never silently converted into fresh sessions. */
  readonly mode: AgentOpenMode;
  readonly signal?: AbortSignal;
}

export interface DispatchInvocation extends Omit<Invocation, "runId"> {
  /** Omit only at trusted in-process boundaries to request UUID generation. */
  readonly runId?: string;
}

export interface DispatchOptions {
  readonly signal?: AbortSignal;
  /** DSH attachment-backed images or extra text placed after the JSON envelope. */
  readonly additionalContent?: readonly UserInputBlock[];
}

export interface AgentMessageInput {
  readonly content: readonly UserInputBlock[];
}

export interface ActiveAgentView {
  readonly robotId: string;
  readonly pluginId: string;
  readonly sessionId: SessionIdType;
  readonly status: Agent["status"];
  /** Present only while a trusted typed dispatch owns the terminal channel. */
  readonly activeRunId?: string;
}

/** Host-only authority snapshot; never reconstructed from a model's arguments. */
export interface TrustedToolInvocation {
  readonly robotId: string;
  readonly pluginId: string;
  readonly sessionId: SessionIdType;
  /** The parent HR dispatch, not the current tool's rootCallId. Deep-frozen. */
  readonly invocation: Invocation;
}

export interface AgentEventSubscription {
  readonly robotId: string;
  readonly pluginId: string;
  readonly stats: EventQueueStats;
  next(signal?: AbortSignal): Promise<RobotEvent>;
  drain(maxItems?: number): readonly RobotEvent[];
  close(): void;
}

export interface AgentSupervisorOptions {
  readonly eventQueueCapacity?: number;
  /**
   * How many dispatches may wait for one Agent's run slot. Waiting is bounded so
   * a runaway producer is refused instead of accumulating work the Agent can
   * never reach before every deadline elapses.
   */
  readonly dispatchQueueCapacity?: number;
  readonly completedRunCapacity?: number;
  readonly now?: () => number;
  readonly newRunId?: () => string;
}

interface AgentRegistryPort {
  get(id: SessionIdType): Agent | undefined;
  create(options: CreateAgentOptions): Promise<AgentHandle>;
  resume(options: ResumeAgentOptions): Promise<AgentHandle>;
}

interface AgentPluginProvider {
  require(id: string): Readonly<DshAgentPluginSpec>;
  prepare<K extends string | undefined>(
    requested: DshAgentPluginSpec<K>,
    additionalSetup?: AgentSetup,
    signal?: AbortSignal,
  ): Promise<PreparedAgentPlugin<K>>;
}

interface ActiveRecord {
  readonly key: string;
  readonly robotId: string;
  readonly pluginId: string;
  readonly sessionId: SessionIdType;
  readonly spec: Readonly<DshAgentPluginSpec>;
  readonly prepared: PreparedAgentPlugin;
  readonly handle: AgentHandle;
  readonly invocationCapabilities: InvocationCapabilities;
  readonly terminal?: TerminalResultChannel;
  /**
   * Serialises dispatches onto this Agent's single run slot.
   *
   * One terminal Agent can only own one run, but several unrelated callers
   * dispatch to the same Agent: the platform's periodic Safeguard health probe,
   * an Agent's `invoke_hr_*` proxy tool, and the remote adapter. They live in
   * different packages and cannot coordinate with each other, so serialising
   * here — where the one-run invariant is actually owned — is what keeps a
   * health probe from hard-failing a command audit.
   */
  dispatchTail?: Promise<void>;
  queuedDispatches?: number;
  activeRun?: {
    readonly runId: string;
    readonly invocation: Invocation;
    readonly terminal: TerminalRun;
    readonly controller: AbortController;
    /** Exact rc.6 turn capability that claimed the trusted invocation envelope. */
    turnSignal?: AbortSignal;
    turn?: number;
    cancelledByAgentControl?: boolean;
    agentCancelIssued?: boolean;
    /** Fail-closed protocol violation which must outrank cancellation mapping. */
    terminalViolation?: ClawSpineDshError;
  };
  disposing?: Promise<void>;
}

interface RunRecord {
  readonly fingerprint: string;
  readonly promise: Promise<ExecutionResult>;
  completed: boolean;
}

interface NativeToolCapability {
  readonly record: ActiveRecord;
  readonly run: NonNullable<ActiveRecord["activeRun"]>;
  readonly callerSignal: AbortSignal;
  readonly token: ToolExecution["token"];
  readonly agent: Agent;
  readonly name: string;
  readonly callId: ToolExecution["callId"];
  readonly rootCallId: ToolExecution["rootCallId"];
  readonly arguments: unknown;
}

interface SubscriptionRecord {
  readonly queue: BoundedEventQueue;
  readonly controller: AbortController;
  closed: boolean;
}

function assertPortableComponent(value: string, label: string): void {
  if (value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`${label} must be 1-256 printable characters`);
  }
}

function keyOf(robotId: string, pluginId: string): string {
  return `${robotId.length}:${robotId}${pluginId}`;
}

/** Collision-free, stable identity shared by the DSH Agent and Session. */
export function stableAgentSessionId(robotId: string, pluginId: string): SessionIdType {
  assertPortableComponent(robotId, "robotId");
  assertPortableComponent(pluginId, "pluginId");
  const digest = createHash("sha256")
    .update(String(Buffer.byteLength(robotId, "utf8")))
    .update(":")
    .update(robotId, "utf8")
    .update(pluginId, "utf8")
    .digest("base64url");
  return SessionId(`clawspine:${digest}`);
}

function cloneInputBlocks(blocks: readonly UserInputBlock[]): UserInputBlock[] {
  return blocks.map((block) => ({ ...block }));
}

function invocationMessage(
  invocation: Invocation,
  additionalContent: readonly UserInputBlock[],
) {
  return createUserMessage({
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ protocol: "clawspine.invocation.v1", invocation }),
      },
      ...cloneInputBlocks(additionalContent),
    ],
    source: { kind: "clawspine-runtime" as const },
  });
}

/**
 * Process-local bridge across rc.6's durable inbox snapshot boundary.
 *
 * `Session.append()` clones messages, so the object returned by
 * `createUserMessage()` is not the object later proposed at `agent/pre-step`.
 * The random message id is used only during the synchronous inbox insertion to
 * capture that exact cloned object. The id is then consumed, and only object
 * identity can claim the one-shot typed-run capability.
 */
class InvocationCapabilities {
  readonly #pending = new Map<string, string>();
  #inserted = new WeakMap<UserMessage, string>();

  mint(invocation: Invocation, additionalContent: readonly UserInputBlock[]): UserMessage {
    const message = invocationMessage(invocation, additionalContent);
    this.#pending.set(String(message.id), invocation.runId);
    return message;
  }

  inserted(message: UserMessage): void {
    const id = String(message.id);
    const runId = this.#pending.get(id);
    if (runId === undefined) return;
    this.#pending.delete(id);
    this.#inserted.set(message, runId);
  }

  revoke(message: UserMessage): void {
    this.#pending.delete(String(message.id));
    this.#inserted.delete(message);
  }

  claim(messages: readonly UserMessage[]): string | undefined {
    let claimed: string | undefined;
    for (const message of messages) {
      const runId = this.#inserted.get(message);
      if (runId === undefined) continue;
      this.#inserted.delete(message);
      if (claimed === undefined) claimed = runId;
      else if (claimed !== runId) return undefined;
    }
    return claimed;
  }

  dispose(): void {
    this.#pending.clear();
    this.#inserted = new WeakMap<UserMessage, string>();
  }
}

function controlMessage(input: AgentMessageInput) {
  if (input.content.length === 0) throw new TypeError("agent message content cannot be empty");
  return createUserMessage({
    content: cloneInputBlocks(input.content),
    source: { kind: "clawspine-runtime" as const },
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function executionBase(invocation: Invocation, startedAtMs: number, completedAtMs: number) {
  return {
    commandId: invocation.commandId,
    runId: invocation.runId,
    robotId: invocation.robotId,
    toolName: invocation.toolName,
    mediaRefs: [],
    startedAtMs,
    completedAtMs,
    durationMs: Math.max(0, completedAtMs - startedAtMs),
    finalResources: [],
  } as const;
}

function rejected(
  invocation: Invocation,
  now: number,
  reason: string,
): ExecutionResult {
  return {
    ...executionBase(invocation, now, now),
    status: "rejected",
    errorCode: "POLICY_REJECTED",
    reason,
  };
}

function abortedBeforeStart(
  invocation: Invocation,
  now: number,
  reason: unknown,
): ExecutionResult {
  return {
    ...executionBase(invocation, now, now),
    status: "aborted",
    errorCode: "CANCELLED",
    reason: errorMessage(reason),
  };
}

function linkedAbortSignal(
  first: AbortSignal,
  second: AbortSignal,
): { readonly signal: AbortSignal; readonly dispose: () => void } {
  const controller = new AbortController();
  const abortFirst = () => controller.abort(first.reason);
  const abortSecond = () => controller.abort(second.reason);
  if (first.aborted) abortFirst();
  else first.addEventListener("abort", abortFirst, { once: true });
  if (!controller.signal.aborted) {
    if (second.aborted) abortSecond();
    else second.addEventListener("abort", abortSecond, { once: true });
  }
  return {
    signal: controller.signal,
    dispose: () => {
      first.removeEventListener("abort", abortFirst);
      second.removeEventListener("abort", abortSecond);
    },
  };
}

/**
 * Owns stable DSH AgentHandles and is the only ClawSpine component that drives
 * their lifecycle. DSH remains the owner of the actual loop and session log.
 */
export class AgentSupervisor {
  private readonly agents: AgentRegistryPort;
  private readonly eventQueueCapacity: number;
  private readonly dispatchQueueCapacity: number;
  private readonly completedRunCapacity: number;
  private readonly now: () => number;
  private readonly newRunId: () => string;
  private readonly active = new Map<string, ActiveRecord>();
  private readonly opening = new Map<string, Promise<ActiveRecord>>();
  private readonly runs = new Map<string, RunRecord>();
  private readonly completedRuns: string[] = [];
  private readonly subscriptions = new Map<string, Set<SubscriptionRecord>>();
  /** Exact registry execution objects admitted by our monotonic native guard. */
  private readonly nativeToolCapabilities = new WeakMap<ToolExecution, NativeToolCapability>();
  private sessionTitles: AgentSessionTitlePort | undefined;
  private disposed = false;

  constructor(
    private readonly ctx: Context,
    private readonly plugins: AgentPluginProvider,
    options: AgentSupervisorOptions = {},
  ) {
    this.agents = ctx.agents;
    this.eventQueueCapacity = options.eventQueueCapacity ?? 256;
    this.dispatchQueueCapacity = options.dispatchQueueCapacity ?? 8;
    this.completedRunCapacity = options.completedRunCapacity ?? 1_000;
    this.now = options.now ?? Date.now;
    this.newRunId = options.newRunId ?? randomUUID;
    if (!Number.isSafeInteger(this.eventQueueCapacity) || this.eventQueueCapacity < 1) {
      throw new RangeError("eventQueueCapacity must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.dispatchQueueCapacity) || this.dispatchQueueCapacity < 1) {
      throw new RangeError("dispatchQueueCapacity must be a positive safe integer");
    }
    if (!Number.isSafeInteger(this.completedRunCapacity) || this.completedRunCapacity < 1) {
      throw new RangeError("completedRunCapacity must be a positive safe integer");
    }

    // Session titles are presentation metadata rather than an Agent-loop
    // dependency. Dynamic injection lets the runtime start headlessly, then
    // catches up every live Agent if the public rc.6 title service appears or
    // reloads. The injected fiber is owned and cleaned up by this Cordis fiber.
    if (typeof ctx.inject === "function") {
      ctx.inject(["sessionTitle"], (titleCtx) => {
        const titles = titleCtx.sessionTitle;
        this.sessionTitles = titles;
        for (const record of this.active.values()) this.ensureNativeSessionTitle(record);
        return () => {
          if (this.sessionTitles === titles) this.sessionTitles = undefined;
        };
      });
    }
    ctx.effect(() => () => this.dispose());
  }

  async open(options: AgentOpenOptions): Promise<ActiveAgentView> {
    this.assertUsable();
    const spec = this.plugins.require(options.pluginId);
    const key = keyOf(options.robotId, options.pluginId);
    const existing = this.active.get(key);
    if (existing !== undefined) return this.view(existing);
    const pending = this.opening.get(key);
    if (pending !== undefined) return this.view(await pending);

    const operation = this.createRecord(options, spec);
    this.opening.set(key, operation);
    try {
      const record = await operation;
      if (this.disposed) {
        await record.handle.dispose();
        throw new ClawSpineDshError("SUPERVISOR_DISPOSED", "agent supervisor was disposed during open");
      }
      this.active.set(key, record);
      this.ensureNativeSessionTitle(record);
      this.emit(record, "agent.opened", "info", {
        mode: options.mode,
        sessionId: record.sessionId,
      });
      return this.view(record);
    } finally {
      if (this.opening.get(key) === operation) this.opening.delete(key);
    }
  }

  get(robotId: string, pluginId: string): ActiveAgentView | undefined {
    const record = this.active.get(keyOf(robotId, pluginId));
    return record === undefined ? undefined : this.view(record);
  }

  list(): readonly ActiveAgentView[] {
    return Object.freeze([...this.active.values()].map((record) => this.view(record)));
  }

  /**
   * Resolve an actual native tool body back to the typed dispatch which owns
   * its turn. Session IDs alone, direct Web turns and copied JSON envelopes
   * confer no authority. Alpha.1 preserves the registry execution object while
   * fusing timeout/wrapper cancellation into a new body signal. Bind the exact
   * guarded object/token to its original turn rather than comparing child and
   * parent signal identity; copied execution contexts still fail closed.
   */
  requireToolInvocation(exec: ToolRunContext): Readonly<TrustedToolInvocation> {
    this.assertUsable();
    const capability = this.nativeToolCapabilities.get(exec);
    const record = capability?.record;
    const run = record?.activeRun;
    if (capability === undefined || record === undefined || run === undefined
      || this.active.get(record.key) !== record || capability.run !== run || record.disposing !== undefined
      || run.turnSignal === undefined || capability.callerSignal !== run.turnSignal
      || run.turnSignal.aborted || exec.signal.aborted || run.controller.signal.aborted
      || run.terminal.status() !== "pending" || run.invocation.deadlineMs <= this.now()
      || exec.agent !== capability.agent || exec.agent !== record.handle.agent || exec.agent.id !== record.sessionId
      || exec.token !== capability.token || exec.name !== capability.name
      || exec.callId !== capability.callId || exec.rootCallId !== capability.rootCallId
      || exec.arguments !== capability.arguments
      || exec.parent !== undefined || typeof exec.callId !== "string"
      || exec.callId.length === 0 || exec.rootCallId !== exec.callId
      || !record.spec.toolAllowlist.includes(exec.name)) {
      throw new ClawSpineDshError(
        "UNTRUSTED_TOOL_INVOCATION",
        "Tool requires the exact active, unexpired native-root typed invocation capability",
      );
    }
    return Object.freeze({
      robotId: record.robotId,
      pluginId: record.pluginId,
      sessionId: record.sessionId,
      invocation: run.invocation,
    });
  }

  async dispatch(
    robotId: string,
    pluginId: string,
    input: DispatchInvocation,
    options: DispatchOptions = {},
  ): Promise<ExecutionResult> {
    this.assertUsable();
    const record = this.requireRecord(robotId, pluginId);
    const runId = input.runId ?? this.newRunId();
    try {
      assertRunId(runId);
    } catch (error) {
      const unsafe = { ...input, runId: String(runId) } as Invocation;
      return rejected(unsafe, this.now(), errorMessage(error));
    }
    const invocation = snapshotJson(
      { ...input, runId },
      "ClawSpine invocation",
    ) as unknown as Invocation;
    const fingerprint = `${record.key}:${stableJson(invocation as unknown as JsonValue)}`;
    const existing = this.runs.get(runId);
    if (existing !== undefined) {
      if (existing.fingerprint === fingerprint) return existing.promise;
      return rejected(invocation, this.now(), `runId ${JSON.stringify(runId)} was already used for another invocation`);
    }
    if (invocation.robotId !== robotId) {
      return rejected(invocation, this.now(), "invocation robotId does not match the addressed Agent");
    }
    if (!(record.spec.dispatchAllowlist ?? record.spec.toolAllowlist).includes(invocation.toolName)) {
      return rejected(invocation, this.now(), `dispatch entry ${JSON.stringify(invocation.toolName)} is outside plugin ${pluginId}'s allowlist`);
    }
    if (!Number.isSafeInteger(invocation.deadlineMs) || invocation.deadlineMs <= this.now()) {
      return rejected(invocation, this.now(), "invocation deadlineMs must be a future epoch millisecond");
    }
    if (options.signal?.aborted) {
      return abortedBeforeStart(invocation, this.now(), options.signal.reason);
    }
    if (record.terminal === undefined) {
      return rejected(invocation, this.now(), `agent plugin ${pluginId} has no terminal result channel`);
    }
    const extra = options.additionalContent ?? [];
    if (extra.some((block) => block.type === "image")
      && !record.prepared.model.modelInfo.inputModalities?.includes("image")) {
      return rejected(invocation, this.now(), `resolved model does not support image input for plugin ${pluginId}`);
    }
    const chain = record.queuedDispatches ?? 0;
    if (chain > this.dispatchQueueCapacity) {
      return rejected(
        invocation,
        this.now(),
        `agent ${pluginId} already has ${chain - 1} dispatches waiting for its run slot`,
      );
    }

    // Register the run record around the *queued* promise, so an idempotent
    // retry of the same runId still joins this dispatch while it waits.
    const promise = this.admit(record, invocation, extra, options.signal);
    const runRecord: RunRecord = { fingerprint, promise, completed: false };
    this.runs.set(runId, runRecord);
    void promise.then(
      () => this.markRunCompleted(runId, runRecord),
      () => this.markRunCompleted(runId, runRecord),
    );
    return promise;
  }

  followup(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.requireRecord(robotId, pluginId).handle.agent.followup(controlMessage(input));
  }

  steer(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.requireRecord(robotId, pluginId).handle.agent.steer(controlMessage(input));
  }

  inject(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.requireRecord(robotId, pluginId).handle.agent.inject(controlMessage(input));
  }

  cancel(
    robotId: string,
    pluginId: string,
    cause: AgentCancelCause = { kind: "user" },
    options?: CancelOptions,
  ): void {
    const record = this.requireRecord(robotId, pluginId);
    record.activeRun?.terminal.cancel(new ClawSpineDshError(
      "TERMINAL_RUN_CANCELLED",
      `run ${record.activeRun.runId} was cancelled (${cause.kind})`,
    ));
    record.handle.agent.cancel(cause, options);
    this.emit(record, "agent.cancel-requested", "warning", { cause: snapshotJson(cause, "cancel cause") as JsonObject });
  }

  whenIdle(robotId: string, pluginId: string): Promise<void> {
    return this.requireRecord(robotId, pluginId).handle.agent.whenIdle();
  }

  subscribe(
    robotId: string,
    pluginId: string,
    capacity = this.eventQueueCapacity,
  ): AgentEventSubscription {
    if (!Number.isSafeInteger(capacity) || capacity < 1) {
      throw new RangeError("subscription capacity must be a positive safe integer");
    }
    const key = keyOf(robotId, pluginId);
    const record: SubscriptionRecord = {
      queue: new BoundedEventQueue(capacity),
      controller: new AbortController(),
      closed: false,
    };
    const group = this.subscriptions.get(key) ?? new Set<SubscriptionRecord>();
    group.add(record);
    this.subscriptions.set(key, group);

    const close = (): void => {
      if (record.closed) return;
      record.closed = true;
      record.controller.abort(new ClawSpineDshError("AGENT_NOT_ACTIVE", "event subscription closed"));
      group.delete(record);
      if (group.size === 0) this.subscriptions.delete(key);
    };
    return {
      robotId,
      pluginId,
      get stats() { return record.queue.stats; },
      next(signal?: AbortSignal): Promise<RobotEvent> {
        if (signal === undefined) return record.queue.next(record.controller.signal);
        const linked = linkedAbortSignal(signal, record.controller.signal);
        return record.queue.next(linked.signal).finally(linked.dispose);
      },
      drain(maxItems?: number): readonly RobotEvent[] {
        return record.queue.drain(maxItems);
      },
      close,
    };
  }

  async disposeAgent(robotId: string, pluginId: string): Promise<void> {
    const key = keyOf(robotId, pluginId);
    const record = this.active.get(key);
    if (record === undefined) return;
    if (record.disposing !== undefined) return record.disposing;
    record.disposing = this.disposeRecord(record);
    return record.disposing;
  }

  async disposePlugin(pluginId: string): Promise<void> {
    await Promise.allSettled([...this.opening.values()]);
    await Promise.all(
      [...this.active.values()]
        .filter((record) => record.pluginId === pluginId)
        .map((record) => this.disposeAgent(record.robotId, record.pluginId)),
    );
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await Promise.all(
      [...this.active.values()].map((record) => this.disposeAgent(record.robotId, record.pluginId)),
    );
    for (const group of this.subscriptions.values()) {
      for (const subscription of group) {
        subscription.closed = true;
        subscription.controller.abort(new ClawSpineDshError("SUPERVISOR_DISPOSED", "agent supervisor disposed"));
      }
    }
    this.subscriptions.clear();
  }

  private async createRecord(
    options: AgentOpenOptions,
    spec: Readonly<DshAgentPluginSpec>,
  ): Promise<ActiveRecord> {
    const sessionId = stableAgentSessionId(options.robotId, options.pluginId);
    const key = keyOf(options.robotId, options.pluginId);
    if (this.agents.get(sessionId) !== undefined) {
      throw new ClawSpineDshError(
        "AGENT_ALREADY_ACTIVE",
        `DSH Agent ${sessionId} already exists but is not owned by this supervisor`,
      );
    }

    let recordRef: ActiveRecord | undefined;
    const invocationCapabilities = new InvocationCapabilities();
    const eventSetup: AgentSetup = (agentCtx) => {
      type TurnIngress = "typed-run" | "direct-web" | "untyped";
      const turnIngress = new WeakMap<AbortSignal, TurnIngress>();
      const advisoryTools = new Set(spec.webAdvisoryToolAllowlist ?? []);
      agentCtx.on("agent/inbox/inserted", ({ message }) => {
        invocationCapabilities.inserted(message);
      });
      agentCtx.on("agent/inbox/discarded", ({ message }) => {
        invocationCapabilities.revoke(message);
      });
      agentCtx.on("agent/pre-step", (payload, next) => {
        const activeRun = recordRef?.activeRun;
        const claimedRunId = invocationCapabilities.claim(payload.messages);
        if (activeRun !== undefined && claimedRunId === activeRun.runId) {
          activeRun.turnSignal = payload.signal;
          activeRun.turn = payload.turn;
          turnIngress.set(payload.signal, "typed-run");
        } else if (activeRun?.turnSignal === payload.signal) {
          // Later steps and native Web steer stay inside the exact signal that
          // claimed the trusted invocation envelope.
          turnIngress.set(payload.signal, "typed-run");
        } else if (payload.messages.some((message) => message.source.kind === "user")) {
          turnIngress.set(payload.signal, "direct-web");
        } else if (!turnIngress.has(payload.signal)) {
          // Plugin/system input without a valid invocation envelope never
          // inherits Web advisory read authority.
          turnIngress.set(payload.signal, "untyped");
        }
        return next();
      });
      agentCtx.tools.guard((execution) => {
        const activeRun = recordRef?.activeRun;
        const ingress = turnIngress.get(execution.signal) ?? "untyped";
        const ownsTypedRun = ingress === "typed-run"
          && activeRun?.turnSignal !== undefined
          && execution.signal === activeRun.turnSignal;

        if (ownsTypedRun) {
          if (activeRun.controller.signal.aborted) {
            return `ClawSpine run ${activeRun.runId} capability was cancelled`;
          }
          if (activeRun.terminal.status() !== "pending") {
            return `ClawSpine run ${activeRun.runId} terminal result is already ${activeRun.terminal.status()}`;
          }
          if (execution.parent !== undefined) {
            return `ClawSpine plugin ${spec.id} managed tools require native root execution; nested Code Mode is disabled`;
          }
          if (recordRef !== undefined && execution.agent === recordRef.handle.agent
            && execution.agent.id === recordRef.sessionId && typeof execution.token === "symbol"
            && typeof execution.callId === "string" && execution.callId.length > 0
            && execution.rootCallId === execution.callId && spec.toolAllowlist.includes(execution.name)
            && activeRun.invocation.deadlineMs > this.now() && !execution.signal.aborted) {
            this.nativeToolCapabilities.set(execution, {
              record: recordRef, run: activeRun, callerSignal: execution.signal,
              token: execution.token, agent: execution.agent, name: execution.name,
              callId: execution.callId, rootCallId: execution.rootCallId, arguments: execution.arguments,
            });
          }
          return undefined;
        }

        // An idle browser-authored advisory turn may inspect only its explicit
        // read evidence subset. It cannot borrow a typed run capability, call a
        // terminal/proxy/update/actuator tool, or use nested Code Mode.
        if (ingress === "direct-web"
          && spec.webInteraction === "advisory"
          && activeRun === undefined) {
          if (execution.parent !== undefined) {
            return `ClawSpine plugin ${spec.id} advisory tools require native root execution`;
          }
          return advisoryTools.has(execution.name)
            ? undefined
            : `ClawSpine plugin ${spec.id} direct Web advisory does not allow tool \`${execution.name}\``;
        }

        // Explicit Operator ingress remains a separate policy. Terminal Agents
        // still require dispatch() to mint a typed run; non-terminal Operator
        // plugins retain their existing scoped-tool behavior.
        if (ingress === "direct-web"
          && spec.webInteraction === "operator"
          && spec.terminalResult === undefined) return undefined;

        if (activeRun !== undefined) {
          return `ClawSpine plugin ${spec.id} tool call is outside typed run ${activeRun.runId}`;
        }
        if (ingress === "direct-web") {
          return spec.webInteraction === "advisory"
            ? `ClawSpine plugin ${spec.id} direct Web advisory has no allowed read tool \`${execution.name}\``
            : `ClawSpine plugin ${spec.id} direct Web input cannot execute tools`;
        }
        return `ClawSpine plugin ${spec.id} tools require an active typed invocation`;
      });
      agentCtx.on("tools/result", (execution) => {
        this.nativeToolCapabilities.delete(execution);
      });
      agentCtx.on("agent/status", ({ status }) => {
        if (recordRef !== undefined) {
          this.emit(recordRef, "agent.status", "debug", { status }, undefined, "status");
          const activeRun = recordRef.activeRun;
          if (status === "idle" && activeRun?.turnSignal?.aborted === true) {
            this.cancelFromAgentControl(recordRef, activeRun, activeRun.turnSignal.reason);
          }
        }
      });
      // rc.6 does not emit agent/turn-stopping for an aborted turn. The durable
      // turn/end event is the first reliable public boundary reached by the
      // native Web Stop path, before any keepInbox replacement turn can use a
      // new signal. Revoke both terminal and tool capability there.
      agentCtx.on("session/event", (session, event) => {
        if (recordRef === undefined
          || session !== recordRef.handle.agent.session) return;
        if (event.type === "assistant/message" && recordRef.activeRun !== undefined) {
          const calls = event.data.message.content.filter((block) => block.type === "tool-call");
          const terminalCalls = calls.filter((block) => block.name === recordRef?.terminal?.toolName);
          if (terminalCalls.length > 0 && calls.length !== 1) {
            const error = new ClawSpineDshError(
              "INVALID_TERMINAL_RESULT",
              `terminal tool ${recordRef.terminal?.toolName} must be the only tool call in its assistant message`,
            );
            const activeRun = recordRef.activeRun;
            activeRun.terminalViolation = error;
            activeRun.controller.abort(error);
            activeRun.terminal.cancel(error);
            activeRun.agentCancelIssued = true;
            recordRef.handle.agent.cancel({ kind: "hook", reason: error.message });
          }
          return;
        }
        if (event.type !== "turn/end") return;
        const reason = (event.data as { reason?: { kind?: unknown; reason?: unknown } }).reason;
        if (reason?.kind !== "aborted" || recordRef.activeRun === undefined) return;
        this.cancelFromAgentControl(recordRef, recordRef.activeRun, reason.reason);
      });
      agentCtx.on("agent/error", ({ turn, step, error }) => {
        if (recordRef !== undefined) {
          this.emit(recordRef, "agent.error", "error", {
            turn,
            step,
            message: errorMessage(error),
          }, recordRef.activeRun?.runId);
        }
      });
    };
    const prepared = await this.plugins.prepare(spec, eventSetup, options.signal);
    const common = {
      agentOptions: prepared.agentOptions,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    const create = () => this.agents.create({
      sessionId,
      meta: { agentPreset: spec.preset },
      setup: prepared.setup,
      ...common,
    });
    const resume = () => this.agents.resume({
      resumeSessionId: sessionId,
      setup: async (agentCtx, agent) => {
        const persistedPreset = agent.session.header.agentPreset;
        if (persistedPreset !== spec.preset) {
          throw new ClawSpineDshError(
            "SESSION_PRESET_MISMATCH",
            `session ${sessionId} was composed with preset ${JSON.stringify(persistedPreset)}, not ${JSON.stringify(spec.preset)}`,
          );
        }
        return prepared.setup(agentCtx, agent);
      },
      ...common,
    });
    let handle: AgentHandle;
    if (options.mode === "create") handle = await create();
    else if (options.mode === "resume") handle = await resume();
    else {
      const persistence = this.ctx.get("sessionPersistence") as SessionPersistence | undefined;
      if (persistence === undefined) {
        throw new ClawSpineDshError(
          "SESSION_PERSISTENCE_UNAVAILABLE",
          "restore-or-create requires a configured DSH sessionPersistence service",
        );
      }
      // Ask the native backend to prove absence before choosing a lifecycle.
      // Constructor identity is not stable when a real ROS profile uses Node
      // preserve-symlinks and loads the same DSH package through two paths.
      // stat() owns this typed presence contract; corrupt/unreadable metadata
      // and any subsequent resume/setup failure propagate without fallback.
      const stored = await persistence.stat(sessionId, {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
      handle = stored === undefined ? await create() : await resume();
    }
    // A robot Agent is itself a resumable UI resource even before its first
    // prompt. Persist its native header and actual role selection: no synthetic
    // turn or fake cwd is needed to keep its identity after a process restart.
    const persistence = this.ctx.get("sessionPersistence") as SessionPersistence | undefined;
    try {
      const session = handle.agent.session;
      const selected = session.snapshotEvents().slice().reverse().find(({ type }) => type === "model/selection");
      const role = prepared.model.binding;
      if (selected?.type !== "model/selection"
        || selected.data.provider !== role.provider
        || selected.data.model !== role.model
        || selected.data.reasoningEffort !== undefined) {
        // This is the real deployment-owned role selection. The native Web
        // controller consults this event before accepting its first prompt or
        // image, so request hooks alone are too late for a blank Agent. Unlike
        // controller.selectModel(), this does not change the global coding
        // Agent default. A restart with the same role appends nothing.
        session.append("model/selection", { provider: role.provider, model: role.model });
      }
      if (persistence !== undefined && !await this.ctx.sessions.flush(session)) {
        throw new ClawSpineDshError(
          "SESSION_PERSISTENCE_UNAVAILABLE",
          "the native Session durability checkpoint has no persistence listener",
        );
      }
    } catch (error) {
      await handle.dispose();
      throw error;
    }
    const terminal = prepared.terminal?.require();
    const record: ActiveRecord = {
      key,
      robotId: options.robotId,
      pluginId: options.pluginId,
      sessionId,
      spec,
      prepared,
      handle,
      invocationCapabilities,
      ...(terminal === undefined ? {} : { terminal }),
    };
    recordRef = record;
    return record;
  }

  private ensureNativeSessionTitle(record: ActiveRecord): void {
    const titles = this.sessionTitles ?? this.ctx.get("sessionTitle");
    if (titles === undefined) return;
    try {
      ensureAgentSessionTitle(
        titles,
        record.handle.agent.session,
        defaultAgentSessionTitle(record.robotId, record.spec),
      );
    } catch (error) {
      // A title failure must not replace or dispose the canonical Agent
      // Session. Native UI falls back to the session id and can catch up after
      // a title-service reload.
      this.ctx.logger?.warn?.(
        `ClawSpine Agent ${record.sessionId} title projection failed: ${errorMessage(error)}`,
      );
    }
  }

  /**
   * Wait for this Agent's single run slot, then execute.
   *
   * FIFO, bounded, and deadline-aware. A caller that cannot be served inside its
   * own `deadlineMs` is told it timed out *waiting for the Agent* — the previous
   * behaviour returned "already processing run <other run>", which pushed a
   * transient queueing condition out to the model as a hard tool failure.
   */
  private async admit(
    record: ActiveRecord,
    invocation: Invocation,
    extra: readonly UserInputBlock[],
    signal?: AbortSignal,
  ): Promise<ExecutionResult> {
    // Every dispatch takes a node in the chain, including the first. An
    // idle-path shortcut that skipped the chain left later dispatches with
    // nothing to wait on, which is exactly the hard rejection this replaces.
    const predecessor = record.dispatchTail;
    let release: () => void = () => undefined;
    const node = new Promise<void>((resolve) => {
      release = resolve;
    });
    record.dispatchTail = node;
    record.queuedDispatches = (record.queuedDispatches ?? 0) + 1;
    const leave = (): void => {
      record.queuedDispatches = (record.queuedDispatches ?? 1) - 1;
      // An aborted/timed-out waiter can leave before its predecessor settles.
      // Preserve that predecessor edge or the next waiter would jump the queue
      // and collide with the still-running terminal invocation.
      if (predecessor === undefined) release();
      else void predecessor.then(release, release);
      // Only the last node clears the chain; a newer dispatch owns the tail.
      if ((record.queuedDispatches ?? 0) === 0 && record.dispatchTail === node) {
        delete record.dispatchTail;
      }
    };
    try {
      if (predecessor !== undefined) {
        try {
          await this.waitForDispatchSlot(predecessor, invocation.deadlineMs, signal);
        } catch (error) {
          if (error instanceof ClawSpineDshError && error.code === "RUN_DEADLINE_EXPIRED") {
            return rejected(
              invocation,
              this.now(),
              `dispatch to agent ${record.pluginId} exceeded its deadline while waiting for the run slot`,
            );
          }
          return abortedBeforeStart(invocation, this.now(), error);
        }
      }
      if (signal?.aborted) {
        return abortedBeforeStart(invocation, this.now(), signal.reason);
      }
      if (this.disposed) {
        return rejected(invocation, this.now(), "agent supervisor is disposed");
      }
      // Re-resolve the record: it may have been replaced or stopped while this
      // dispatch waited, and executing against a stale handle would be worse
      // than refusing.
      const current = this.active.get(record.key);
      if (current !== record || record.disposing !== undefined) {
        return rejected(
          invocation,
          this.now(),
          `agent ${record.pluginId} was replaced or stopped while this dispatch waited`,
        );
      }
      if (!Number.isSafeInteger(invocation.deadlineMs) || invocation.deadlineMs <= this.now()) {
        return rejected(
          invocation,
          this.now(),
          `dispatch to agent ${record.pluginId} exceeded its deadline while waiting for the run slot`,
        );
      }
      if (record.activeRun !== undefined) {
        // The slot is held by something outside this chain, so fail closed
        // rather than assume it will be released.
        return rejected(
          invocation,
          this.now(),
          `agent ${record.pluginId} is already processing run ${record.activeRun.runId}`,
        );
      }
      return await this.execute(record, invocation, extra, signal);
    } finally {
      leave();
    }
  }

  private waitForDispatchSlot(
    predecessor: Promise<void>,
    deadlineMs: number,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onAbort = () => finish(signal?.reason ?? new Error("dispatch cancelled"));
      const armDeadline = (): void => {
        const remaining = deadlineMs - this.now();
        if (remaining <= 0) {
          finish(new ClawSpineDshError("RUN_DEADLINE_EXPIRED", "dispatch queue deadline expired"));
          return;
        }
        timer = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
      };
      if (signal?.aborted) onAbort();
      else {
        signal?.addEventListener("abort", onAbort, { once: true });
        armDeadline();
        void predecessor.then(() => finish(), finish);
      }
    });
  }

  private async execute(
    record: ActiveRecord,
    invocation: Invocation,
    additionalContent: readonly UserInputBlock[],
    signal?: AbortSignal,
  ): Promise<ExecutionResult> {
    const startedAtMs = this.now();
    const terminal = record.terminal!;
    const runController = new AbortController();
    const abortFromCaller = () => {
      // A successful root terminal tool is the durable semantic commit point.
      // Cancellation arriving afterwards may stop/drain Agent tail work, but
      // cannot rewrite the already committed domain result.
      if (record.activeRun?.controller === runController
        && record.activeRun.terminal.status() === "committed") {
        record.activeRun.agentCancelIssued = true;
        record.handle.agent.cancel({ kind: "user" });
        return;
      }
      runController.abort(signal?.reason);
      if (record.activeRun?.controller === runController) {
        record.activeRun.agentCancelIssued = true;
        record.handle.agent.cancel({ kind: "user" });
      }
    };
    if (signal?.aborted) abortFromCaller();
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    let run: TerminalRun;
    try {
      run = terminal.begin(invocation.runId, {
        deadline: invocation.deadlineMs,
        signal: runController.signal,
      });
    } catch (error) {
      signal?.removeEventListener("abort", abortFromCaller);
      const completedAtMs = this.now();
      return {
        ...executionBase(invocation, startedAtMs, completedAtMs),
        status: "failed",
        errorCode: "EXECUTION_ERROR",
        reason: errorMessage(error),
      };
    }
    const activeRun: NonNullable<ActiveRecord["activeRun"]> = {
      runId: invocation.runId,
      invocation,
      terminal: run,
      controller: runController,
    };
    record.activeRun = activeRun;
    this.emit(record, "run.started", "info", {
      commandId: invocation.commandId,
      toolName: invocation.toolName,
    }, invocation.runId);

    try {
      if (runController.signal.aborted) throw runController.signal.reason;
      const message = record.invocationCapabilities.mint(invocation, additionalContent);
      try {
        record.handle.agent.followup(message);
      } catch (error) {
        record.invocationCapabilities.revoke(message);
        throw error;
      }
      const idle = record.handle.agent.whenIdle().then(() => ({ kind: "idle" as const }));
      const outcome = await Promise.race([
        run.result.then((value) => ({ kind: "result" as const, value })),
        idle,
      ]);
      if (outcome.kind === "idle" && run.status() !== "committed") {
        if (activeRun.terminalViolation !== undefined) {
          throw activeRun.terminalViolation;
        }
        run.cancel(new ClawSpineDshError(
          "RUN_TERMINAL_MISSING",
          `agent became idle without a terminal result for run ${invocation.runId}`,
        ));
        throw new ClawSpineDshError(
          "RUN_TERMINAL_MISSING",
          `agent became idle without a terminal result for run ${invocation.runId}`,
        );
      }
      const value = outcome.kind === "result" ? outcome.value : await run.result;
      // A terminal tool concludes the semantic run, but rc.6 deliberately
      // drains already-submitted next-step steering before the turn closes.
      // Keep this run's capability and dispatch lock until the Agent is truly
      // quiescent; signal-bound guards keep later queued Web turns text-only.
      await this.waitForIdle(record, invocation.deadlineMs, runController.signal);
      const completedAtMs = this.now();
      const result: ExecutionResult = {
        ...executionBase(invocation, startedAtMs, completedAtMs),
        status: "succeeded",
        canonicalJson: value as JsonValue,
      };
      this.emit(record, "run.succeeded", "info", { commandId: invocation.commandId }, invocation.runId);
      return result;
    } catch (error) {
      // Protocol violations deliberately abort the same capability signal as
      // cancellation so sibling actuator calls fail closed. Preserve their
      // stronger semantic classification instead of flattening them to
      // CANCELLED merely because that signal is now aborted.
      if (activeRun.terminalViolation !== undefined) {
        if (activeRun.agentCancelIssued !== true) {
          activeRun.agentCancelIssued = true;
          record.handle.agent.cancel({
            kind: "hook",
            reason: activeRun.terminalViolation.message,
          });
        }
        await record.handle.agent.whenIdle();
        const completedAtMs = this.now();
        const result: ExecutionResult = {
          ...executionBase(invocation, startedAtMs, completedAtMs),
          status: "failed",
          errorCode: "INVALID_TERMINAL_RESULT",
          reason: activeRun.terminalViolation.message,
        };
        this.emit(record, "run.failed", "error", {
          errorCode: result.errorCode,
          reason: result.reason,
        }, invocation.runId);
        return result;
      }
      const timedOut = this.now() >= invocation.deadlineMs
        || (error instanceof ClawSpineDshError && error.code === "TERMINAL_DEADLINE_EXPIRED");
      const cancelled = signal?.aborted === true
        || runController.signal.aborted
        || (error instanceof ClawSpineDshError && error.code === "TERMINAL_RUN_CANCELLED");
      if (timedOut || cancelled) {
        const cause: AgentCancelCause = timedOut
          ? { kind: "hook", reason: `ClawSpine run ${invocation.runId} deadline` }
          : { kind: "user" };
        if (activeRun.agentCancelIssued !== true) {
          activeRun.agentCancelIssued = true;
          record.handle.agent.cancel(cause);
        }
        await record.handle.agent.whenIdle();
        const completedAtMs = this.now();
        const result: ExecutionResult = {
          ...executionBase(invocation, startedAtMs, completedAtMs),
          status: "aborted",
          errorCode: timedOut ? "TIMEOUT" : "CANCELLED",
          reason: timedOut ? "Agent run exceeded its deadline" : errorMessage(error),
        };
        this.emit(record, "run.aborted", "warning", {
          errorCode: result.errorCode,
          reason: result.reason,
        }, invocation.runId);
        return result;
      }
      const completedAtMs = this.now();
      run.cancel(error);
      const result: ExecutionResult = {
        ...executionBase(invocation, startedAtMs, completedAtMs),
        status: "failed",
        errorCode: "EXECUTION_ERROR",
        reason: errorMessage(error),
      };
      this.emit(record, "run.failed", "error", { reason: result.reason }, invocation.runId);
      return result;
    } finally {
      signal?.removeEventListener("abort", abortFromCaller);
      if (record.activeRun?.runId === invocation.runId) delete record.activeRun;
    }
  }

  private cancelFromAgentControl(
    record: ActiveRecord,
    activeRun: NonNullable<ActiveRecord["activeRun"]>,
    cause: unknown,
  ): void {
    // rc.6 Web Stop can arrive after the terminal tool result was durably
    // committed but before the Agent reports idle. At that point Stop only
    // quiesces the tail; the committed typed result wins.
    if (activeRun.terminal.status() === "committed") {
      activeRun.agentCancelIssued = true;
      return;
    }
    if (activeRun.controller.signal.aborted) return;
    activeRun.cancelledByAgentControl = true;
    activeRun.agentCancelIssued = true;
    const error = new ClawSpineDshError(
      "TERMINAL_RUN_CANCELLED",
      `run ${activeRun.runId} was cancelled through the DSH Agent control surface`,
      { cause },
    );
    activeRun.controller.abort(error);
    activeRun.terminal.cancel(error);
  }

  private waitForIdle(
    record: ActiveRecord,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const delay = Math.max(0, deadlineMs - this.now());
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        if (error === undefined) resolve();
        else reject(error);
      };
      const onAbort = () => finish(signal.reason);
      const timer = setTimeout(() => finish(new ClawSpineDshError(
        "TERMINAL_DEADLINE_EXPIRED",
        `agent did not become idle before run deadline`,
      )), delay);
      signal.addEventListener("abort", onAbort, { once: true });
      void record.handle.agent.whenIdle().then(() => finish(), finish);
    });
  }

  private async disposeRecord(record: ActiveRecord): Promise<void> {
    if (this.active.get(record.key) === record) this.active.delete(record.key);
    const cause: AgentCancelCause = { kind: "disposed" };
    record.activeRun?.terminal.cancel(new ClawSpineDshError(
      "TERMINAL_RUN_CANCELLED",
      `run ${record.activeRun.runId} was cancelled because its Agent was disposed`,
    ));
    record.terminal?.dispose(cause);
    record.handle.agent.cancel(cause);
    try {
      await record.handle.dispose();
    } finally {
      record.invocationCapabilities.dispose();
      this.emit(record, "agent.disposed", "info", { sessionId: record.sessionId });
      this.closeSubscriptions(record.key);
    }
  }

  private emit(
    record: ActiveRecord,
    type: string,
    severity: RobotEvent["severity"],
    payload: JsonObject,
    runId?: string,
    coalesceKey?: string,
  ): void {
    const event: RobotEvent = {
      eventId: randomUUID(),
      ...(runId === undefined ? {} : { runId }),
      type,
      severity,
      source: { kind: "agent", id: record.sessionId },
      timestampMs: this.now(),
      payload: {
        robotId: record.robotId,
        pluginId: record.pluginId,
        ...payload,
      },
      ...(coalesceKey === undefined ? {} : { coalesceKey: `${record.key}:${coalesceKey}` }),
    };
    for (const subscription of this.subscriptions.get(record.key) ?? []) {
      if (!subscription.closed) subscription.queue.enqueue(event);
    }
  }

  private closeSubscriptions(key: string): void {
    const group = this.subscriptions.get(key);
    if (group === undefined) return;
    for (const subscription of group) {
      subscription.closed = true;
      subscription.controller.abort(new ClawSpineDshError("AGENT_NOT_ACTIVE", "agent disposed"));
    }
    this.subscriptions.delete(key);
  }

  private requireRecord(robotId: string, pluginId: string): ActiveRecord {
    const record = this.active.get(keyOf(robotId, pluginId));
    if (record === undefined) {
      throw new ClawSpineDshError(
        "AGENT_NOT_ACTIVE",
        `no active Agent for robot ${JSON.stringify(robotId)} and plugin ${JSON.stringify(pluginId)}`,
      );
    }
    return record;
  }

  private view(record: ActiveRecord): ActiveAgentView {
    return Object.freeze({
      robotId: record.robotId,
      pluginId: record.pluginId,
      sessionId: record.sessionId,
      status: record.handle.agent.status,
      ...(record.activeRun === undefined ? {} : { activeRunId: record.activeRun.runId }),
    });
  }

  private markRunCompleted(runId: string, record: RunRecord): void {
    if (record.completed || this.runs.get(runId) !== record) return;
    record.completed = true;
    this.completedRuns.push(runId);
    if (this.completedRuns.length > this.completedRunCapacity) {
      const evicted = this.completedRuns.shift();
      if (evicted !== undefined) this.runs.delete(evicted);
    }
  }

  private assertUsable(): void {
    if (this.disposed) {
      throw new ClawSpineDshError("SUPERVISOR_DISPOSED", "agent supervisor is disposed");
    }
  }
}

/** Compile-time proof that the executable extension remains a core plugin spec. */
export function toCoreAgentPluginSpec(spec: DshAgentPluginSpec): AgentPluginSpec {
  return spec;
}
