import { describe, expect, it, vi } from "vitest";
import { TerminalResultRegistry } from "@clawspine/dsh-runtime";
import type {
  Context,
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import { apply, safeguardAgent, safetyVerdictContract } from "../src/index.js";

function registryContext(): Context {
  return {
    effect(execute: () => unknown) { return execute(); },
  } as unknown as Context;
}

function execution(): ToolRunContext {
  return {
    name: "safety_verdict",
    token: Symbol("safety-verdict"),
    rootCallId: "root",
    callId: "call",
    arguments: {},
    signal: new AbortController().signal,
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
  } as unknown as ToolRunContext;
}

function safeguardPrompt(): string {
  let prompt = "";
  safeguardAgent.setup?.({
    systemPrompt: {
      section(value: { text: string }) {
        prompt = value.text;
        return () => undefined;
      },
    },
  } as never, { id: "safeguard-prompt-fixture" } as never);
  return prompt;
}

describe("hr-safeguard", () => {
  it("publishes the exact safety_verdict root ABI and isolated safety tools", () => {
    expect(safetyVerdictContract.correlationField).toBe("auditId");
    expect(Object.keys(safetyVerdictContract.parameters.properties ?? {}).sort()).toEqual([
      "auditId", "reason", "risk", "verdict",
    ]);
    expect(safeguardAgent.modelRole).toBe("fast-safety");
    expect(safeguardAgent.requiredModalities).toEqual(["text"]);
    expect(safeguardAgent.toolAllowlist).toEqual([]);
    expect(safeguardAgent.dispatchAllowlist).toEqual(["safety_review"]);
    expect(safeguardAgent.webAdvisoryToolAllowlist).toEqual([]);
    expect(safeguardAgent.toolAllowlist).not.toContain("walk");
    expect(safeguardAgent.toolAllowlist).not.toContain("read_safety_sensors");
    expect(safeguardAgent.subscriptions).toContain("intent_event.*");
    expect(safeguardAgent.subscriptions).toContain("fall_detected");
    expect(safeguardAgent.subscriptions).toContain("hardware_fault");
    const prompt = safeguardPrompt();
    expect(prompt).toMatch(/health_probe[\s\S]*first and only output[\s\S]*safety_verdict/u);
  });

  it("requires a single current-run terminal-only verdict for every typed audit", () => {
    const prompt = safeguardPrompt();
    expect(prompt).toContain("For every typed audit (health_probe, actuation, and Mission safety_review)");
    expect(prompt).toContain("first and only output must be exactly one safety_verdict tool call");
    expect(prompt).toContain("emit no prose or reasoning text and call no other tool");
    expect(prompt).toContain("latest active invocation.runId exactly into auditId");
    expect(prompt).toContain("never reuse an earlier auditId or the nested proposedInvocation.runId");
    expect(prompt).toContain("keep reason within 12 words");
  });

  it("preserves authoritative-evidence and fail-closed risk policy without claiming a deterministic gate", () => {
    const prompt = safeguardPrompt();
    expect(prompt).toContain("asynchronous robot risk reviewer");
    expect(prompt).not.toContain("You are the deterministic safety gate");
    expect(prompt).toContain("Use only host-provided sensorEvidence");
    expect(prompt).toContain("Never infer missing readings as safe");
    expect(prompt).toContain("If readings are stale, contradictory, or incomplete, block the action");
    expect(prompt).toContain("Use the emergency verdict only for an immediate critical hazard");
    expect(safetyVerdictContract.parameters.required).toEqual(["auditId", "verdict", "reason", "risk"]);
  });

  it("registers and unloads the terminal contract before/after the Agent spec", async () => {
    const calls: string[] = [];
    const runtime = {
      registerTerminalResult: vi.fn(() => () => { calls.push("terminal:dispose"); }),
      registerAgentPlugin: vi.fn(() => async () => { calls.push("agent:dispose"); }),
    };
    const dispose = apply({ clawspineDsh: runtime as never });
    expect(runtime.registerTerminalResult).toHaveBeenCalledWith(safetyVerdictContract);
    expect(runtime.registerAgentPlugin).toHaveBeenCalledWith(safeguardAgent);
    await dispose();
    expect(calls).toEqual(["agent:dispose", "terminal:dispose"]);
  });

  it("correlates auditId to the active run and rejects nested, wrong, and duplicate verdicts", async () => {
    const registry = new TerminalResultRegistry(registryContext());
    registry.register(safetyVerdictContract);
    let definition: ToolDefinition | undefined;
    let settle: ((
      execution: Readonly<ToolExecution>,
      result: Readonly<ToolExecutionResult>,
    ) => void) | undefined;
    const agentContext = {
      tools: {
        register(candidate: ToolDefinition) {
          definition = candidate;
          return () => undefined;
        },
      },
      systemPrompt: { section: () => () => undefined },
      on(event: string, listener: unknown) {
        if (event === "tools/result") settle = listener as typeof settle;
        return () => undefined;
      },
    } as unknown as Context;
    const channel = registry.attach(agentContext, "safety-verdict");
    const run = channel.begin("audit-1");

    await expect(definition!.execute({
      runId: "audit-1",
      result: { verdict: "allow", reason: "clear", risk: "low" },
    }, execution())).rejects.toBeTruthy();
    await expect(definition!.execute({
      auditId: "audit-2",
      verdict: "allow",
      reason: "clear",
      risk: "low",
    }, execution())).rejects.toMatchObject({ code: "UNKNOWN_TERMINAL_RUN" });

    const exec = execution();
    const verdict = {
      auditId: "audit-1",
      verdict: "block" as const,
      reason: "stale proximity sample",
      risk: "high" as const,
    };
    await definition!.execute(verdict, exec);
    settle!(exec, { isError: false } as ToolExecutionResult);
    await expect(run.result).resolves.toEqual(verdict);
    await expect(definition!.execute(verdict, execution())).rejects.toMatchObject({
      code: "DUPLICATE_TERMINAL_RESULT",
    });
  });
});
