import type {
  AgentSetup,
  Context,
  ModelModality,
  ToolDefinition,
} from "./compat/index.js";
import { Schema, Service } from "./compat/index.js";
import type {
  DshAgentPluginSpec,
  PreparedAgentPlugin,
} from "./agent-plugins.js";
import { AgentPluginRegistry } from "./agent-plugins.js";
import { AgentSupervisor } from "./agent-supervisor.js";
import type { ModelRole, ModelRoleBinding } from "./model-roles.js";
import { ModelRoleRegistry } from "./model-roles.js";
import type {
  TerminalResultContract,
  TerminalResultName,
} from "./terminal-results.js";
import { TerminalResultRegistry } from "./terminal-results.js";
import type { DshToolCapabilityDescriptor } from "./tool-capabilities.js";
import { DshToolCapabilityRegistry } from "./tool-capabilities.js";

export * from "./agent-plugins.js";
export * from "./agent-session-title.js";
export * from "./agent-supervisor.js";
export * from "./errors.js";
export * from "./model-roles.js";
export * from "./service-contracts.js";
export * from "./terminal-results.js";
export * from "./terminal-presentation.js";
export type { DshToolCapabilityDescriptor } from "./tool-capabilities.js";
export { DSH_COMPATIBILITY, DSH_RC6_COMPATIBILITY } from "./compat/index.js";

export const name = "clawspine-dsh-runtime";

export interface ConfiguredModelRole {
  role: ModelRole;
  provider: string;
  model: string;
  requiredModalities?: ModelModality[];
  maxTokens?: number;
}

export interface Config {
  modelRoles?: ConfiguredModelRole[];
  eventQueueCapacity?: number;
  dispatchQueueCapacity?: number;
  completedRunCapacity?: number;
}

const ConfiguredModelRoleSchema = Schema.object({
  role: Schema.string().required(),
  provider: Schema.string().required(),
  model: Schema.string().required(),
  requiredModalities: Schema.array(Schema.union(["text", "image"]))
    .default(["text"]),
  maxTokens: Schema.number().min(1).step(1),
});

export const Config: Schema<Config> = Schema.object({
  modelRoles: Schema.array(ConfiguredModelRoleSchema).default([]),
  eventQueueCapacity: Schema.number().min(1).step(1).default(256),
  dispatchQueueCapacity: Schema.number().min(1).step(1).default(8),
  completedRunCapacity: Schema.number().min(1).step(1).default(1000),
}) as Schema<Config>;

declare module "./compat/index.js" {
  interface ClawSpineCordisContextServices {
    clawspineDsh: ClawSpineDshRuntime;
  }
}

/**
 * Native Cordis service loaded by @clawspine/dsh-bundle. It owns only
 * registrations and composition; DSH remains the owner of agents and loops.
 */
export default class ClawSpineDshRuntime extends Service {
  static inject = ["agents", "sessions", "llm", "systemPrompt", "tools"];
  static Config = Config;

  readonly modelRoles: ModelRoleRegistry;
  readonly terminalResults: TerminalResultRegistry;
  readonly #toolCapabilities: DshToolCapabilityRegistry;
  readonly agentPlugins: AgentPluginRegistry;
  readonly supervisor: AgentSupervisor;

  constructor(ctx: Context, config: Config = {}) {
    super(ctx, "clawspineDsh");
    this.modelRoles = new ModelRoleRegistry(ctx);
    this.terminalResults = new TerminalResultRegistry(ctx);
    this.#toolCapabilities = new DshToolCapabilityRegistry();
    let supervisor: AgentSupervisor | undefined;
    this.agentPlugins = new AgentPluginRegistry(
      ctx,
      this.modelRoles,
      this.terminalResults,
      this.#toolCapabilities,
      async (pluginId) => {
        if (supervisor !== undefined) await supervisor.disposePlugin(pluginId);
      },
    );
    this.supervisor = supervisor = new AgentSupervisor(ctx, this.agentPlugins, {
      ...(config.eventQueueCapacity === undefined
        ? {}
        : { eventQueueCapacity: config.eventQueueCapacity }),
      ...(config.dispatchQueueCapacity === undefined
        ? {}
        : { dispatchQueueCapacity: config.dispatchQueueCapacity }),
      ...(config.completedRunCapacity === undefined
        ? {}
        : { completedRunCapacity: config.completedRunCapacity }),
    });

    for (const binding of config.modelRoles ?? []) {
      this.modelRoles.register(binding as ModelRoleBinding);
    }
  }

  registerModelRole<R extends ModelRole>(binding: ModelRoleBinding<R>): () => void {
    return this.modelRoles.register(binding);
  }

  registerTerminalResult<K extends TerminalResultName>(
    contract: TerminalResultContract<K>,
  ): () => void {
    return this.terminalResults.register(contract);
  }

  /**
   * Atomically register a DSH tool and the provider-owned security facts used
   * for direct-Web advisory validation. Raw `ctx.tools.register()` tools remain
   * usable by typed runs, but can never be admitted to an advisory allowlist.
   */
  readonly registerTool = (
    definition: ToolDefinition,
    descriptor: DshToolCapabilityDescriptor,
  ): (() => void) => {
    return this.#toolCapabilities.register(
      definition,
      descriptor,
      (candidate) => this.ctx.tools.register(candidate),
    );
  };

  registerAgentPlugin<K extends string | undefined>(
    spec: DshAgentPluginSpec<K>,
  ): () => Promise<void> {
    return this.agentPlugins.register(spec);
  }

  prepareAgent<K extends string | undefined>(
    spec: DshAgentPluginSpec<K>,
    additionalSetup?: AgentSetup,
    signal?: AbortSignal,
  ): Promise<PreparedAgentPlugin<K>> {
    return this.agentPlugins.prepare(spec, additionalSetup, signal);
  }
}
export { boundedJsonObservation, observationPagingProperties, observationPageParameters, OBSERVATION_PAGE_MAX_CHARS } from "./observation-page.js";
