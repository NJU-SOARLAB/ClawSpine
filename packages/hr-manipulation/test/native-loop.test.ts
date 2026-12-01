import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import ClawSpineDshRuntime, { stableAgentSessionId } from "@clawspine/dsh-runtime";
import { Context, createUserMessage } from "@clawspine/dsh-runtime/compat";
import {
  AgentLoop, AgentRegistry, CallId, installJsonlSessionPersistence, LlmAdapter, LlmRuntime,
  SessionProjectionRegistry, SessionStore, SystemPrompt, NativeToolExecutor, ToolRuntime,
  type GenerateOptions, type StreamChunk,
} from "@clawspine/dsh-runtime/compat/agent-loop";
import { apply, type ManipulationExecutionReceipt } from "../src/index.js";
import { completion, executionReceipt } from "./fixtures.js";

/** Offline adapter and fake Core tool only: no model service, ROS, or simulator. */
class OfflineSupervisor extends LlmAdapter {
  requests = 0;
  readonly visibleTools: string[][] = [];
  constructor(readonly runId: string, readonly result: () => ReturnType<typeof completion>) { super(); }
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, inputModalities: ["text", "image"] as const };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted();
    this.requests++;
    const visible = options.tools?.map((tool) => tool.name) ?? [];
    this.visibleTools.push(visible);
    const advisory = !visible.includes("execute_manipulation");
    if (advisory || this.requests > 3) {
      const text = "Read-only advisory: no VLA action was requested.";
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text };
      yield { type: "block-end", index: 0, block: { type: "text", text } };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    // The third request deliberately attempts execution in an idle native Web
    // advisory turn. The real runtime execution guard must reject it.
    const execute = this.requests === 1 || this.requests === 3;
    const name = execute ? "execute_manipulation" : "manipulation_complete";
    const args = execute ? { objective: "unit-only approach, pick, carry and place" } : this.result();
    const id = CallId(`unit-call-${this.requests}`), raw = JSON.stringify(args);
    yield { type: "block-start", index: 0, blockType: "tool-call" };
    yield { type: "tool-call-delta", index: 0, id, name, argumentsDelta: raw };
    yield { type: "block-end", index: 0, block: { type: "tool-call", id, name, arguments: raw } };
    yield { type: "finish", reason: { kind: "tool-calls" } };
  }
}

async function harness(pendingBackend = false) {
  const root = mkdtempSync(join(tmpdir(), "clawspine-manipulation-unit-"));
  // The public re-export's constructor return type does not carry downstream
  // Cordis module augmentation; the service composition Context does.
  const ctx = new Context() as unknown as ConstructorParameters<typeof SessionStore>[0];
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); await ctx.plugin(AgentRegistry).await(); new LlmRuntime(ctx);
  new SystemPrompt(ctx, { personaPrefix: "" }); new ToolRuntime(ctx); ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await installJsonlSessionPersistence(ctx, { root, compression: "none" }); await ctx.plugin(AgentLoop, { agents: [] }).await();
  const runId = "trusted-parent-manipulation-run";
  let result = completion(runId);
  const model = new OfflineSupervisor(runId, () => result);
  ctx.llm.registerAdapter(["offline-unit-fixture"], model);
  new ClawSpineDshRuntime(ctx, { modelRoles: [{ role: "vision", provider: "offline-unit-fixture",
    model: "fake-supervisor-no-live-VLA", requiredModalities: ["text", "image"] }] });
  const runtime = ctx.get("clawspineDsh") as ClawSpineDshRuntime;
  const receipts = new Map<string, ManipulationExecutionReceipt>();
  ctx.provide("clawspineManipulationReceipts", { get: (id: string) => receipts.get(id) });
  let actionCalls = 0, stopped = false;
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  for (const name of ["read_camera", "read_depth", "read_pose", "read_manipulation_state", "execute_manipulation"]) {
    const actuate = name === "execute_manipulation";
    runtime.registerTool({ name, description: "Unit-only fake Core backend; never actual VLA evidence.",
      parameters: actuate ? { type: "object", properties: { objective: { type: "string" } }, required: ["objective"], additionalProperties: false }
        : { type: "object", properties: {}, additionalProperties: false },
      isConcurrencySafe: () => !actuate,
      output: { schema: {}, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
      async execute(_args, exec) {
        if (!actuate) return { state: "unit-only" };
        actionCalls++;
        const parentRunId = runtime.supervisor.get("test-g1", "hr-manipulation")?.activeRunId;
        expect(parentRunId).toBe(runId);
        result = { ...completion(parentRunId), physicalInvocationId: String(exec.callId), episodeId: "unit-core-episode" };
        markStarted();
        if (pendingBackend) {
          await new Promise<never>((_resolve, reject) => {
            const abort = () => { stopped = true; reject(exec.signal.reason); };
            if (exec.signal.aborted) abort(); else exec.signal.addEventListener("abort", abort, { once: true });
          });
        }
        exec.signal.throwIfAborted();
        stopped = true;
        receipts.set(runId, executionReceipt(result));
        return result;
      },
    }, { name, classification: actuate ? "actuate" : "read", exclusiveResources: actuate ? ["chassis", "arms", "hands"] : [] });
  }
  const disposePlugin = apply(ctx);
  await runtime.supervisor.open({ robotId: "test-g1", pluginId: "hr-manipulation", mode: "create" });
  return { ctx, runtime, model, runId, started, receipts,
    get actionCalls() { return actionCalls; }, get stopped() { return stopped; },
    dispatch(toolName = "manipulation_goal") {
      return runtime.supervisor.dispatch("test-g1", "hr-manipulation", {
        robotId: "test-g1", commandId: `command-${toolName}`, runId: toolName === "manipulation_goal" ? runId : "wrong-entry-run",
        principal: { id: "unit-mission", kind: "service", roles: ["mission"] }, toolName,
        args: { objective: "unit-only place apple" }, deadlineMs: Date.now() + 5_000,
        sourceAgentId: "mission-agent", sourceSessionId: "unit-mission-session", priorityTier: "high-reflex",
      });
    },
    async dispose() { await runtime.supervisor.dispose(); await disposePlugin(); await ctx.fiber.dispose(); rmSync(root, { recursive: true, force: true }); },
  };
}

describe("native Session manipulation loop with offline fake Core", () => {
  it("dispatches the virtual goal and commits only the trusted test receipt in native v4 events", async () => {
    const h = await harness();
    try {
      await expect(h.dispatch("read_pose")).resolves.toMatchObject({ status: "rejected", errorCode: "POLICY_REJECTED" });
      const outcome = await h.dispatch();
      expect(outcome).toMatchObject({ status: "succeeded", canonicalJson: { runId: h.runId, status: "completed",
        policy: { executionMode: "test", provider: "offline-unit-fixture" } } });
      expect(h.actionCalls).toBe(1);
      expect(h.stopped).toBe(true);
      expect(h.model.visibleTools.flat()).not.toContain("manipulation_goal");
      const agent = h.ctx.agents.get(stableAgentSessionId("test-g1", "hr-manipulation"))!;
      expect(agent.session.header.version).toBe(4);
      const events = agent.session.snapshotEvents();
      expect(events.filter((event) => event.type === "tool/call").map((event) => event.data.name))
        .toEqual(["execute_manipulation", "manipulation_complete"]);
      expect(events.filter((event) => event.type === "tool/result").at(-1)?.data.meta)
        .toMatchObject({ kind: "clawspine.terminal-result.v1", correlationId: h.runId,
          parameters: { policy: { executionMode: "test" } } });
      await h.ctx.sessions.flush(agent.session);
      const handle = await h.ctx.sessionPersistence.open(agent.session.id, "read");
      try { expect((await handle.read()).events.length).toBe(events.length); } finally { await handle.close(); }
      agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text: "Status only." }] }));
      await agent.whenIdle();
      expect(h.actionCalls).toBe(1);
      const advisoryResults = agent.session.snapshotEvents().slice(events.length)
        .filter((event) => event.type === "tool/result")
        .map((event) => event.data.message);
      expect(advisoryResults).toContainEqual(expect.objectContaining({ role: "tool", isError: true }));
    } finally { await h.dispose(); }
  });

  it("native Web Stop cancels the complete backend episode and never commits completed evidence", async () => {
    const h = await harness(true);
    try {
      const pending = h.dispatch();
      await h.started;
      h.ctx.agents.get(stableAgentSessionId("test-g1", "hr-manipulation"))!.cancel({ kind: "user" });
      await expect(pending).resolves.toMatchObject({ status: "aborted", errorCode: "CANCELLED" });
      expect(h.stopped).toBe(true);
      expect(h.actionCalls).toBe(1);
      expect(h.receipts.size).toBe(0);
      const events = h.ctx.agents.get(stableAgentSessionId("test-g1", "hr-manipulation"))!.session.snapshotEvents();
      expect(events.filter((event) => event.type === "tool/result" && event.data.meta !== undefined)).toEqual([]);
    } finally { await h.dispose(); }
  });
});
