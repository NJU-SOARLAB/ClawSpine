import type { AgentPluginSpec } from "@clawspine/core";
import type {
  Agent,
  AgentOptions,
  AgentSetup,
  AgentSetupCommit,
  Context,
  LlmCallConfig,
  ModelModality,
} from "./compat/index.js";
import { NativeToolExecutor, PERSONA_PREFIX_SECTION, PERSONA_SUFFIX_SECTION } from "./compat/index.js";
import { ClawSpineDshError } from "./errors.js";
import { assertNonEmptyIdentifier, assertToolName } from "./json.js";
import type { ModelRole, ResolvedModelRole } from "./model-roles.js";
import { ModelRoleRegistry } from "./model-roles.js";
import type {
  TerminalResultChannel,
  TerminalResultName,
} from "./terminal-results.js";
import { TerminalResultRegistry } from "./terminal-results.js";
import type { DshToolCapabilityPort } from "./tool-capabilities.js";

/** DSH-only executable fields layered over the framework-neutral core spec. */
export interface DshAgentPluginSpec<K extends string | undefined = TerminalResultName | undefined>
  extends AgentPluginSpec {
  /** Deployment semantic route resolved to one exact DSH provider/model. */
  readonly modelRole: ModelRole;
  /** Required for request-response/hybrid plugins driven through dispatch(). */
  readonly terminalResult?: K;
  /**
   * Typed dispatch entry names. Defaults to toolAllowlist for compatibility,
   * but may name virtual intents that are never exposed as executable tools.
   */
  readonly dispatchAllowlist?: readonly string[];
  /** Human text policy projected into DSH Web and enforced at tool execution. */
  readonly webInteraction?: "advisory" | "operator" | "disabled";
  /**
   * Read-only tools an idle direct Web advisory turn may use. This must be an
   * explicit subset of toolAllowlist and is invalid outside advisory mode.
   */
  readonly webAdvisoryToolAllowlist?: readonly string[];
  /** Agent-local DSH composition. It must not drive the unpublished Agent. */
  readonly setup?: AgentSetup;
}

type ChannelFor<K extends string | undefined> = K extends string
  ? TerminalResultChannel<K>
  : undefined;

export interface DeferredTerminalResultChannel<K extends string> {
  status(): "unattached" | "attached";
  get(): TerminalResultChannel<K> | undefined;
  require(): TerminalResultChannel<K>;
}

type DeferredFor<K extends string | undefined> = K extends string
  ? DeferredTerminalResultChannel<K>
  : undefined;

export interface PreparedAgentPlugin<K extends string | undefined = string | undefined> {
  readonly spec: Readonly<DshAgentPluginSpec<K>>;
  readonly model: ResolvedModelRole;
  readonly agentOptions: Readonly<AgentOptions>;
  /** Single-use setup transaction passed directly to ctx.agents.create/resume. */
  readonly setup: AgentSetup;
  readonly terminal: DeferredFor<K>;
}

function uniqueStrings(
  values: readonly string[],
  label: string,
  validator?: (value: string, label: string) => void,
): readonly string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (value.trim() === "") {
      throw new ClawSpineDshError("INVALID_AGENT_PLUGIN", `${label} contains an empty value`);
    }
    validator?.(value, label);
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return Object.freeze(result);
}

function normalizedModalities(spec: AgentPluginSpec): readonly ModelModality[] {
  const seen = new Set<ModelModality>();
  const result: ModelModality[] = [];
  for (const modality of spec.requiredModalities) {
    if (modality !== "text" && modality !== "image") {
      const reason = modality === "embedding"
        ? "embedding is external-plugin-only and cannot create a conversational DSH Agent"
        : `DSH has no conversational ${modality} input modality`;
      throw new ClawSpineDshError(
        "INVALID_AGENT_PLUGIN",
        `agent plugin ${JSON.stringify(spec.id)}: ${reason}`,
      );
    }
    if (!seen.has(modality)) {
      seen.add(modality);
      result.push(modality);
    }
  }
  if (!seen.has("text")) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `agent plugin ${JSON.stringify(spec.id)} must require the text modality`,
    );
  }
  return Object.freeze(result);
}

function normalizeSpec<K extends string | undefined>(
  spec: DshAgentPluginSpec<K>,
): Readonly<DshAgentPluginSpec<K>> {
  try {
    assertNonEmptyIdentifier(spec.id, "agent plugin id");
    assertNonEmptyIdentifier(spec.modelRole, "agent plugin modelRole");
  } catch (error) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `invalid agent plugin ${JSON.stringify(spec.id)}: ${String(error)}`,
      { cause: error },
    );
  }
  if (spec.preset.trim() === "") {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `agent plugin ${JSON.stringify(spec.id)} requires a preset label`,
    );
  }
  if (spec.terminalResult !== undefined) {
    try {
      assertNonEmptyIdentifier(spec.terminalResult, "agent plugin terminalResult");
    } catch (error) {
      throw new ClawSpineDshError(
        "INVALID_AGENT_PLUGIN",
        `invalid agent plugin ${JSON.stringify(spec.id)}: ${String(error)}`,
        { cause: error },
      );
    }
  }
  if (spec.interactionMode !== "event-driven" && spec.terminalResult === undefined) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `agent plugin ${JSON.stringify(spec.id)} requires terminalResult in ${spec.interactionMode} mode`,
    );
  }
  if (!new Set(["request-response", "event-driven", "hybrid"]).has(spec.interactionMode)) {
    throw new ClawSpineDshError("INVALID_AGENT_PLUGIN", "invalid interactionMode");
  }
  const webInteraction = spec.webInteraction
    ?? (spec.terminalResult === undefined ? "disabled" : "advisory");
  if (!new Set(["advisory", "operator", "disabled"]).has(webInteraction)) {
    throw new ClawSpineDshError("INVALID_AGENT_PLUGIN", "invalid webInteraction");
  }
  if (spec.webAdvisoryToolAllowlist !== undefined && webInteraction !== "advisory") {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      "webAdvisoryToolAllowlist is valid only when webInteraction is advisory",
    );
  }
  const toolAllowlist = uniqueStrings(
    spec.toolAllowlist,
    "agent plugin toolAllowlist",
    assertToolName,
  );
  const dispatchAllowlist = uniqueStrings(
    spec.dispatchAllowlist ?? toolAllowlist,
    "agent plugin dispatchAllowlist",
    assertToolName,
  );
  if (spec.terminalResult !== undefined && dispatchAllowlist.length === 0) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      "terminal Agent dispatchAllowlist must not be empty",
    );
  }
  const webAdvisoryToolAllowlist = uniqueStrings(
    spec.webAdvisoryToolAllowlist ?? [],
    "agent plugin webAdvisoryToolAllowlist",
    assertToolName,
  );
  const executableTools = new Set(toolAllowlist);
  for (const toolName of webAdvisoryToolAllowlist) {
    if (!executableTools.has(toolName)) {
      throw new ClawSpineDshError(
        "INVALID_AGENT_PLUGIN",
        `web advisory tool ${JSON.stringify(toolName)} is outside agent plugin toolAllowlist`,
      );
    }
  }

  return Object.freeze({
    ...spec,
    webInteraction,
    dispatchAllowlist,
    webAdvisoryToolAllowlist,
    subscriptions: uniqueStrings(spec.subscriptions, "agent plugin subscriptions"),
    toolAllowlist,
    requiredModalities: normalizedModalities(spec),
    publishes: uniqueStrings(spec.publishes, "agent plugin publishes"),
  });
}

async function collectCommit(
  setup: AgentSetup | undefined,
  agentCtx: Context,
  agent: Agent,
  commits: AgentSetupCommit[],
): Promise<void> {
  const result = await setup?.(agentCtx, agent);
  if (result !== undefined) commits.push(result);
}

function policyPrompt(spec: DshAgentPluginSpec): string {
  const subscriptions = spec.subscriptions.length === 0 ? "none" : spec.subscriptions.join(", ");
  const publishes = spec.publishes.length === 0 ? "none" : spec.publishes.join(", ");
  const advisoryTools = spec.webAdvisoryToolAllowlist ?? [];
  const directMessagePolicy = spec.webInteraction === "operator"
    ? "A direct operator message is an authorized command ingress: use only this Agent's scoped ingress tools, and never call physical robot tools that are not explicitly exposed. "
    : spec.webInteraction === "advisory" && advisoryTools.length > 0
      ? `A direct operator message without a trusted ClawSpine invocation envelope is advisory conversation: it may use only these read-only evidence tools (${advisoryTools.join(", ")}), must not call any other tool, and must not invent a runId. `
      : "A direct operator message without a trusted ClawSpine invocation envelope is advisory conversation only: answer in text, do not call tools, and do not invent a runId. ";
  return `ClawSpine plugin id: ${spec.id}. Interaction mode: ${spec.interactionMode}. `
    + `Subscribed event types: ${subscriptions}. Published event types: ${publishes}. `
    + "Treat the runId in each ClawSpine invocation envelope as opaque and copy it exactly into the terminal tool. "
    + directMessagePolicy
    + "An operator steer received during an active invocation may refine that invocation, but never overrides safety, policy, tool scope, or its runId.";
}

function lockModelRole(
  proposed: LlmCallConfig,
  model: ResolvedModelRole,
): LlmCallConfig {
  const {
    maxTokens: _selectedMaxTokens,
    reasoningEffort: _selectedReasoningEffort,
    ...rest
  } = proposed;
  return {
    ...rest,
    provider: model.binding.provider,
    model: model.binding.model,
    ...(model.binding.maxTokens === undefined ? {} : { maxTokens: model.binding.maxTokens }),
  };
}

/** Registry for native DSH agent compositions. It never creates or drives Agents. */
export class AgentPluginRegistry {
  private readonly specs = new Map<string, Readonly<DshAgentPluginSpec>>();

  constructor(
    private readonly ctx: Context,
    private readonly modelRoles: ModelRoleRegistry,
    private readonly terminalResults: TerminalResultRegistry,
    private readonly toolCapabilities: DshToolCapabilityPort,
    private readonly onUnregister?: (pluginId: string) => Promise<void>,
  ) {}

  register<K extends string | undefined>(spec: DshAgentPluginSpec<K>): () => Promise<void> {
    const normalized = normalizeSpec(spec);
    return this.ctx.effect(() => {
      if (this.specs.has(normalized.id)) {
        throw new ClawSpineDshError(
          "DUPLICATE_AGENT_PLUGIN",
          `agent plugin ${JSON.stringify(normalized.id)} is already registered`,
        );
      }
      this.specs.set(normalized.id, normalized as Readonly<DshAgentPluginSpec>);
      return async () => {
        if (this.specs.get(normalized.id) === normalized) this.specs.delete(normalized.id);
        await this.onUnregister?.(normalized.id);
      };
    });
  }

  get(id: string): Readonly<DshAgentPluginSpec> | undefined {
    return this.specs.get(id);
  }

  require(id: string): Readonly<DshAgentPluginSpec> {
    const spec = this.get(id);
    if (spec === undefined) {
      throw new ClawSpineDshError(
        "UNKNOWN_AGENT_PLUGIN",
        `agent plugin ${JSON.stringify(id)} is not registered`,
      );
    }
    return spec;
  }

  list(): readonly Readonly<DshAgentPluginSpec>[] {
    return Object.freeze([...this.specs.values()]);
  }

  async prepare<K extends string | undefined>(
    requested: DshAgentPluginSpec<K>,
    additionalSetup?: AgentSetup,
    signal?: AbortSignal,
  ): Promise<PreparedAgentPlugin<K>> {
    const stored = this.require(requested.id) as Readonly<DshAgentPluginSpec<K>>;
    if (stored.modelRole !== requested.modelRole
      || stored.terminalResult !== requested.terminalResult) {
      throw new ClawSpineDshError(
        "AGENT_PLUGIN_MISMATCH",
        `agent plugin ${JSON.stringify(requested.id)} does not match its registered role/terminal contract`,
      );
    }
    const agentModalities = normalizedModalities(stored);
    const model = await this.modelRoles.resolve(
      stored.modelRole,
      agentModalities,
      (provider, modelId, resolveSignal) => this.ctx.llm.resolveModelInfo(
        provider,
        modelId,
        resolveSignal,
      ),
      signal,
    );

    let used = false;
    let channel: ChannelFor<K>;
    const terminalName = stored.terminalResult;
    const terminalToolName = terminalName === undefined
      ? undefined
      : this.terminalResults.require(terminalName).toolName;
    const terminal = terminalName === undefined ? undefined : Object.freeze({
      status: () => channel === undefined ? "unattached" : "attached",
      get: () => channel,
      require: () => {
        if (channel === undefined) {
          throw new ClawSpineDshError(
            "RUN_TERMINAL_MISSING",
            `agent plugin ${JSON.stringify(stored.id)} setup has not attached its terminal channel`,
          );
        }
        return channel;
      },
    }) as unknown as DeferredFor<K>;
    const toolCapabilities = this.toolCapabilities;

    const setup: AgentSetup = async (agentCtx, agent) => {
      if (used) {
        throw new ClawSpineDshError(
          "COMPOSITION_REUSED",
          `prepared agent plugin ${JSON.stringify(stored.id)} setup is single-use`,
        );
      }
      used = true;

      // A workspace is presentation/grouping metadata, never filesystem
      // authority. Keep the Agent's public Tool scope closed even when a
      // plugin deliberately declares an empty allowlist; otherwise the
      // Harness global filesystem tools would become visible by omission.
      agentCtx.tools.restrict({ allow: stored.toolAllowlist });
      // Robot contracts use root native calls and correlated terminal tools.
      // A coding Agent's global PTC setting must not collapse this scope into
      // run_code, whose nested dispatch intentionally has no robot authority.
      agentCtx.tools.setExecutor(new NativeToolExecutor(agentCtx));
      const executableTools = new Set(stored.toolAllowlist);
      agentCtx.tools.guard((execution) => {
        if (execution.name === terminalToolName) return;
        return executableTools.has(execution.name)
          ? undefined
          : `ClawSpine plugin ${stored.id} does not allow tool \`${execution.name}\``;
      });
      // DSH base's deployment persona is workspace-oriented and references
      // `{{cwd}}`. Robot Agents intentionally have no code workspace. Harness
      // permits an Agent-scoped section to shadow the global section with the
      // same name, which avoids inventing a filesystem authority or persisting
      // a fake cwd merely to satisfy prompt interpolation.
      agentCtx.systemPrompt.section({
        name: PERSONA_PREFIX_SECTION,
        order: 0,
        text: [
          "You are a ClawSpine robot Agent operating one bounded role.",
          "Use only the tools exposed in this Agent scope and treat current robot evidence as authoritative.",
          "Do not assume access to a source-code workspace or general-purpose host filesystem.",
        ].join(" "),
      });
      agentCtx.systemPrompt.section({ name: PERSONA_SUFFIX_SECTION, order: 1000, text: "" });
      agentCtx.systemPrompt.section({
        // Keep the runtime-owned policy layer distinct from the plugin-owned
        // `clawspine:${id}` prompt section. Harness rejects duplicate names in one
        // Agent scope, so sharing the label makes every real composed Agent
        // fail before its first model turn.
        name: `clawspine:policy:${stored.id}`,
        order: 80,
        text: policyPrompt(stored),
      });
      // Harness couples the model variables used in prompt assembly with the
      // route used by the corresponding request. Keep one immutable role
      // selection per robot Agent so a global Web selection cannot split those
      // surfaces, including the first request after persistent-session resume.
      agent.model.select({ provider: model.binding.provider, model: model.binding.model });
      agentCtx.on("system-prompt/assemble", async (_assembly, _context, next) => {
        const prompt = await next();
        return { ...prompt, variables: { ...prompt.variables, provider: model.binding.provider, model: model.binding.model } };
      }, { prepend: true });
      // Preserve the deployment output cap and clear unrelated UI reasoning
      // settings after downstream listeners have composed the request.
      agentCtx.on("agent/request", async (_payload, next) =>
        lockModelRole(await next(), model));
      if (terminalName !== undefined) {
        channel = this.terminalResults.attach(agentCtx, terminalName) as ChannelFor<K>;
      }

      const commits: AgentSetupCommit[] = [];
      await collectCommit(stored.setup, agentCtx, agent, commits);
      await collectCommit(additionalSetup, agentCtx, agent, commits);
      const advisoryTools = stored.webAdvisoryToolAllowlist ?? [];
      if (commits.length === 0 && advisoryTools.length === 0) return;
      return {
        commit(): void {
          // Resolve the final Agent-scoped definition after every setup layer
          // has composed. Exact definition identity must have been atomically
          // registered by its provider; a name or Agent-authored declaration
          // is not a capability.
          toolCapabilities.assertAdvisoryTools(
            agentCtx.tools,
            agent,
            advisoryTools,
            stored.id,
          );
          for (const item of commits) item.commit();
        },
      };
    };

    const agentOptions = Object.freeze({
      provider: model.binding.provider,
      model: model.binding.model,
      ...(model.binding.maxTokens === undefined ? {} : { maxTokens: model.binding.maxTokens }),
    });

    return Object.freeze({
      spec: stored,
      model,
      agentOptions,
      setup,
      terminal,
    }) as unknown as PreparedAgentPlugin<K>;
  }
}

/** Preserve literal terminal names while checking the DSH extension. */
export function defineAgentPlugin<const K extends string | undefined>(
  spec: DshAgentPluginSpec<K>,
): DshAgentPluginSpec<K> {
  return spec;
}
