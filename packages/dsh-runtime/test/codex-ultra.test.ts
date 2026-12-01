import { describe, expect, it, vi } from "vitest";
import { apply, codexUltraRequest, ULTRA_CONTEXT } from "../src/codex-ultra.js";
import { createUserMessage, ReasoningEffortId, type LlmCallConfig } from "../src/compat/index.js";
import { Context, AgentLoop, AgentRegistry, LlmAdapter, LlmRuntime, SessionStore,
  SessionProjectionRegistry, SystemPrompt, NativeToolExecutor, ToolRuntime, SessionId, type GenerateOptions, type StreamChunk } from "../src/compat/agent-loop.js";

class WireProbe extends LlmAdapter {
  calls: GenerateOptions[] = [];
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, reasoning: { efforts: ["high", "max", "ultra"].map(id => ({ id: ReasoningEffortId(id), name: id })) } };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.calls.push(options);
    if (options.reasoningEffort === "ultra") throw new Error("Backend rejects reasoning.effort ultra");
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: "OK" };
    yield { type: "block-end", index: 0, block: { type: "text", text: "OK" } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

describe("Codex Ultra compatibility (native loop, offline wire)", () => {
  it("maps only the Codex harness mode, preserving every other request control", () => {
    const selected: LlmCallConfig = Object.freeze({ provider: "codex", model: "gpt-6-astra", reasoningEffort: ReasoningEffortId("ultra"), maxTokens: 512 });
    expect(codexUltraRequest(selected)).toEqual({ ...selected, reasoningEffort: "max" });
    expect(selected.reasoningEffort).toBe("ultra");
    for (const config of [{ ...selected, provider: "other" }, { ...selected, reasoningEffort: ReasoningEffortId("high") }]) expect(codexUltraRequest(config)).toBe(config);
  });

  it("keeps native selection Ultra but transmits max and visible delegation context; manual switch stays native", async () => {
    const ctx = new Context();
    new SessionStore(ctx); new SessionProjectionRegistry(ctx); await ctx.plugin(AgentRegistry).await(); new LlmRuntime(ctx);
    new SystemPrompt(ctx, {}); new ToolRuntime(ctx); ctx.tools.setExecutor(new NativeToolExecutor(ctx)); await ctx.plugin(AgentLoop, { agents: [] }).await();
    const probe = new WireProbe(); ctx.llm.registerAdapter(["codex"], probe);
    apply(ctx);
    const selection = { current: { provider: "codex", model: "gpt-6-astra", reasoningEffort: ReasoningEffortId("ultra") }, assembled: undefined };
    const handle = await ctx.agents.create({ sessionId: SessionId("ultra-native-test"), agentOptions: selection.current });
    try {
      handle.agent.model.select(selection.current);
      handle.agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Reply OK." }] }));
      await handle.agent.whenIdle();
      expect(probe.calls, JSON.stringify(handle.agent.session.snapshotEvents().filter(event => event.type === "turn/end"))).toHaveLength(1);
      expect(probe.calls[0]!.reasoningEffort).toBe("max");
      expect(handle.agent.session.requestHeader()!.config.reasoningEffort).toBe("ultra");
      expect(handle.agent.session.snapshotEvents().find(event => event.type === "model/selection")?.data).toEqual(selection.current);
      expect(JSON.stringify(probe.calls[0]!.messages)).toContain("proactive delegation");
      expect(JSON.stringify(handle.agent.session.snapshotEvents())).toContain("clawspine:codex-ultra");
      selection.current = { ...selection.current, reasoningEffort: ReasoningEffortId("high") };
      handle.agent.model.select(selection.current);
      handle.agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Reply OK again." }] }));
      await handle.agent.whenIdle();
      expect(probe.calls).toHaveLength(2);
      expect(probe.calls[1]!.reasoningEffort).toBe("high");
      expect(handle.agent.session.requestHeader()!.config.reasoningEffort).toBe("high");
      const contexts = await ctx.systemPrompt.assemble({ agent: handle.agent, scope: handle.agent });
      expect(contexts.contexts.some(item => item.text === ULTRA_CONTEXT)).toBe(false);
    } finally { await handle.dispose(); await ctx.fiber.dispose(); }
  });
});
