import type {
  Context,
  JsonValue,
  ObjectJsonSchema,
  ToolExecution,
  ToolExecutionToken,
  ToolRunContext,
} from "./compat/index.js";
import {
  assertObjectJsonSchema,
  ToolArgsError,
  validateJsonSchemaValue,
} from "./compat/index.js";
import { ClawSpineDshError } from "./errors.js";
import { assertNonEmptyIdentifier, assertRunId, assertToolName, snapshotJson } from "./json.js";
import {
  TERMINAL_RESULT_PRESENTATION_KIND,
  type TerminalResultPresentationMeta,
} from "./terminal-presentation.js";

/**
 * Agent packages declaration-merge their terminal result names and exact JSON
 * values into this map. The string fallback keeps this package buildable before
 * any domain plugin augments it; known augmented keys still retain inference.
 */
export interface TerminalResultMap {}

export type TerminalResultName = Extract<keyof TerminalResultMap, string> | (string & {});
export type TerminalResultValue<K extends string> = K extends keyof TerminalResultMap
  ? TerminalResultMap[K]
  : JsonValue;

export interface TerminalResultContract<K extends string = string> {
  readonly name: K;
  readonly toolName: string;
  readonly description: string;
  /** Exact public root-parameter ABI exposed to the model. */
  readonly parameters: ObjectJsonSchema;
  /** Required root string property copied from the active request runId. */
  readonly correlationField: string;
  /** Extract the run correlation from already schema-validated root arguments. */
  correlate(parameters: unknown): string;
  /** Domain validation/projection after JSON-Schema validation. Must fail loud. */
  parse(parameters: unknown): TerminalResultValue<K>;
}

export type TerminalRunStatus = "pending" | "staged" | "committed" | "cancelled";

export interface TerminalRun<K extends string = string> {
  readonly runId: string;
  readonly result: Promise<TerminalResultValue<K>>;
  status(): TerminalRunStatus;
  /** Returns false after the run has already settled. */
  cancel(reason?: unknown): boolean;
}

export interface BeginTerminalRunOptions {
  /** Absolute epoch deadline in milliseconds. */
  readonly deadline?: number;
  readonly signal?: AbortSignal;
}

export interface TerminalResultChannel<K extends string = string> {
  readonly name: K;
  readonly toolName: string;
  begin(runId: string, options?: BeginTerminalRunOptions): TerminalRun<K>;
  activeRunIds(): readonly string[];
  dispose(reason?: unknown): void;
}

interface NormalizedContract<K extends string> extends TerminalResultContract<K> {
  readonly parameters: ObjectJsonSchema;
}

interface ActiveRun<T> {
  readonly runId: string;
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (reason: unknown) => void;
  status: TerminalRunStatus;
  settled: boolean;
  timeout?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  abortListener?: () => void;
}

interface StagedValue<T> {
  readonly run: ActiveRun<T>;
  readonly value: T;
}

function normalizeContract<K extends string>(
  contract: TerminalResultContract<K>,
): NormalizedContract<K> {
  try {
    assertNonEmptyIdentifier(contract.name, "terminal result name");
    assertToolName(contract.toolName, "terminal result toolName");
    assertObjectJsonSchema(contract.parameters);
  } catch (error) {
    throw new ClawSpineDshError(
      "INVALID_TERMINAL_RESULT",
      `invalid terminal result ${JSON.stringify(contract.name)}: ${String(error)}`,
      { cause: error },
    );
  }
  if (contract.description.trim() === "") {
    throw new ClawSpineDshError(
      "INVALID_TERMINAL_RESULT",
      `terminal result ${JSON.stringify(contract.name)} requires a description`,
    );
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(contract.correlationField)) {
    throw new ClawSpineDshError(
      "INVALID_TERMINAL_RESULT",
      `terminal result ${JSON.stringify(contract.name)} has an invalid correlationField`,
    );
  }
  const correlationSchema = contract.parameters.properties?.[contract.correlationField];
  if (correlationSchema?.type !== "string"
    || !contract.parameters.required?.includes(contract.correlationField)) {
    throw new ClawSpineDshError(
      "INVALID_TERMINAL_RESULT",
      `terminal result ${JSON.stringify(contract.name)} correlationField ${JSON.stringify(contract.correlationField)} must be a required root string property`,
    );
  }
  const parameters = snapshotJson(
    contract.parameters,
    `terminal result ${contract.name} parameters`,
  ) as unknown as ObjectJsonSchema;
  return Object.freeze({ ...contract, parameters });
}

function instructionFor(contract: TerminalResultContract): string {
  return `Every ClawSpine request includes a runId. When that request is complete, call \`${contract.toolName}\` exactly once using its root parameter schema. `
    + `Copy the request runId exactly into \`${contract.correlationField}\`. Only the successful tool result commits the run.`;
}

function snapshotTerminalValue<K extends string>(
  contract: TerminalResultContract<K>,
  input: unknown,
): TerminalResultValue<K> {
  try {
    return snapshotJson(
      contract.parse(input),
      `terminal result ${contract.name}`,
    ) as TerminalResultValue<K>;
  } catch (error) {
    if (error instanceof ClawSpineDshError) throw error;
    throw new ClawSpineDshError(
      "INVALID_TERMINAL_RESULT",
      `terminal result ${JSON.stringify(contract.name)} parser rejected the value: ${String(error)}`,
      { cause: error },
    );
  }
}

function terminalStateError(runId: string, state: "unknown" | "duplicate"): ClawSpineDshError {
  return new ClawSpineDshError(
    state === "unknown" ? "UNKNOWN_TERMINAL_RUN" : "DUPLICATE_TERMINAL_RESULT",
    state === "unknown"
      ? `terminal result references inactive or late runId ${JSON.stringify(runId)}`
      : `terminal result for runId ${JSON.stringify(runId)} was already staged or committed`,
  );
}

function presentationFor(
  contract: TerminalResultContract,
  args: unknown,
): TerminalResultPresentationMeta {
  return {
    kind: TERMINAL_RESULT_PRESENTATION_KIND,
    terminalResult: contract.name,
    toolName: contract.toolName,
    correlationId: contract.correlate(args),
    parameters: args as JsonValue,
  };
}

/**
 * Typed terminal-contract registry. `attach()` is called exactly once during
 * unpublished AgentSetup and returns a multi-run channel for the live agent.
 */
export class TerminalResultRegistry {
  private readonly contracts = new Map<string, NormalizedContract<string>>();

  constructor(private readonly ctx: Context) {}

  register<K extends string>(contract: TerminalResultContract<K>): () => void {
    const normalized = normalizeContract(contract);
    return this.ctx.effect(() => {
      if (this.contracts.has(normalized.name)) {
        throw new ClawSpineDshError(
          "DUPLICATE_TERMINAL_RESULT",
          `terminal result ${JSON.stringify(normalized.name)} is already registered`,
        );
      }
      this.contracts.set(normalized.name, normalized as NormalizedContract<string>);
      return () => {
        if (this.contracts.get(normalized.name) === normalized) {
          this.contracts.delete(normalized.name);
        }
      };
    });
  }

  get<K extends string>(name: K): TerminalResultContract<K> | undefined {
    return this.contracts.get(name) as NormalizedContract<K> | undefined;
  }

  require<K extends string>(name: K): TerminalResultContract<K> {
    const contract = this.get(name);
    if (contract === undefined) {
      throw new ClawSpineDshError(
        "UNKNOWN_TERMINAL_RESULT",
        `terminal result ${JSON.stringify(name)} is not registered`,
      );
    }
    return contract;
  }

  list(): readonly TerminalResultContract[] {
    return Object.freeze([...this.contracts.values()]);
  }

  attach<K extends string>(agentCtx: Context, name: K): TerminalResultChannel<K> {
    const contract = this.require(name);
    const parameters = contract.parameters;
    const active = new Map<string, ActiveRun<TerminalResultValue<K>>>();
    const settled = new Set<string>();
    const settledOrder: string[] = [];
    const staged = new WeakMap<Readonly<ToolExecution>, StagedValue<TerminalResultValue<K>>>();
    const nested = new Map<ToolExecutionToken, StagedValue<TerminalResultValue<K>>>();
    let disposed = false;

    const rememberSettled = (runId: string): void => {
      settled.add(runId);
      settledOrder.push(runId);
      if (settledOrder.length > 1_000) {
        const evicted = settledOrder.shift();
        if (evicted !== undefined) settled.delete(evicted);
      }
    };

    const cleanup = (run: ActiveRun<TerminalResultValue<K>>): void => {
      if (run.timeout !== undefined) clearTimeout(run.timeout);
      if (run.signal !== undefined && run.abortListener !== undefined) {
        run.signal.removeEventListener("abort", run.abortListener);
      }
      active.delete(run.runId);
      for (const [token, candidate] of nested) {
        if (candidate.run === run) nested.delete(token);
      }
      rememberSettled(run.runId);
    };

    const rejectRun = (run: ActiveRun<TerminalResultValue<K>>, reason: unknown): boolean => {
      if (run.settled) return false;
      run.settled = true;
      run.status = "cancelled";
      cleanup(run);
      run.reject(reason);
      return true;
    };

    const commit = (candidate: StagedValue<TerminalResultValue<K>>): void => {
      const { run, value } = candidate;
      if (run.settled || active.get(run.runId) !== run) return;
      run.settled = true;
      run.status = "committed";
      cleanup(run);
      run.resolve(value);
    };

    agentCtx.tools.register({
      name: contract.toolName,
      description: contract.description,
      parameters: parameters as unknown as Record<string, unknown>,
      output: {
        schema: {
          type: "object",
          properties: { recorded: { type: "boolean", const: true } },
          required: ["recorded"],
          additionalProperties: false,
        },
        render: () => [{ type: "text", text: "Terminal result recorded." }],
        presentationMeta: (args: unknown): TerminalResultPresentationMeta => presentationFor(contract, args),
      },
      async execute(args: unknown, exec: ToolRunContext): Promise<JsonValue> {
        const violations = validateJsonSchemaValue(parameters, args);
        if (violations.length > 0) throw new ToolArgsError(violations);
        let runId: string;
        try {
          runId = contract.correlate(args);
          assertRunId(runId, `terminal ${contract.toolName} correlation`);
        } catch (error) {
          throw new ClawSpineDshError(
            "INVALID_TERMINAL_RESULT",
            `terminal tool ${contract.toolName} could not extract ${contract.correlationField}: ${String(error)}`,
            { cause: error },
          );
        }
        const rootValue = (args as Record<string, unknown>)[contract.correlationField];
        if (rootValue !== runId) {
          throw new ClawSpineDshError(
            "INVALID_TERMINAL_RESULT",
            `terminal tool ${contract.toolName} correlate() did not return its declared ${contract.correlationField} value`,
          );
        }
        const run = active.get(runId);
        if (run === undefined) {
          throw terminalStateError(runId, settled.has(runId) ? "duplicate" : "unknown");
        }
        if (run.status !== "pending") throw terminalStateError(runId, "duplicate");
        const value = snapshotTerminalValue(contract, args);
        run.status = "staged";
        staged.set(exec, { run, value });
        exec.concludeTurn();
        return { recorded: true };
      },
    });

    // rc.6 output.presentationMeta runs only for successful root calls. Tag a
    // dispatched terminal failure too, so a replay UI can settle the matching
    // lifecycle card without claiming unrelated tool/result events.
    agentCtx.on("tools/execute", async function tagTerminalFailure(exec, next) {
      const result = await next();
      if (exec.name !== contract.toolName || exec.parent !== undefined || result.meta !== undefined) {
        return result;
      }
      try {
        return { ...result, meta: presentationFor(contract, exec.arguments) };
      } catch {
        // Invalid, non-correlatable arguments remain a generic tool error.
        return result;
      }
    });

    agentCtx.systemPrompt.section({
      name: `tool:${contract.toolName}`,
      order: 190,
      text: instructionFor(contract),
    });

    agentCtx.on("tools/result", function onToolResult(exec, result) {
      const own = staged.get(exec);
      if (own !== undefined) {
        staged.delete(exec);
        if (own.run.settled) return;
        if (result.isError) {
          own.run.status = "pending";
        } else if (exec.parent === undefined) {
          commit(own);
        } else {
          nested.set(exec.parent, own);
        }
        return;
      }
      const child = nested.get(exec.token);
      if (child === undefined) return;
      nested.delete(exec.token);
      if (child.run.settled) return;
      if (result.isError) child.run.status = "pending";
      else commit(child);
    });

    return Object.freeze({
      name,
      toolName: contract.toolName,
      begin(runId: string, options: BeginTerminalRunOptions = {}): TerminalRun<K> {
        assertRunId(runId, "terminal runId");
        if (disposed) {
          throw new ClawSpineDshError("TERMINAL_CHANNEL_DISPOSED", `terminal channel ${name} is disposed`);
        }
        if (active.has(runId) || settled.has(runId)) {
          throw terminalStateError(runId, "duplicate");
        }
        const now = Date.now();
        if (options.deadline !== undefined
          && (!Number.isSafeInteger(options.deadline) || options.deadline <= now)) {
          throw new ClawSpineDshError(
            "TERMINAL_DEADLINE_EXPIRED",
            `terminal run ${JSON.stringify(runId)} deadline has expired`,
          );
        }

        let resolve!: (value: TerminalResultValue<K>) => void;
        let reject!: (reason: unknown) => void;
        const promise = new Promise<TerminalResultValue<K>>((resolvePromise, rejectPromise) => {
          resolve = resolvePromise;
          reject = rejectPromise;
        });
        // A supervisor may attach handlers immediately after begin(); suppress a
        // process-level unhandled rejection during synchronous cancellation.
        void promise.catch(() => undefined);
        const run: ActiveRun<TerminalResultValue<K>> = {
          runId,
          promise,
          resolve,
          reject,
          status: "pending",
          settled: false,
        };
        active.set(runId, run);

        if (options.deadline !== undefined) {
          const armDeadline = (): void => {
            const remaining = options.deadline! - Date.now();
            if (remaining <= 0) {
              rejectRun(run, new ClawSpineDshError(
                "TERMINAL_DEADLINE_EXPIRED",
                `terminal run ${JSON.stringify(runId)} exceeded its deadline`,
              ));
              return;
            }
            run.timeout = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
          };
          armDeadline();
        }
        if (options.signal !== undefined) {
          run.signal = options.signal;
          run.abortListener = () => {
            rejectRun(run, options.signal?.reason ?? new ClawSpineDshError(
              "TERMINAL_RUN_CANCELLED",
              `terminal run ${JSON.stringify(runId)} was cancelled`,
            ));
          };
          if (options.signal.aborted) run.abortListener();
          else options.signal.addEventListener("abort", run.abortListener, { once: true });
        }

        return Object.freeze({
          runId,
          result: promise,
          status: () => run.status,
          cancel: (reason?: unknown) => rejectRun(
            run,
            reason ?? new ClawSpineDshError(
              "TERMINAL_RUN_CANCELLED",
              `terminal run ${JSON.stringify(runId)} was cancelled`,
            ),
          ),
        });
      },
      activeRunIds: () => Object.freeze([...active.keys()]),
      dispose(reason?: unknown): void {
        if (disposed) return;
        disposed = true;
        for (const run of [...active.values()]) {
          rejectRun(run, reason ?? new ClawSpineDshError(
            "TERMINAL_CHANNEL_DISPOSED",
            `terminal channel ${name} was disposed`,
          ));
        }
      },
    });
  }
}

/** Preserve literal terminal names while checking a contract at compile time. */
export function defineTerminalResult<const K extends string>(
  contract: TerminalResultContract<K>,
): TerminalResultContract<K> {
  return contract;
}
