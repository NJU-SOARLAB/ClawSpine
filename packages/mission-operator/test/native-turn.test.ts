import { describe, expect, it, vi } from "vitest";
import ClawSpineDshRuntime, { type ClawSpineMissionSubmission, type ClawSpineMissionSubmissionResult } from "@clawspine/dsh-runtime";
import { createUserMessage } from "@clawspine/dsh-runtime/compat";
import { AgentLoop, AgentRegistry, CallId, Context, LlmAdapter, LlmRuntime,
  SessionProjectionRegistry, SessionStore, SystemPrompt, NativeToolExecutor, ToolRuntime,
  type GenerateOptions, type StreamChunk } from "@clawspine/dsh-runtime/compat/agent-loop";
import { apply, type PluginContext } from "../src/index.js";

function rawCallChunks(number: number, args: string): StreamChunk[] {
  const id = CallId(`offline-operator-${number}`);
  return [{ type: "block-start", index: 0, blockType: "tool-call" },
    { type: "tool-call-delta", index: 0, id, name: "submit_mission", argumentsDelta: args },
    { type: "block-end", index: 0, block: { type: "tool-call", id, name: "submit_mission", arguments: args } },
    { type: "finish", reason: { kind: "tool-calls" } }];
}
function callChunks(number: number, objective: string): StreamChunk[] {
  return rawCallChunks(number, JSON.stringify({ objective }));
}
function textChunks(text: string): StreamChunk[] {
  return [{ type: "block-start", index: 0, blockType: "text" }, { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } }, { type: "finish", reason: { kind: "stop" } }];
}

/** Explicit OFFLINE adapter; real native scheduling/tool/Session behavior only. */
class OutcomeModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = [];
  readonly reports: string[] = [];
  constructor(readonly duplicate = false, readonly invalidArguments?: string) { super(); }
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, inputModalities: ["text"] as const };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    options.signal?.throwIfAborted();
    this.requests.push(options);
    const request = this.requests.length;
    if (this.invalidArguments !== undefined && request === 1) {
      yield* rawCallChunks(request, this.invalidArguments); return;
    }
    const call = request - (this.invalidArguments === undefined ? 0 : 1);
    const script = this.duplicate ? ["first", "duplicate", "report", "second", "report"] : ["first", "report", "second", "report"];
    const action = script[call - 1];
    if (action !== "report") {
      if (!action) throw new Error("Offline regression exceeded its finite model script");
      yield* callChunks(request, action === "duplicate" ? "forbidden duplicate" : `${action} fresh objective`);
      return;
    }
    // Read the actual model-facing native tool result; never inject assistant
    // Session events or pretend the fake domain service is physical execution.
    const blocks = options.messages.filter(message => message.role === "tool");
    const last = blocks.at(-1);
    if (!last) throw new Error("Native loop did not deliver its tool result to the model");
    const resultText = last.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    let outcome: { missionRunId?: string; status?: string } | undefined;
    try { outcome = JSON.parse(resultText); } catch { /* Native thrown/guard failure text. */ }
    const report = `OFFLINE model report: ${outcome?.missionRunId ?? "tool-error"} / ${outcome?.status ?? "failed"}`;
    this.reports.push(report);
    yield* textChunks(report);
  }
}

function domainResult(request: ClawSpineMissionSubmission, fail: boolean): ClawSpineMissionSubmissionResult {
  const state = fail ? "failed" as const : "completed" as const;
  const common = { commandId: request.commandId, runId: request.runId, robotId: request.robotId,
    toolName: "read_mission_state", mediaRefs: [], startedAtMs: 1000, completedAtMs: 2000, durationMs: 1000, finalResources: [] };
  return { execution: fail ? { ...common, status: "failed", errorCode: "EXECUTION_ERROR", reason: "offline structured domain failure" }
    : { ...common, status: "succeeded", canonicalJson: { missionRunId: request.runId, state, summary: "offline domain fixture" } },
  mission: { robotId: request.robotId, missionRunId: request.runId, state, summary: "offline domain fixture",
    payload: request.args, revision: 2, createdAtMs: 1000, updatedAtMs: 2000, terminalAtMs: 2000 } };
}

async function harness(options: { firstOutcome?: "success" | "structured-failure" | "rejected" | "throw"; timeoutWrapper: boolean; duplicate?: boolean; pendingFirst?: boolean; invalidArguments?: string }) {
  const ctx = new Context();
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); await ctx.plugin(AgentRegistry).await(); new LlmRuntime(ctx);
  new SystemPrompt(ctx, { personaPrefix: "Workspace: {{cwd}}" }); new ToolRuntime(ctx); ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await ctx.plugin(AgentLoop, { agents: [] }).await();
  const model = new OutcomeModel(options.duplicate, options.invalidArguments);
  ctx.llm.registerAdapter(["offline-operator-regression"], model);
  const originalSignals = new Set<AbortSignal>();
  ctx.tools.guard((execution) => { if (execution.name === "submit_mission") originalSignals.add(execution.signal); return undefined; });
  if (options.timeoutWrapper) ctx.on("tools/execute", async (execution, next) => {
    const original = execution.signal;
    execution.signal = AbortSignal.timeout(1500);
    try { return await next(); } finally { execution.signal = original; }
  });
  const requests: ClawSpineMissionSubmission[] = [], bodySignals: AbortSignal[] = [];
  const settled: string[] = [];
  ctx.on("tools/result", (execution) => { if (execution.name === "submit_mission") settled.push(String(execution.callId)); });
  const runtime = new ClawSpineDshRuntime(ctx, { modelRoles: [{ role: "reasoning", provider: "offline-operator-regression", model: "offline-model" }] });
  ctx.provide("clawspineDomainTools", {
    handlesEvent: () => false, targetForEvent: () => undefined, dispatchRobotEvent: async (_robot, event) => event,
    submitMission: async (request, signal) => {
      requests.push(request); if (signal) bodySignals.push(signal);
      if (requests.length === 1 && options.pendingFirst) {
        await new Promise<void>((_resolve, reject) => {
          const abort = (): void => reject(signal?.reason ?? new Error("offline native cancellation"));
          if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
        });
      }
      if (requests.length === 1 && options.firstOutcome === "throw") throw new Error("offline thrown domain failure");
      if (requests.length === 1 && options.firstOutcome === "rejected") {
        const result = domainResult(request, true);
        return { ...result, execution: { ...result.execution, status: "rejected", errorCode: "POLICY_REJECTED", reason: "offline domain rejection" } };
      }
      return domainResult(request, requests.length === 1 && options.firstOutcome === "structured-failure");
    },
  });
  const disposePlugin = apply(ctx as unknown as PluginContext, { maxMissionDurationMs: 5000 });
  const view = await runtime.supervisor.open({ robotId: "offline-operator-robot", pluginId: "mission-operator", mode: "create" });
  const agent = ctx.agents.get(view.sessionId)!;
  return { ctx, runtime, model, requests, bodySignals, originalSignals, settled, agent,
    async prompt(text: string) { agent.followup(createUserMessage({ source: { kind: "user" }, content: [{ type: "text", text }] })); await agent.whenIdle(); },
    async dispose() { await disposePlugin(); await runtime.supervisor.dispose(); await ctx.fiber.dispose(); } };
}

describe("native Operator same-turn outcome lifecycle", () => {
  it.each([
    { invalidArguments: '{"objective":', timeoutWrapper: false },
    { invalidArguments: '{"objective":', timeoutWrapper: true },
    { invalidArguments: '', timeoutWrapper: false },
    { invalidArguments: JSON.stringify({ objective: "first fresh objective", context: "wrong type" }), timeoutWrapper: true },
    { invalidArguments: JSON.stringify({ objective: "first fresh objective", runId: "model-authored" }), timeoutWrapper: true },
  ])("corrects only a rejected schema before one actual submission ($invalidArguments; wrapper=$timeoutWrapper)", async (options) => {
    const value = await harness({ ...options, duplicate: true });
    try {
      await value.prompt("Start the first fresh objective.");
      expect(value.requests).toHaveLength(1);
      expect(value.requests[0]!.args.objective).toBe("first fresh objective");
      const results = value.agent.session.snapshotEvents().filter(event => event.type === "tool/result");
      expect(results).toHaveLength(3);
      expect(JSON.stringify(results[0])).toContain("Error: MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA:");
      expect(results[0]!.data).not.toHaveProperty("meta");
      expect(results[0]!.data).not.toHaveProperty("error");
      expect(JSON.stringify(results[1])).toContain(value.requests[0]!.runId);
      expect(JSON.stringify(results[2])).toContain("MISSION_SUBMISSION_ALREADY_CLAIMED");
      expect(value.model.reports).toHaveLength(1);
      await value.prompt("Start the second fresh objective.");
      expect(value.requests).toHaveLength(2);
    } finally { await value.dispose(); }
  });

  it.each(["structured-failure", "rejected", "throw"] as const)("cannot turn a valid %s into another submission after a schema correction", async (firstOutcome) => {
    const value = await harness({ firstOutcome, timeoutWrapper: true, duplicate: true, invalidArguments: '{"objective":' });
    try {
      await value.prompt("Start the first fresh objective.");
      expect(value.requests).toHaveLength(1);
      const results = value.agent.session.snapshotEvents().filter(event => event.type === "tool/result");
      expect(JSON.stringify(results.at(-1))).toContain("MISSION_SUBMISSION_ALREADY_CLAIMED");
    } finally { await value.dispose(); }
  });
  it.each([
    { firstOutcome: "success", timeoutWrapper: false }, { firstOutcome: "success", timeoutWrapper: true },
    { firstOutcome: "structured-failure", timeoutWrapper: false }, { firstOutcome: "structured-failure", timeoutWrapper: true },
    { firstOutcome: "throw", timeoutWrapper: false }, { firstOutcome: "throw", timeoutWrapper: true },
  ] as const)("reports $firstOutcome within its native turn, then accepts a fresh next objective (timeout wrapper=$timeoutWrapper)", async (options) => {
    const value = await harness(options);
    try {
      await value.prompt("Start the first fresh objective.");
      expect(value.requests).toHaveLength(1);
      expect(value.model.requests).toHaveLength(2);
      const firstEvents = value.agent.session.snapshotEvents();
      const firstEnd = firstEvents.find((event) => event.type === "turn/end" && event.data.turn === 1)!;
      const firstResult = firstEvents.find((event) => event.type === "tool/result")!;
      const firstReply = firstEvents.find((event) => event.type === "assistant/message"
        && event.data.message.content.some((block) => block.type === "text" && block.text.startsWith("OFFLINE model report:")))!;
      expect(firstReply.type === "assistant/message" && firstReply.data.turn).toBe(1);
      expect(firstReply.seq).toBeGreaterThan(firstResult.seq);
      expect(firstReply.seq).toBeLessThan(firstEnd.seq);
      expect(value.settled).toHaveLength(1);
      await value.prompt("Start the second fresh objective; this is new authorization, not a retry.");
      expect(value.requests).toHaveLength(2);
      expect(value.requests.map((request) => request.args.objective)).toEqual(["first fresh objective", "second fresh objective"]);
      expect(value.requests[0]!.runId).not.toBe(value.requests[1]!.runId);
      expect(value.model.requests).toHaveLength(4);
      const finalEvents = value.agent.session.snapshotEvents();
      const secondEnd = finalEvents.find((event) => event.type === "turn/end" && event.data.turn === 2)!;
      const secondReply = finalEvents.filter((event) => event.type === "assistant/message"
        && event.data.message.content.some((block) => block.type === "text" && block.text.includes(value.requests[1]!.runId))).at(-1)!;
      expect(secondReply.type === "assistant/message" && secondReply.data.turn).toBe(2);
      expect(secondReply.seq).toBeLessThan(secondEnd.seq);
      for (const signal of value.bodySignals) expect(value.originalSignals.has(signal)).toBe(!options.timeoutWrapper);
    } finally { await value.dispose(); }
  });

  it.each([false, true])("rejects another submit after token cleanup but permits next native turn (timeout wrapper=%s)", async (timeoutWrapper) => {
    const value = await harness({ timeoutWrapper, duplicate: true });
    try {
      await value.prompt("Execute one objective only.");
      expect(value.requests).toHaveLength(1);
      expect(value.model.requests).toHaveLength(3);
      const first = value.agent.session.snapshotEvents();
      const rejection = first.filter((event) => event.type === "tool/result").at(-1)!;
      expect(JSON.stringify(rejection)).toContain("MISSION_SUBMISSION_ALREADY_CLAIMED");
      const reply = first.filter((event) => event.type === "assistant/message").at(-1)!;
      expect(reply.seq).toBeGreaterThan(rejection.seq);
      await value.prompt("Now execute a new objective.");
      expect(value.requests).toHaveLength(2);
      expect(value.model.requests).toHaveLength(5);
      expect(value.requests[1]!.args.objective).toBe("second fresh objective");
    } finally { await value.dispose(); }
  });

  it.each([false, true])("native Stop still aborts and quiesces the pending domain tool (timeout wrapper=%s)", async (timeoutWrapper) => {
    const value = await harness({ timeoutWrapper, pendingFirst: true });
    try {
      const pending = value.prompt("Execute one cancellable offline objective.");
      await vi.waitFor(() => expect(value.requests).toHaveLength(1));
      value.agent.cancel({ kind: "user" });
      await pending;
      expect(value.bodySignals[0]?.aborted).toBe(true);
      expect(value.model.requests).toHaveLength(1);
      const events = value.agent.session.snapshotEvents();
      expect(events.filter((event) => event.type === "turn/end")).toHaveLength(1);
      expect(events.some((event) => event.type === "tool/result"
        && event.data.message.isError !== true)).toBe(false);
      expect(value.model.reports).toEqual([]);
    } finally { await value.dispose(); }
  });
});
