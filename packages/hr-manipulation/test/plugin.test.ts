import { describe, expect, it, vi } from "vitest";
import { TerminalResultRegistry } from "@clawspine/dsh-runtime";
import type { Context, ToolDefinition, ToolExecution, ToolExecutionResult, ToolRunContext } from "@clawspine/dsh-runtime/compat";
import { apply, createManipulationCompleteContract, manipulationAgent, manipulationCompleteContract } from "../src/index.js";
import { blocked, completion, executionReceipt } from "./fixtures.js";

describe("opt-in Manipulation HR contract", () => {
  it("has only the virtual goal, read-only advisory scope and one bounded execution tool", () => {
    expect(manipulationAgent.dispatchAllowlist).toEqual(["manipulation_goal"]);
    expect(manipulationAgent.modelRole).toBe("vision");
    expect(manipulationAgent.requiredModalities).toEqual(["text", "image"]);
    expect(manipulationAgent.webAdvisoryToolAllowlist).toEqual(["read_camera", "read_depth", "read_pose", "read_manipulation_state"]);
    expect(manipulationAgent.toolAllowlist).toEqual([...manipulationAgent.webAdvisoryToolAllowlist!, "execute_manipulation"]);
    expect(manipulationAgent.toolAllowlist).not.toContain("manipulation_goal");
    expect(manipulationCompleteContract.correlationField).toBe("runId");
    let prompt = "";
    manipulationAgent.setup?.({ systemPrompt: { section(value: { text: string }) { prompt = value.text; } } } as never, {} as never);
    expect(prompt).toContain("Use execute_manipulation once");
    expect(prompt).toContain("chassis, arms, and hands together");
    expect(prompt).toContain("Test-mode policy receipts are offline test evidence");
    expect(prompt).toContain("A missing, aborted, or failed receipt means execution or outcome is unknown");
    expect(prompt).toContain("ARENA_CORE_ABORTED are not proof of no admission");
    expect(prompt).toContain("trusted backend evidence explicitly proves no admission");
    expect(prompt).toContain("not that the event never occurred");
    expect(prompt).toContain("Do not infer a failure cause or a pre-execution abort solely from false verification fields");
  });

  it("cannot accept LLM completion without a trusted backend receipt", () => {
    expect(() => manipulationCompleteContract.parse(completion())).toThrow(/RECEIPT_UNVERIFIED/u);
    expect(manipulationCompleteContract.parse(blocked())).toEqual(blocked());
    expect(() => createManipulationCompleteContract(() => { throw new Error("private backend details"); })
      .parse(completion())).toThrow("MANIPULATION_RECEIPT_UNAVAILABLE: backend receipt lookup failed");
  });

  it("accepts exact measured completion while preserving explicit test-mode provenance", () => {
    const value = completion();
    const lookup = vi.fn(() => executionReceipt(value));
    const result = createManipulationCompleteContract(lookup).parse(value);
    expect(lookup).toHaveBeenCalledWith(value.runId);
    expect(result).toEqual(value);
    expect(result.policy?.executionMode).toBe("test");
    expect(result).not.toBe(value);
  });

  it.each(["objectId", "sourceId", "destinationId", "evidenceRef", "episodeId", "physicalInvocationId"] as const)(
    "rejects model-forged %s even with an otherwise valid receipt", (field) => {
      const value = completion();
      expect(() => createManipulationCompleteContract(() => executionReceipt(value))
        .parse({ ...value, [field]: "invented" })).toThrow(/RECEIPT_MISMATCH/u);
    },
  );

  it.each(["graspObserved", "placementObserved", "releaseObserved", "robotStopped", "resourcesReleased"] as const)(
    "requires backend verification of %s", (field) => {
      const value = completion(), receipt = executionReceipt(value);
      expect(() => createManipulationCompleteContract(() => ({ ...receipt,
        verification: { ...receipt.verification, [field]: false } })).parse(value)).toThrow(/RECEIPT_UNVERIFIED/u);
    },
  );

  it("rejects foreign parent run/session, fake policy promotion and invalid measurements", () => {
    const value = completion(), receipt = executionReceipt(value);
    for (const corrupt of [{ ...receipt, runId: "nested-call-not-parent" }, { ...receipt, sourceSessionId: "other-session" }]) {
      expect(() => createManipulationCompleteContract(() => corrupt).parse(value)).toThrow(/RECEIPT_UNVERIFIED/u);
    }
    expect(() => createManipulationCompleteContract(() => receipt).parse({ ...value,
      policy: { ...value.policy, executionMode: "live" } })).toThrow(/RECEIPT_MISMATCH/u);
    expect(() => manipulationCompleteContract.parse({ ...value, state: { ...value.state, objectPose: null } })).toThrow(/RESULT_INVALID/u);
    expect(() => manipulationCompleteContract.parse({ ...value, state: { ...value.state, objectPose: {
      ...value.state.objectPose, orientation: { x: 0, y: 0, z: 0, w: 0 },
    } } })).toThrow(/unit quaternion/u);
  });

  it("commits only after successful native terminal tool settlement; cancellation and wrong runs remain closed", async () => {
    const value = completion();
    const registry = new TerminalResultRegistry({ effect: (execute: () => unknown) => execute() } as unknown as Context);
    registry.register(createManipulationCompleteContract(() => executionReceipt(value)));
    let definition!: ToolDefinition;
    let settle!: (exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>) => void;
    const channel = registry.attach({ tools: { register(tool: ToolDefinition) { definition = tool; } },
      systemPrompt: { section() {} }, on(event: string, listener: unknown) {
        if (event === "tools/result") settle = listener as typeof settle;
      } } as unknown as Context, "manipulation-complete");
    const run = channel.begin(value.runId);
    const exec = { token: Symbol(), rootCallId: "root", callId: "terminal", signal: new AbortController().signal,
      concludeTurn: vi.fn(), deferContext: vi.fn() } as unknown as ToolRunContext;
    await expect(definition.execute({ ...value, runId: "foreign" }, exec)).rejects.toMatchObject({ code: "UNKNOWN_TERMINAL_RUN" });
    await definition.execute(value, exec);
    expect(run.status()).toBe("staged");
    settle(exec as unknown as ToolExecution, { isError: false } as ToolExecutionResult);
    await expect(run.result).resolves.toEqual(value);
    await expect(definition.execute(value, exec)).rejects.toMatchObject({ code: "DUPLICATE_TERMINAL_RESULT" });
    const controller = new AbortController();
    const cancelled = channel.begin("cancelled-run", { signal: controller.signal });
    const failure = expect(cancelled.result).rejects.toThrow("operator stop");
    controller.abort(new Error("operator stop"));
    await failure;
    await expect(definition.execute(blocked("cancelled-run"), exec)).rejects.toMatchObject({ code: "DUPLICATE_TERMINAL_RESULT" });
    channel.dispose();
  });

  it("registers a lookup-backed terminal and disposes the Agent before its contract", async () => {
    const calls: string[] = [];
    const registerTerminalResult = vi.fn(() => () => { calls.push("terminal"); });
    const registerAgentPlugin = vi.fn(() => async () => { calls.push("agent"); });
    const dispose = apply({ clawspineDsh: { registerTerminalResult, registerAgentPlugin } as never, get: () => undefined });
    expect(registerAgentPlugin).toHaveBeenCalledWith(manipulationAgent);
    expect(registerTerminalResult).toHaveBeenCalledOnce();
    await dispose();
    expect(calls).toEqual(["agent", "terminal"]);
  });
});
