import { describe, expect, it, vi } from "vitest";
import type {
  Context,
  ToolDefinition,
  ToolExecution,
  ToolExecutionResult,
  ToolRunContext,
} from "../src/compat/index.js";
import { TerminalResultRegistry } from "../src/terminal-results.js";
import {
  isTerminalResultPresentationMeta,
  TERMINAL_RESULT_PRESENTATION_KIND,
} from "../src/terminal-presentation.js";

function registryContext(): Context {
  return {
    effect(execute: () => unknown) {
      return execute();
    },
  } as unknown as Context;
}

function agentContext() {
  let definition: ToolDefinition | undefined;
  let resultListener: ((exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) => void) | undefined;
  let executeListener: ((
    exec: ToolRunContext,
    next: () => Promise<ToolExecutionResult>,
  ) => Promise<ToolExecutionResult>) | undefined;
  const context = {
    tools: {
      register(input: ToolDefinition) {
        definition = input;
        return () => undefined;
      },
    },
    systemPrompt: { section: vi.fn(() => () => undefined) },
    on(name: string, listener: unknown) {
      if (name === "tools/result") resultListener = listener as typeof resultListener;
      if (name === "tools/execute") executeListener = listener as typeof executeListener;
      return () => undefined;
    },
  } as unknown as Context;
  return {
    context,
    definition: () => definition!,
    settle(exec: ToolRunContext, isError = false) {
      resultListener!(exec, { isError } as ToolExecutionResult);
    },
    wrap(exec: ToolRunContext, result: ToolExecutionResult) {
      return executeListener!(exec, async () => result);
    },
  };
}

function execution(): ToolRunContext {
  return {
    name: "complete_test",
    token: Symbol("exec"),
    rootCallId: "root",
    callId: "call",
    arguments: {},
    signal: new AbortController().signal,
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
  } as unknown as ToolRunContext;
}

describe("TerminalResultRegistry", () => {
  it("rejects a contract whose declared correlation is not a required root string", () => {
    const registry = new TerminalResultRegistry(registryContext());
    expect(() => registry.register({
      name: "invalid-result",
      toolName: "complete_invalid",
      description: "Invalid contract",
      parameters: {
        type: "object",
        properties: { runId: { type: "number" } },
        additionalProperties: false,
      },
      correlationField: "runId",
      correlate(value) { return String((value as { runId: number }).runId); },
      parse() { return {}; },
    })).toThrow(/required root string/);
  });

  it("commits only after the authoritative tools/result event and rejects duplicates", async () => {
    const registry = new TerminalResultRegistry(registryContext());
    registry.register({
      name: "test-result",
      toolName: "complete_test",
      description: "Complete a test run",
      parameters: {
        type: "object",
        properties: {
          runId: { type: "string" },
          answer: { type: "string" },
        },
        required: ["runId", "answer"],
        additionalProperties: false,
      },
      correlationField: "runId",
      correlate(value) { return (value as { runId: string }).runId; },
      parse(value) { return { answer: (value as { answer: string }).answer }; },
    });
    const agent = agentContext();
    const channel = registry.attach(agent.context, "test-result");
    const run = channel.begin("run-1");
    const exec = execution();

    await expect(agent.definition().execute(
      { runId: "wrong-run", answer: "wrong" },
      execution(),
    )).rejects.toMatchObject({ code: "UNKNOWN_TERMINAL_RUN" });

    await agent.definition().execute({ runId: "run-1", answer: "ok" }, exec);
    const presentation = agent.definition().output.presentationMeta?.(
      { runId: "run-1", answer: "ok" },
      { recorded: true },
    );
    expect(presentation).toEqual({
      kind: TERMINAL_RESULT_PRESENTATION_KIND,
      terminalResult: "test-result",
      toolName: "complete_test",
      correlationId: "run-1",
      parameters: { runId: "run-1", answer: "ok" },
    });
    expect(isTerminalResultPresentationMeta(presentation)).toBe(true);
    const failedExec = {
      ...execution(),
      arguments: { runId: "run-1", answer: "ok" },
    } as ToolRunContext;
    const taggedFailure = await agent.wrap(failedExec, {
      isError: true,
      error: { message: "denied" },
      content: [{ type: "text", text: "denied" }],
    });
    expect(taggedFailure.meta).toMatchObject({
      terminalResult: "test-result",
      correlationId: "run-1",
    });
    expect(run.status()).toBe("staged");
    expect(exec.concludeTurn).toHaveBeenCalledOnce();
    agent.settle(exec);
    await expect(run.result).resolves.toEqual({ answer: "ok" });
    expect(run.status()).toBe("committed");
    await expect(agent.definition().execute(
      { runId: "run-1", answer: "again" },
      execution(),
    )).rejects.toMatchObject({ code: "DUPLICATE_TERMINAL_RESULT" });
  });

  it("cancels pending runs on AbortSignal and treats later results as late", async () => {
    const registry = new TerminalResultRegistry(registryContext());
    registry.register({
      name: "cancel-result",
      toolName: "complete_cancel",
      description: "Complete a cancellable run",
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
    const agent = agentContext();
    const channel = registry.attach(agent.context, "cancel-result");
    const controller = new AbortController();
    const run = channel.begin("run-cancel", { signal: controller.signal });
    controller.abort(new Error("stop"));

    await expect(run.result).rejects.toThrow("stop");
    await expect(agent.definition().execute(
      { runId: "run-cancel" },
      execution(),
    )).rejects.toMatchObject({ code: "DUPLICATE_TERMINAL_RESULT" });
  });
});
