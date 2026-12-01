import { ReasoningEffortId, type Context, type LlmCallConfig } from "./compat/index.js";

export const name = "clawspine-codex-ultra";
export const inject = ["llm", "systemPrompt", "sessionProjections"];

export const ULTRA_CONTEXT = [
  "Codex Ultra selected: this compatibility module uses max reasoning on the provider wire plus proactive delegation through ordinary DSH subagents. Ultra is a harness mode, not a supported reasoning.effort wire value on this subscription endpoint.",
  "When independent work can materially improve speed or quality, use the available native subagent tools. Decide the decomposition yourself; do not create agents for trivial work. Keep the existing authority, cancellation and human rules. This does not grant new robot permissions or introduce a dedicated HR.",
].join("\n");

/** Ultra is a Codex harness mode. Never send its UI label as a wire effort.
 * DSH records the selected effort in its immutable request header. The
 * provider-bound request uses the effective effort.
 */
export function codexUltraRequest(config: LlmCallConfig): LlmCallConfig {
  return config.provider === "codex" && config.reasoningEffort === "ultra"
    ? { ...config, reasoningEffort: ReasoningEffortId("max") }
    : config;
}

export function apply(ctx: Context): void {
  ctx.systemPrompt.context({ name: "clawspine:codex-ultra", order: 125, text: ({ agent }) => {
    if (!agent) return "";
    // The public native projection owns explicit Web model selection. The
    // options/header fallback also covers ordinary configured native agents.
    const route = agent.model.current() ?? agent.options;
    return route.provider === "codex" && route.reasoningEffort === "ultra" ? ULTRA_CONTEXT : "";
  } });
  ctx.on("llm/stream", (options, next) => {
    const effective = codexUltraRequest(options);
    if (effective === options) return next();
    return ctx.llm.stream({ ...options, ...effective });
  });
}
