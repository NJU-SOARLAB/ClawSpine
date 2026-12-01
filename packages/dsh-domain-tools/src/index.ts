import type { MissionDomainStore, RobotEvent } from "@clawspine/core";
import type {
  ClawSpineDomainToolsPort,
  ClawSpineMissionSubmission,
  ClawSpineMissionSubmissionResult,
} from "@clawspine/dsh-runtime";
import type { ToolDefinition } from "@clawspine/dsh-runtime/compat";
import {
  Schema,
  Service,
  type Context,
} from "@clawspine/dsh-runtime/compat";
import {
  DomainRequestDispatcher,
  type DomainAgentRequest,
  type DomainAgentRequestResult,
} from "./dispatcher.js";
import {
  DomainToolRegistry,
  domainToolCapability,
  type DomainDshToolRegistrationPort,
  type DomainToolHost,
  type DomainToolName,
} from "./tools.js";

export * from "./dispatcher.js";
export * from "./mission-store.js";
export * from "./tools.js";

export const name = "clawspine-dsh-domain-tools";

export interface Config {
  proxyTimeoutMs?: number;
  /** Opt-in only; normal six-Agent deployments retain the original tool set. */
  enableManipulation?: boolean;
  enableWholeBody?: boolean;
  /** Scene-neutral skill intentions; the outer evaluator owns task predicates. */
  unifiedSkills?: boolean;
}

export const Config: Schema<Config> = Schema.object({
  proxyTimeoutMs: Schema.number().min(1).step(1).default(30_000),
  enableManipulation: Schema.boolean().default(false),
  enableWholeBody: Schema.boolean().default(false),
  unifiedSkills: Schema.boolean().default(false),
}) as Schema<Config>;

/**
 * Provider-neutral in-process domain seam. It registers no physical route and
 * does not own an Agent loop; all HR/Mission turns remain in DSH Supervisor.
 */
export default class ClawSpineDomainTools extends Service
  implements DomainToolHost, ClawSpineDomainToolsPort {
  static inject = ["clawspineDsh", "tools"];
  static Config = Config;

  readonly registry: DomainToolRegistry;
  readonly requests: DomainRequestDispatcher;
  readonly #disposers: Array<() => void> = [];
  #disposed = false;

  constructor(ctx: Context, input: Config = {}) {
    const runtime = ctx.get("clawspineDsh") as DomainDshToolRegistrationPort | undefined;
    if (runtime === undefined) throw new Error("DSH_RUNTIME_UNAVAILABLE: clawspineDsh is required");
    const proxyTimeoutMs = input.proxyTimeoutMs ?? 30_000;
    super(ctx, "clawspineDomainTools");
    if (input.enableManipulation !== undefined && typeof input.enableManipulation !== "boolean") {
      throw new TypeError("enableManipulation must be boolean");
    }
    if (input.unifiedSkills !== undefined && typeof input.unifiedSkills !== "boolean") throw new TypeError("unifiedSkills must be boolean");
    if (input.enableWholeBody !== undefined && typeof input.enableWholeBody !== "boolean") throw new TypeError("enableWholeBody must be boolean");
    if (input.enableWholeBody && (!input.unifiedSkills || input.enableManipulation)) throw new TypeError("enableWholeBody requires unifiedSkills and prohibits VLA manipulation");
    if (input.unifiedSkills && !input.enableManipulation && !input.enableWholeBody) throw new TypeError("unifiedSkills requires enableManipulation or enableWholeBody");
    this.registry = new DomainToolRegistry(ctx, runtime, {
      proxyTimeoutMs, enableManipulation: input.enableManipulation ?? false,
      enableWholeBody: input.enableWholeBody ?? false,
      unifiedSkills: input.unifiedSkills ?? false,
    });
    this.requests = new DomainRequestDispatcher(
      runtime,
      () => ctx.get("clawspineMissionStore") as MissionDomainStore | undefined,
    );

    ctx.effect(() => {
      try {
        for (const definition of this.registry.list()) {
          this.#disposers.push(runtime.registerTool(
            definition,
            domainToolCapability(definition.name as DomainToolName),
          ));
        }
      } catch (error) {
        this.dispose();
        throw error;
      }
      return () => this.dispose();
    }, "clawspine-domain-tools: register in-process domain tools");
  }

  get(toolName: DomainToolName): ToolDefinition {
    return this.registry.get(toolName);
  }

  listRegisteredNames(): readonly DomainToolName[] {
    return Object.freeze(this.registry.list().map(({ name }) => name as DomainToolName));
  }

  dispatch(request: DomainAgentRequest, signal?: AbortSignal): Promise<DomainAgentRequestResult> {
    return this.requests.dispatch(request, signal);
  }

  submitMission(
    request: ClawSpineMissionSubmission,
    signal?: AbortSignal,
  ): Promise<ClawSpineMissionSubmissionResult> {
    return this.requests.dispatch({ kind: "mission", ...request }, signal);
  }

  handlesEvent(type: string): boolean {
    return this.requests.handlesEvent(type);
  }

  targetForEvent(type: string): string | undefined {
    return this.requests.targetForEvent(type);
  }

  dispatchRobotEvent(robotId: string, event: RobotEvent, signal?: AbortSignal): Promise<RobotEvent> {
    return this.requests.dispatchRobotEvent(robotId, event, signal);
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.requests.dispose();
    this.registry.dispose();
    while (this.#disposers.length > 0) this.#disposers.pop()?.();
  }
}
