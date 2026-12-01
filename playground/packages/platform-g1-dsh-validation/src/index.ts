import { randomUUID } from "node:crypto";
import type { JsonObject, JsonValue, RobotEvent } from "@clawspine/core";
import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import {
  defineAgentPlugin,
  stableAgentSessionId,
  type ActiveAgentView,
  type ClawSpineDomainToolsPort,
  type ClawSpineTelemetryPort,
  type ModelRole,
  type ModelRoleBinding,
} from "@clawspine/dsh-runtime";
import {
  Context,
  Service,
  createUserMessage,
  type ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import type G1DshPlugin from "@clawspine/platform-g1-dsh";
import { productionG1PlatformFactory } from "@clawspine/platform-g1-dsh";
import {
  ConfigSchema,
  resolveConfig,
  type Config as PluginConfig,
  type ResolvedConfig,
} from "./config.js";
import { createValidationPlatformFactory } from "./fake-platform.js";
import {
  mediaUrlsFromTelemetry,
  VALIDATION_RESULT_PROTOCOL,
  writeValidationResult,
  type NavigationValidationResult,
  type ValidationOperatorIdentity,
} from "./result-store.js";
import {
  formatNavigationCommand,
  OPERATOR_TOOL,
  parseNavigationCommand,
  VALIDATION_MODEL,
  VALIDATION_PROVIDER,
  ValidationScriptedAdapter,
  type NavigationCommand,
} from "./scripted-adapter.js";

export * from "./config.js";
export * from "./fake-platform.js";
export * from "./result-store.js";
export * from "./scripted-adapter.js";

export const name = "clawspine-platform-g1-dsh-validation";
export const Config = ConfigSchema;
export const VALIDATION_OPERATOR_PLUGIN_ID = "validation-operator";
export const VALIDATION_OPERATOR_PRESET = "clawspine-validation-operator";

export const validationOperatorAgent = defineAgentPlugin({
  id: VALIDATION_OPERATOR_PLUGIN_ID,
  displayName: "Validation Operator",
  preset: VALIDATION_OPERATOR_PRESET,
  subscriptions: ["validation.navigation.requested"],
  toolAllowlist: [OPERATOR_TOOL],
  requiredModalities: ["text"],
  interactionMode: "event-driven",
  webInteraction: "operator",
  priorityTier: "operator",
  publishes: ["validation.navigation.completed", "validation.navigation.failed"],
  modelRole: "reasoning",
  setup(agentCtx) {
    agentCtx.systemPrompt.section({
      name: "clawspine:validation-operator",
      order: 70,
      text: [
        "You are the persistent ClawSpine validation operator visible in DSH Web.",
        "Accept only bounded navigation validation commands with x, y, and turn fields.",
        "Call run_navigation_validation exactly once for each valid user command.",
        "Never call physical robot tools directly and never claim success without the tool result.",
      ].join(" "),
    });
  },
});

declare module "@clawspine/dsh-runtime/compat" {
  interface ClawSpineCordisContextServices {
    clawspineValidation: ClawSpineNavigationValidation;
  }
}

interface ResultWaiter {
  readonly afterGeneration: number;
  readonly resolve: (result: NavigationValidationResult) => void;
  readonly reject: (error: unknown) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface ReadyG1Port {
  readonly platform: { readonly profile: { readonly robotId: string } };
  readonly safetyState: { readonly snapshot: { readonly state: string; readonly reason?: string } };
  start(): Promise<void>;
}

export default class ClawSpineNavigationValidation extends Service {
  static inject = ["clawspineDsh", "agents", "llm", "tools", "sessionPersistence"];
  static Config = ConfigSchema;

  readonly config: ResolvedConfig;
  readonly operatorSessionId: string;
  readonly #ctx: Context;
  readonly #runtime: ClawSpineDshRuntime;
  readonly #controller = new AbortController();
  readonly #waiters = new Set<ResultWaiter>();
  readonly #operatorReady: Promise<ActiveAgentView>;
  #generation = 0;
  #latestResult: NavigationValidationResult | undefined;
  #autorun: Promise<void> | undefined;

  constructor(ctx: Context, input: PluginConfig = {}) {
    super(ctx, "clawspineValidation");
    this.#ctx = ctx;
    this.config = resolveConfig(input);
    this.#runtime = ctx.get("clawspineDsh") as ClawSpineDshRuntime;
    this.operatorSessionId = String(stableAgentSessionId(
      this.config.robotId,
      VALIDATION_OPERATOR_PLUGIN_ID,
    ));

    const adapterRegistration = ctx.llm.registerAdapter(
      [VALIDATION_PROVIDER],
      new ValidationScriptedAdapter(),
    );
    ctx.effect(() => adapterRegistration);
    this.#ensureModelRoles();

    const disposeAgentSpec = this.#runtime.registerAgentPlugin(validationOperatorAgent);
    ctx.effect(() => disposeAgentSpec);
    const disposeTool = ctx.tools.register({
      name: OPERATOR_TOOL,
      description: [
        "Run one correlated G1 navigation validation through the HR Navigation Agent:",
        "walk by body-relative x/y first, then apply the relative turn in degrees.",
      ].join(" "),
      parameters: {
        type: "object",
        properties: {
          x: { type: "number", minimum: -2, maximum: 2, description: "Forward metres." },
          y: { type: "number", minimum: -2, maximum: 2, description: "Left metres." },
          turn: {
            type: "number",
            minimum: -180,
            maximum: 180,
            description: "Relative turn in degrees after the body-relative walk.",
          },
        },
        required: ["x", "y", "turn"],
        additionalProperties: false,
      },
      timeoutMs: this.config.deadlineMs,
      isConcurrencySafe: () => false,
      output: {
        schema: { type: "object", additionalProperties: true },
        render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }],
      },
      execute: (args, exec) => this.#executeValidation(args, exec),
    });
    ctx.effect(() => disposeTool);

    const disposeFactory = ctx.provide(
      "clawspineG1PlatformFactory",
      this.config.useFakePlatform
        ? createValidationPlatformFactory({ sensorRefreshMs: this.config.sensorRefreshMs })
        : productionG1PlatformFactory,
    );
    ctx.effect(() => disposeFactory);

    let resolveOperator!: (view: ActiveAgentView) => void;
    let rejectOperator!: (error: unknown) => void;
    this.#operatorReady = new Promise<ActiveAgentView>((resolve, reject) => {
      resolveOperator = resolve;
      rejectOperator = reject;
    });
    ctx.effect(async () => {
      try {
        const view = await this.#runtime.supervisor.open({
          robotId: this.config.robotId,
          pluginId: VALIDATION_OPERATOR_PLUGIN_ID,
          mode: "restore-or-create",
          signal: this.#controller.signal,
        });
        resolveOperator(view);
        this.#log({
          event: "clawspine.validation.operator-ready",
          robotId: this.config.robotId,
          pluginId: VALIDATION_OPERATOR_PLUGIN_ID,
          preset: VALIDATION_OPERATOR_PRESET,
          sessionId: String(view.sessionId),
          resultPath: this.config.resultPath,
        });
        if (this.config.autorun) {
          this.#autorun = this.#runAutorun().catch((error) => this.#writeBootstrapFailure(error));
        }
      } catch (error) {
        rejectOperator(error);
        await this.#writeBootstrapFailure(error);
        throw error;
      }
      return async () => {
        this.#controller.abort(new Error("validation plugin unloaded"));
        this.#rejectWaiters(new Error("validation plugin unloaded"));
        await this.#autorun?.catch(() => undefined);
        await this.#runtime.supervisor.disposeAgent(
          this.config.robotId,
          VALIDATION_OPERATOR_PLUGIN_ID,
        );
      };
    }, "clawspine-validation-operator-lifecycle");
  }

  get latestResult(): NavigationValidationResult | undefined {
    return this.#latestResult;
  }

  /** Programmatic equivalent of a user followup in the persistent DSH Web session. */
  async runNavigationValidation(command: NavigationCommand): Promise<NavigationValidationResult> {
    const view = await this.#operatorReady;
    await this.#waitForPlatform();
    const generation = this.#generation;
    const result = this.#waitForResult(generation, this.config.deadlineMs);
    const operator = this.#ctx.agents.get(view.sessionId);
    if (operator === undefined) {
      throw new Error(`validation operator ${String(view.sessionId)} is no longer attached`);
    }
    // Exercise the same user-authored ingress that DSH Web session.prompt()
    // uses. Supervisor.followup() is deliberately plugin-authored and cannot
    // mint an Operator Web capability.
    operator.followup(createUserMessage({
      content: [{ type: "text", text: formatNavigationCommand(command) }],
      source: { kind: "user" },
    }));
    this.#log({
      event: "clawspine.validation.command-submitted",
      sessionId: String(view.sessionId),
      command: formatNavigationCommand(command),
    });
    return result;
  }

  async #runAutorun(): Promise<void> {
    await this.runNavigationValidation({ x: this.config.x, y: this.config.y, turn: this.config.turn });
  }

  async #executeValidation(args: unknown, exec: ToolRunContext): Promise<JsonValue> {
    if (String(exec.agent?.id) !== this.operatorSessionId) {
      throw new Error("run_navigation_validation requires the stable validation operator Agent");
    }
    const command = parseNavigationCommand(JSON.stringify(args));
    const commandId = `validation-command:${randomUUID()}`;
    const runId = `validation-navigation:${randomUUID()}`;
    const commandText = formatNavigationCommand(command);
    const deadlineMs = Date.now() + this.config.deadlineMs;
    const domain = this.#domainTools();
    const event: RobotEvent = {
      eventId: `validation-request:${randomUUID()}`,
      runId,
      type: "navigation.requested",
      severity: "info",
      source: { kind: "agent", id: this.operatorSessionId },
      timestampMs: Date.now(),
      payload: {
        commandId,
        deadlineMs,
        args: { x: command.x, y: command.y, turn: command.turn },
      },
    };
    const outcome = await domain.dispatchRobotEvent(this.config.robotId, event, exec.signal);
    const telemetry = this.#telemetry()?.getSnapshot(this.config.robotId);
    const canonical = outcome.payload.canonical;
    const canonicalObject = jsonObject(canonical);
    const executionStatus = typeof outcome.payload.status === "string"
      ? outcome.payload.status
      : "failed";
    const terminalStatus = typeof canonicalObject?.status === "string"
      ? canonicalObject.status
      : undefined;
    const ok = outcome.type === "navigation.completed"
      && executionStatus === "succeeded"
      && terminalStatus === "arrived";
    const result: NavigationValidationResult = Object.freeze({
      protocol: VALIDATION_RESULT_PROTOCOL,
      ok,
      status: ok
        ? "arrived"
        : terminalStatus === "blocked" ? "blocked" : "failed",
      completedAtMs: Date.now(),
      robotId: this.config.robotId,
      operator: this.#operatorIdentity(),
      request: Object.freeze({ ...command, commandId, runId, commandText }),
      navigation: Object.freeze({
        eventType: outcome.type,
        executionStatus,
        ...(canonical === undefined ? {} : { canonical: structuredClone(canonical) }),
        ...(typeof outcome.payload.reason === "string"
          ? { reason: outcome.payload.reason }
          : typeof canonicalObject?.reason === "string"
            ? { reason: canonicalObject.reason }
            : {}),
      }),
      ...(telemetry === undefined ? {} : { telemetry: structuredClone(telemetry) }),
      mediaUrls: mediaUrlsFromTelemetry(telemetry),
    });
    await writeValidationResult(this.config.resultPath, result);
    this.#publishResult(result);
    this.#log({
      event: "clawspine.validation.result",
      ok: result.ok,
      status: result.status,
      sessionId: this.operatorSessionId,
      runId,
      resultPath: this.config.resultPath,
      mediaUrls: JSON.parse(JSON.stringify(result.mediaUrls)) as JsonObject,
    });
    return JSON.parse(JSON.stringify(result)) as JsonValue;
  }

  #ensureModelRoles(): void {
    const bindings: readonly ModelRoleBinding[] = [
      { role: "reasoning", provider: VALIDATION_PROVIDER, model: VALIDATION_MODEL, requiredModalities: ["text"] },
      { role: "maintenance", provider: VALIDATION_PROVIDER, model: VALIDATION_MODEL, requiredModalities: ["text"] },
      { role: "vision", provider: VALIDATION_PROVIDER, model: VALIDATION_MODEL, requiredModalities: ["text", "image"] },
      { role: "fast-safety", provider: VALIDATION_PROVIDER, model: VALIDATION_MODEL, requiredModalities: ["text"] },
    ];
    for (const binding of bindings) {
      const existing = this.#runtime.modelRoles.get(binding.role as ModelRole);
      if (existing === undefined) {
        const dispose = this.#runtime.registerModelRole(binding);
        this.#ctx.effect(() => dispose);
      } else if (existing.provider !== binding.provider || existing.model !== binding.model) {
        throw new Error(
          `validation role ${binding.role} is already bound to ${existing.provider}/${existing.model}`,
        );
      }
    }
  }

  async #waitForPlatform(): Promise<void> {
    const deadline = Date.now() + this.config.startupTimeoutMs;
    while (Date.now() < deadline) {
      this.#controller.signal.throwIfAborted();
      const g1 = this.#ctx.get("clawspineG1") as G1DshPlugin | undefined as ReadyG1Port | undefined;
      const domain = this.#ctx.get("clawspineDomainTools") as ClawSpineDomainToolsPort | undefined;
      if (g1 !== undefined && domain !== undefined) {
        if (g1.platform.profile.robotId !== this.config.robotId) {
          throw new Error(
            `validation robotId ${this.config.robotId} does not match platform ${g1.platform.profile.robotId}`,
          );
        }
        await g1.start();
        const safety = g1.safetyState.snapshot;
        if (safety.state === "ACTIVE") return;
        if (safety.state === "ESTOP_LATCHED") {
          throw new Error(`G1 safety is ESTOP_LATCHED: ${safety.reason ?? "unknown"}`);
        }
      }
      await abortableDelay(50, this.#controller.signal);
    }
    throw new Error(
      `validation platform did not expose ACTIVE G1 + domain tools within ${this.config.startupTimeoutMs}ms`,
    );
  }

  #domainTools(): ClawSpineDomainToolsPort {
    const value = this.#ctx.get("clawspineDomainTools") as ClawSpineDomainToolsPort | undefined;
    if (value === undefined) throw new Error("CLAWSPINE_DOMAIN_TOOLS_UNAVAILABLE");
    return value;
  }

  #telemetry(): ClawSpineTelemetryPort | undefined {
    return this.#ctx.get("clawspineTelemetry") as ClawSpineTelemetryPort | undefined;
  }

  #operatorIdentity(): ValidationOperatorIdentity {
    return Object.freeze({
      pluginId: VALIDATION_OPERATOR_PLUGIN_ID,
      preset: VALIDATION_OPERATOR_PRESET,
      sessionId: this.operatorSessionId,
    });
  }

  #waitForResult(afterGeneration: number, timeoutMs: number): Promise<NavigationValidationResult> {
    if (this.#latestResult !== undefined && this.#generation > afterGeneration) {
      return Promise.resolve(this.#latestResult);
    }
    return new Promise((resolve, reject) => {
      const waiter: ResultWaiter = {
        afterGeneration,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.#waiters.delete(waiter);
          reject(new Error(`navigation validation result timed out after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.#waiters.add(waiter);
    });
  }

  #publishResult(result: NavigationValidationResult): void {
    this.#latestResult = result;
    this.#generation += 1;
    for (const waiter of [...this.#waiters]) {
      if (this.#generation <= waiter.afterGeneration) continue;
      clearTimeout(waiter.timer);
      this.#waiters.delete(waiter);
      waiter.resolve(result);
    }
  }

  #rejectWaiters(error: unknown): void {
    for (const waiter of this.#waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.#waiters.clear();
  }

  async #writeBootstrapFailure(error: unknown): Promise<void> {
    if (this.#controller.signal.aborted) return;
    const telemetry = this.#telemetry()?.getSnapshot(this.config.robotId);
    const result: NavigationValidationResult = Object.freeze({
      protocol: VALIDATION_RESULT_PROTOCOL,
      ok: false,
      status: "bootstrap-failed",
      completedAtMs: Date.now(),
      robotId: this.config.robotId,
      operator: this.#operatorIdentity(),
      ...(telemetry === undefined ? {} : { telemetry: structuredClone(telemetry) }),
      mediaUrls: mediaUrlsFromTelemetry(telemetry),
      error: errorMessage(error),
    });
    await writeValidationResult(this.config.resultPath, result);
    this.#publishResult(result);
    this.#log({
      event: "clawspine.validation.bootstrap-failed",
      sessionId: this.operatorSessionId,
      resultPath: this.config.resultPath,
      error: errorMessage(error),
    });
  }

  #log(value: JsonObject): void {
    console.info(`[clawspine-validation] ${JSON.stringify(value)}`);
  }
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
