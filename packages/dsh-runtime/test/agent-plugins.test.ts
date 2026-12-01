import { describe, expect, it, vi } from "vitest";
import type { Agent, Context, LlmCallConfig, ToolDefinition } from "../src/compat/index.js";
import { AgentPluginRegistry, type DshAgentPluginSpec } from "../src/agent-plugins.js";
import { ModelRoleRegistry } from "../src/model-roles.js";
import { TerminalResultRegistry } from "../src/terminal-results.js";
import { DshToolCapabilityRegistry } from "../src/tool-capabilities.js";

function rootContext(): Context {
  return {
    effect(execute: () => unknown) { return execute(); },
    llm: {
      resolveModelInfo: async () => ({
        provider: "provider",
        id: "model",
        name: "Model",
        inputModalities: ["text"],
      }),
    },
  } as unknown as Context;
}

function spec(overrides: Partial<DshAgentPluginSpec<string>> = {}): DshAgentPluginSpec<string> {
  return {
    id: "mission",
    preset: "clawspine-mission",
    subscriptions: [],
    toolAllowlist: ["read_state"],
    requiredModalities: ["text"],
    interactionMode: "request-response",
    priorityTier: "mission",
    publishes: ["mission.completed"],
    modelRole: "reasoning",
    terminalResult: "mission-result",
    ...overrides,
  };
}

describe("AgentPluginRegistry", () => {
  it("registers a core-compatible spec and composes policy plus terminal tools in setup", async () => {
    const ctx = rootContext();
    const roles = new ModelRoleRegistry(ctx);
    const terminals = new TerminalResultRegistry(ctx);
    roles.register({ role: "reasoning", provider: "provider", model: "model" });
    terminals.register({
      name: "mission-result",
      toolName: "complete_mission",
      description: "Complete mission",
      parameters: {
        type: "object",
        properties: { runId: { type: "string" } },
        required: ["runId"],
        additionalProperties: true,
      },
      correlationField: "runId",
      correlate(value) { return (value as { runId: string }).runId; },
      parse(value) { return value as Record<string, never>; },
    });
    const capabilityCheck = vi.fn();
    const registry = new AgentPluginRegistry(ctx, roles, terminals, {
      assertAdvisoryTools: capabilityCheck,
    });
    const definition = spec({ webAdvisoryToolAllowlist: ["read_state"] });
    registry.register(definition);
    expect(() => registry.register(definition)).toThrow(/already registered/);

    const prepared = await registry.prepare(definition);
    const register = vi.fn((_definition: ToolDefinition) => () => undefined);
    let guard: ((execution: { readonly name: string }) => string | undefined) | undefined;
    let requestHook: ((
      payload: unknown,
      next: () => Promise<LlmCallConfig>,
    ) => Promise<LlmCallConfig>) | undefined;
    const agent = { id: "agent", model: { current: () => undefined, select: vi.fn() } } as unknown as Agent;
    const agentCtx = {
      tools: {
        restrict: vi.fn(() => () => undefined),
        setExecutor: vi.fn(() => () => undefined),
        guard: vi.fn((candidate: typeof guard) => {
          guard = candidate;
          return () => undefined;
        }),
        register,
      },
      systemPrompt: { section: vi.fn(() => () => undefined) },
      on: vi.fn((event: string, listener: unknown) => {
        if (event === "agent/request") requestHook = listener as typeof requestHook;
        return () => undefined;
      }),
    } as unknown as Context;
    const commit = await prepared.setup(agentCtx, agent);
    commit?.commit();

    expect(agentCtx.tools.restrict).toHaveBeenCalledWith({ allow: ["read_state"] });
    expect(agentCtx.tools.setExecutor).toHaveBeenCalledWith(expect.objectContaining({ execute: expect.any(Function) }));
    expect(register).toHaveBeenCalledOnce();
    expect(prepared.terminal?.status()).toBe("attached");
    expect(capabilityCheck).toHaveBeenCalledWith(
      agentCtx.tools,
      agent,
      ["read_state"],
      "mission",
    );
    expect(guard?.({ name: "read_state" })).toBeUndefined();
    expect(guard?.({ name: "complete_mission" })).toBeUndefined();
    expect(guard?.({ name: "walk" })).toMatch(/does not allow tool/);
    await expect(requestHook?.({}, async () => ({
      provider: "host-selected-provider",
      model: "host-selected-model",
      maxTokens: 99,
      reasoningEffort: "host-selected-effort" as never,
      temperature: 0.2,
    }))).resolves.toEqual({
      provider: "provider",
      model: "model",
      temperature: 0.2,
    });
  });

  it("rejects embedding/audio/video Agent modalities and missing response contracts", () => {
    const ctx = rootContext();
    const registry = new AgentPluginRegistry(
      ctx,
      new ModelRoleRegistry(ctx),
      new TerminalResultRegistry(ctx),
      new DshToolCapabilityRegistry(),
    );
    expect(() => registry.register(spec({ requiredModalities: ["embedding"] }))).toThrow(
      /external-plugin-only/,
    );
    expect(() => registry.register(spec({
      terminalResult: undefined,
    } as unknown as Partial<DshAgentPluginSpec<string>>))).toThrow(
      /requires terminalResult/,
    );

    registry.register(spec({
      id: "terminal-only",
      toolAllowlist: [],
      dispatchAllowlist: ["safety_review", "safety_review"],
    }));
    expect(registry.require("terminal-only").toolAllowlist).toEqual([]);
    expect(registry.require("terminal-only").dispatchAllowlist).toEqual(["safety_review"]);
  });

  it("keeps an empty Agent allowlist closed for native Web conversations", async () => {
    const ctx = rootContext();
    const roles = new ModelRoleRegistry(ctx);
    roles.register({ role: "reasoning", provider: "provider", model: "model" });
    const registry = new AgentPluginRegistry(
      ctx,
      roles,
      new TerminalResultRegistry(ctx),
      new DshToolCapabilityRegistry(),
    );
    const definition = spec({
      interactionMode: "event-driven",
      terminalResult: undefined,
      toolAllowlist: [],
    } as unknown as Partial<DshAgentPluginSpec<string>>);
    registry.register(definition);
    const prepared = await registry.prepare(definition);
    const restrict = vi.fn(() => () => undefined);
    await prepared.setup({
      tools: {
        restrict,
        setExecutor: vi.fn(() => () => undefined),
        guard: vi.fn(() => () => undefined),
      },
      systemPrompt: { section: vi.fn(() => () => undefined) },
      on: vi.fn(() => () => undefined),
    } as unknown as Context, { id: "empty-agent", model: { current: () => undefined, select: vi.fn() } } as unknown as Agent);
    expect(restrict).toHaveBeenCalledWith({ allow: [] });
  });

  it("accepts only advisory read tools that are a declared tool subset", () => {
    const ctx = rootContext();
    const registry = new AgentPluginRegistry(
      ctx,
      new ModelRoleRegistry(ctx),
      new TerminalResultRegistry(ctx),
      new DshToolCapabilityRegistry(),
    );
    registry.register(spec({
      webInteraction: "advisory",
      webAdvisoryToolAllowlist: ["read_state", "read_state"],
    }));
    expect(registry.require("mission").webAdvisoryToolAllowlist).toEqual(["read_state"]);

    const outside = new AgentPluginRegistry(
      ctx,
      new ModelRoleRegistry(ctx),
      new TerminalResultRegistry(ctx),
      new DshToolCapabilityRegistry(),
    );
    expect(() => outside.register(spec({
      webAdvisoryToolAllowlist: ["walk"],
    }))).toThrow(/outside agent plugin toolAllowlist/);

    const operator = new AgentPluginRegistry(
      ctx,
      new ModelRoleRegistry(ctx),
      new TerminalResultRegistry(ctx),
      new DshToolCapabilityRegistry(),
    );
    expect(() => operator.register(spec({
      webInteraction: "operator",
      webAdvisoryToolAllowlist: ["read_state"],
    }))).toThrow(/only when webInteraction is advisory/);
  });
});
