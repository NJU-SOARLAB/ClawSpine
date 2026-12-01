import type { ExecutionResult, MissionRecord } from "@clawspine/core";
import {
  stableAgentSessionId,
  type ClawSpineDomainToolsPort,
  type ClawSpineMissionSubmission,
  type ClawSpineMissionSubmissionResult,
} from "@clawspine/dsh-runtime";
import type { ToolDefinition, ToolRunContext } from "@clawspine/dsh-runtime/compat";
import { describe, expect, it, vi } from "vitest";
import {
  apply,
  createSubmitMissionTool,
  missionOperatorAgent,
  type PluginContext,
} from "../src/index.js";

const ROBOT_ID = "g1-production";
const SESSION_ID = stableAgentSessionId(ROBOT_ID, "mission-operator");
const RUN_ID = "11111111-1111-4111-8111-111111111111";
const COMMAND_ID = "22222222-2222-4222-8222-222222222222";
const NEXT_RUN_ID = "33333333-3333-4333-8333-333333333333";
const NEXT_COMMAND_ID = "44444444-4444-4444-8444-444444444444";

describe("mission-operator", () => {
  it.each([undefined, null, [], '{"objective":', {}, { objective: " " }, { objective: "x".repeat(4097) },
    { objective: "bad\u0000text" }, { objective: "valid", context: "not an object" },
    { objective: "valid", commandId: "forbidden" }])("schema rejection has zero UUID/domain effects and does not consume the turn (%j)", async (input) => {
    const submitMission = vi.fn(async (request: ClawSpineMissionSubmission) => ({
      execution: succeeded(request.runId, request.commandId), mission: mission(request.runId),
    }));
    const uuids = [RUN_ID, COMMAND_ID][Symbol.iterator]();
    const newUuid = vi.fn(() => uuids.next().value!);
    const tool = createSubmitMissionTool(fakeContext({ submitMission }), {
      maxMissionDurationMs: 20_000, now: () => 1_000, newUuid,
    });
    const signal = new AbortController().signal;
    await expect(tool.execute(input, execution(signal, "bad-format")))
      .rejects.toThrow(/^MISSION_SUBMISSION_PRE_DISPATCH_SCHEMA:/);
    expect(newUuid).not.toHaveBeenCalled();
    expect(submitMission).not.toHaveBeenCalled();
    await tool.execute({ objective: "corrected format" }, execution(signal, "corrected"));
    expect(newUuid).toHaveBeenCalledTimes(2);
    expect(submitMission).toHaveBeenCalledOnce();
    await expect(tool.execute({ objective: "forbidden second" }, execution(signal, "second")))
      .rejects.toThrow(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
  });

  it("is a separate operator ingress with one non-physical tool", () => {
    expect(missionOperatorAgent).toMatchObject({
      id: "mission-operator",
      displayName: "Mission Operator",
      interactionMode: "event-driven",
      priorityTier: "operator",
      webInteraction: "operator",
      toolAllowlist: ["submit_mission"],
    });
    expect(missionOperatorAgent).not.toHaveProperty("terminalResult");
  });

  it("derives authority fields on the host and dispatches a durable typed Mission", async () => {
    const signal = new AbortController().signal;
    const concludeTurn = vi.fn();
    const submitMission = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>(async () => ({
      execution: succeeded(RUN_ID, COMMAND_ID),
      mission: mission(RUN_ID),
    }));
    const ctx = fakeContext({ submitMission });
    const uuids = [RUN_ID, COMMAND_ID][Symbol.iterator]();
    const tool = createSubmitMissionTool(ctx, {
      maxMissionDurationMs: 20_000,
      now: () => 1_000,
      newUuid: () => uuids.next().value!,
    });

    const result = await tool.execute({
      objective: "walk to the charging dock",
      context: { floor: 2 },
    }, execution(signal, "call-1", concludeTurn));

    expect(submitMission).toHaveBeenCalledOnce();
    const [request, forwardedSignal] = submitMission.mock.calls[0]!;
    expect(forwardedSignal).toBe(signal);
    expect(request).toEqual({
      robotId: ROBOT_ID,
      commandId: COMMAND_ID,
      runId: RUN_ID,
      args: { objective: "walk to the charging dock", context: { floor: 2 } },
      deadlineMs: 21_000,
      principal: {
        id: `dsh:mission-operator:${ROBOT_ID}`,
        kind: "agent",
        roles: [
          "clawspine:agent",
          "clawspine:operator-ingress",
          "plugin:mission-operator",
        ],
        attributes: { sessionId: String(SESSION_ID) },
      },
      sourceAgentId: "mission-operator",
      sourceSessionId: String(SESSION_ID),
      expectedRevision: 0,
    });
    expect(result).toEqual({
      commandId: COMMAND_ID,
      missionRunId: RUN_ID,
      status: "succeeded",
      outcome: { missionRunId: RUN_ID, state: "completed", summary: "done" },
      mission: expect.objectContaining({ missionRunId: RUN_ID, state: "completed" }),
      replayed: false,
    });
    expect(concludeTurn).not.toHaveBeenCalled();
    expect((tool.parameters.properties as Record<string, unknown>)).not.toHaveProperty("missionRunId");
  });

  it("rejects all model-authored authority and cannot replay an old Mission run ID", async () => {
    const submitMission = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>(async (request) => ({
      execution: succeeded(request.runId, request.commandId),
      mission: mission(request.runId),
    }));
    const uuids = [RUN_ID, COMMAND_ID, NEXT_RUN_ID, NEXT_COMMAND_ID][Symbol.iterator]();
    const tool = createSubmitMissionTool(fakeContext({ submitMission }), {
      maxMissionDurationMs: 20_000,
      now: () => 1_000,
      newUuid: () => uuids.next().value!,
    });

    await tool.execute({ objective: "first mission" }, execution(undefined, "first"));
    await expect(tool.execute({
      objective: "replay first mission",
      missionRunId: RUN_ID,
      robotId: "attacker-robot",
      commandId: "attacker-command",
      deadlineMs: 9_999_999,
      principal: { id: "attacker" },
      sessionId: "attacker-session",
    }, execution(undefined, "replay"))).rejects.toThrow(/forbidden host-owned fields/);
    await tool.execute({ objective: "second mission" }, execution(undefined, "second"));

    expect(submitMission).toHaveBeenCalledTimes(2);
    expect(submitMission.mock.calls.map(([request]) => request.runId)).toEqual([
      RUN_ID,
      NEXT_RUN_ID,
    ]);
    expect(submitMission.mock.calls[1]![0]).toMatchObject({
      commandId: NEXT_COMMAND_ID,
      robotId: ROBOT_ID,
      sourceSessionId: String(SESSION_ID),
    });
  });

  it("allows only one submit_mission dispatch for one native turn signal", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const submitMission = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>(async (request) => {
      await pending;
      return {
        execution: succeeded(request.runId, request.commandId),
        mission: mission(request.runId),
      };
    });
    const uuids = [RUN_ID, COMMAND_ID][Symbol.iterator]();
    const tool = createSubmitMissionTool(fakeContext({ submitMission }), {
      maxMissionDurationMs: 20_000,
      now: () => 1_000,
      newUuid: () => uuids.next().value!,
    });
    const turnSignal = new AbortController().signal;
    const firstConclude = vi.fn();
    const secondConclude = vi.fn();

    const first = tool.execute(
      { objective: "single durable mission" },
      execution(turnSignal, "first-call", firstConclude),
    );
    await vi.waitFor(() => expect(submitMission).toHaveBeenCalledOnce());
    await expect(tool.execute(
      { objective: "forbidden sibling mission" },
      execution(turnSignal, "second-call", secondConclude),
    )).rejects.toThrow(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
    release();
    await expect(first).resolves.toMatchObject({ missionRunId: RUN_ID, status: "succeeded" });

    expect(submitMission).toHaveBeenCalledOnce();
    expect(firstConclude).not.toHaveBeenCalled();
    expect(secondConclude).not.toHaveBeenCalled();
  });

  it("claims the original DSH signal in the registered monotonic Tool Guard", async () => {
    const submitMission = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>(async (request) => ({
      execution: succeeded(request.runId, request.commandId),
      mission: mission(request.runId),
    }));
    const ctx = fakeContext({ submitMission });
    let tool: ToolDefinition | undefined;
    let guard: Parameters<PluginContext["tools"]["guard"]>[0] | undefined;
    ctx.tools.register = vi.fn((candidate) => {
      tool = candidate;
      return () => undefined;
    });
    ctx.tools.guard = vi.fn((candidate) => {
      guard = candidate;
      return () => undefined;
    });
    const dispose = apply(ctx, { maxMissionDurationMs: 20_000 });
    const signal = new AbortController().signal;
    const first = { ...execution(signal, "guard-first"), arguments: { objective: "guarded mission" } };
    const sibling = { ...execution(signal, "guard-sibling"), arguments: { objective: "forbidden sibling" } };
    if (tool === undefined || guard === undefined) throw new Error("plugin registrations missing");

    expect(guard(first)).toBeUndefined();
    await expect(tool.execute({ objective: "guarded mission" }, first))
      .resolves.toMatchObject({ status: "succeeded" });
    expect(guard(sibling)).toMatch(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
    expect(submitMission).toHaveBeenCalledOnce();

    await dispose();
  });

  it.each([false, true])("cannot replay the original token/signal after result cleanup (body entered=%s)", async (bodyEntered) => {
    const submitMission = vi.fn(async (request: ClawSpineMissionSubmission) => ({
      execution: succeeded(request.runId, request.commandId), mission: mission(request.runId),
    }));
    const ctx = fakeContext({ submitMission });
    let tool: ToolDefinition | undefined;
    let guard: Parameters<PluginContext["tools"]["guard"]>[0] | undefined;
    let resultListener: Parameters<PluginContext["on"]>[1] | undefined;
    ctx.tools.register = vi.fn(candidate => { tool = candidate; return () => undefined; });
    ctx.tools.guard = vi.fn(candidate => { guard = candidate; return () => undefined; });
    ctx.on = vi.fn((_name, listener) => { resultListener = listener; return () => undefined; });
    const dispose = apply(ctx, { maxMissionDurationMs: 20_000 });
    try {
      if (!tool || !guard || !resultListener) throw new Error("plugin registrations missing");
      const signal = new AbortController().signal;
      const first = { ...execution(signal, "original-token"), arguments: { objective: "one objective" } };
      expect(guard(first)).toBeUndefined();
      const fused = { ...first, signal: AbortSignal.any([signal, new AbortController().signal]) };
      // A valid attempt also consumes the allowance if an around wrapper
      // rejects before the body, then the native runtime emits tools/result.
      if (bodyEntered) await tool.execute(first.arguments, fused);
      resultListener(first);
      expect(guard(first)).toMatch(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
      await expect(tool.execute(first.arguments, first)).rejects.toThrow(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
      if (bodyEntered) {
        expect(guard(fused)).toMatch(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
        await expect(tool.execute(first.arguments, fused)).rejects.toThrow(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
      }
      expect(submitMission).toHaveBeenCalledTimes(bodyEntered ? 1 : 0);
      const fresh = { ...execution(new AbortController().signal, "fresh-next-turn"), arguments: { objective: "new user objective" } };
      expect(guard(fresh)).toBeUndefined();
      await tool.execute(fresh.arguments, fresh);
      expect(submitMission).toHaveBeenCalledTimes(bodyEntered ? 2 : 1);
    } finally { await dispose(); }
  });

  it("forwards cancellation, reaches quiescence, and does not conclude a failed tool result", async () => {
    let forwardedSignal: AbortSignal | undefined;
    const settled = vi.fn();
    const submitMission = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>((_request, signal) => {
      forwardedSignal = signal;
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          settled();
          reject(signal.reason);
        }, { once: true });
      });
    });
    const uuids = [RUN_ID, COMMAND_ID][Symbol.iterator]();
    const tool = createSubmitMissionTool(fakeContext({ submitMission }), {
      maxMissionDurationMs: 20_000,
      now: () => 1_000,
      newUuid: () => uuids.next().value!,
    });
    const controller = new AbortController();
    const concludeTurn = vi.fn();
    const result = tool.execute(
      { objective: "cancel this mission" },
      execution(controller.signal, "cancel-call", concludeTurn),
    );
    await vi.waitFor(() => expect(submitMission).toHaveBeenCalledOnce());

    const reason = new Error("operator cancelled");
    controller.abort(reason);
    await expect(result).rejects.toBe(reason);
    expect(forwardedSignal).toBe(controller.signal);
    expect(settled).toHaveBeenCalledOnce();
    expect(concludeTurn).not.toHaveBeenCalled();
    await expect(tool.execute({ objective: "cannot retry cancelled mission" },
      execution(controller.signal, "after-cancellation"))).rejects.toThrow(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
    await expect(tool.execute({}, execution(controller.signal, "invalid-after-cancellation")))
      .rejects.toThrow(/MISSION_SUBMISSION_ALREADY_CLAIMED/);
    expect(submitMission).toHaveBeenCalledOnce();
  });

  it("returns a structured domain failure for the same-turn model reply but rejects a durable replay", async () => {
    const structuredFailure = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>(async (request) => ({
      execution: failed(request.runId, request.commandId),
      mission: { ...mission(request.runId), state: "failed", summary: "navigation blocked" },
    }));
    const failureUuids = [RUN_ID, COMMAND_ID][Symbol.iterator]();
    const failureTool = createSubmitMissionTool(fakeContext({ submitMission: structuredFailure }), {
      maxMissionDurationMs: 20_000,
      now: () => 1_000,
      newUuid: () => failureUuids.next().value!,
    });
    const concludeFailure = vi.fn();

    await expect(failureTool.execute(
      { objective: "blocked mission" },
      execution(undefined, "failed-call", concludeFailure),
    )).resolves.toMatchObject({
      missionRunId: RUN_ID,
      status: "failed",
      outcome: { errorCode: "EXECUTION_ERROR", reason: "navigation blocked" },
    });
    expect(concludeFailure).not.toHaveBeenCalled();

    const replay = vi.fn<(
      request: ClawSpineMissionSubmission,
      signal?: AbortSignal,
    ) => Promise<ClawSpineMissionSubmissionResult>>(async (request) => ({
      execution: succeeded(request.runId, request.commandId),
      mission: mission(request.runId),
      replayed: true,
    }));
    const replayUuids = [NEXT_RUN_ID, NEXT_COMMAND_ID][Symbol.iterator]();
    const replayTool = createSubmitMissionTool(fakeContext({ submitMission: replay }), {
      maxMissionDurationMs: 20_000,
      now: () => 1_000,
      newUuid: () => replayUuids.next().value!,
    });
    const concludeReplay = vi.fn();
    await expect(replayTool.execute(
      { objective: "must be fresh" },
      execution(undefined, "collision-call", concludeReplay),
    )).rejects.toThrow(/MISSION_RUN_ID_COLLISION/);
    expect(concludeReplay).not.toHaveBeenCalled();
  });

  it("fails closed for an unbound Agent or event-only domain provider", async () => {
    const eventOnly = fakeContext({ submitMission: undefined });
    expect(() => createSubmitMissionTool(eventOnly, { maxMissionDurationMs: 10_000 }))
      .toThrow(/MISSION_INGRESS_UNAVAILABLE/);

    const submitMission = vi.fn();
    const ctx = fakeContext({ submitMission, active: false });
    const tool = createSubmitMissionTool(ctx, {
      maxMissionDurationMs: 10_000,
      newUuid: () => RUN_ID,
    });
    await expect(tool.execute({ objective: "move" }, execution()))
      .rejects.toThrow(/MISSION_OPERATOR_SCOPE_REQUIRED/);
    expect(submitMission).not.toHaveBeenCalled();
  });

  it("registers and unloads the Agent and tool as one Cordis plugin lifecycle", async () => {
    const disposeAgent = vi.fn(async () => undefined);
    const disposeTool = vi.fn();
    const disposeGuard = vi.fn();
    const disposeResult = vi.fn();
    let registeredTool: ToolDefinition | undefined;
    const ctx = fakeContext({ submitMission: vi.fn() });
    ctx.clawspineDsh.registerAgentPlugin = vi.fn(() => disposeAgent) as never;
    ctx.tools.register = vi.fn((definition: ToolDefinition) => {
      registeredTool = definition;
      return disposeTool;
    });
    ctx.tools.guard = vi.fn(() => disposeGuard);
    ctx.on = vi.fn(() => disposeResult);

    const dispose = apply(ctx, { maxMissionDurationMs: 45_000 });
    expect(registeredTool?.name).toBe("submit_mission");
    expect(ctx.clawspineDsh.registerAgentPlugin).toHaveBeenCalledWith(missionOperatorAgent);

    await dispose();
    expect(disposeAgent).toHaveBeenCalledOnce();
    expect(disposeTool).toHaveBeenCalledOnce();
    expect(disposeGuard).toHaveBeenCalledOnce();
    expect(disposeResult).toHaveBeenCalledOnce();
  });
});

function fakeContext(options: Readonly<{
  submitMission: ClawSpineDomainToolsPort["submitMission"];
  active?: boolean;
}>): PluginContext {
  const domain: ClawSpineDomainToolsPort = {
    handlesEvent: () => false,
    targetForEvent: () => undefined,
    dispatchRobotEvent: async (_robotId, event) => event,
    ...(options.submitMission === undefined ? {} : { submitMission: options.submitMission }),
  };
  return {
    clawspineDsh: {
      supervisor: {
        list: () => options.active === false ? [] : [{
          robotId: ROBOT_ID,
          pluginId: "mission-operator",
          sessionId: SESSION_ID,
          status: "idle",
        }],
      },
      registerAgentPlugin: vi.fn(() => async () => undefined),
    } as unknown as PluginContext["clawspineDsh"],
    clawspineDomainTools: domain,
    tools: {
      register: vi.fn(() => () => undefined),
      guard: vi.fn(() => () => undefined),
    },
    on: vi.fn(() => () => undefined),
  };
}

function execution(
  signal = new AbortController().signal,
  callId = "call-1",
  concludeTurn: () => void = vi.fn(),
): ToolRunContext {
  return {
    callId,
    rootCallId: `root-${callId}`,
    name: "submit_mission",
    arguments: {},
    token: Symbol(`mission-operator:${callId}`) as ToolRunContext["token"],
    signal,
    agent: { id: SESSION_ID } as ToolRunContext["agent"],
    deferContext() {},
    concludeTurn,
  } as unknown as ToolRunContext;
}

function succeeded(runId: string, commandId = COMMAND_ID): ExecutionResult {
  return {
    status: "succeeded",
    canonicalJson: { missionRunId: runId, state: "completed", summary: "done" },
    commandId,
    runId,
    robotId: ROBOT_ID,
    toolName: "read_mission_state",
    mediaRefs: [],
    startedAtMs: 1_000,
    completedAtMs: 2_000,
    durationMs: 1_000,
    finalResources: [],
  };
}

function failed(runId: string, commandId = COMMAND_ID): ExecutionResult {
  return {
    status: "failed",
    errorCode: "EXECUTION_ERROR",
    reason: "navigation blocked",
    commandId,
    runId,
    robotId: ROBOT_ID,
    toolName: "read_mission_state",
    mediaRefs: [],
    startedAtMs: 1_000,
    completedAtMs: 2_000,
    durationMs: 1_000,
    finalResources: [],
  };
}

function mission(runId: string): MissionRecord {
  return {
    robotId: ROBOT_ID,
    missionRunId: runId,
    state: "completed",
    summary: "done",
    payload: { objective: "walk to the charging dock" },
    revision: 2,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    terminalAtMs: 2_000,
  };
}
