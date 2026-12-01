import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BoundedEventQueue,
  SafetyStateMachine,
  ToolExecutionService,
  type JsonValue,
  type ToolHandler,
} from "../src/index.js";
import { descriptor, invocation } from "./helpers.js";

function activeSafety(): SafetyStateMachine {
  return new SafetyStateMachine({ initialState: "ACTIVE" });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ToolExecutionService", () => {
  it("rejects unsafe actuation before invoking the handler", async () => {
    const execute = vi.fn(async (): Promise<JsonValue> => ({ moved: true }));
    const service = new ToolExecutionService({
      safety: new SafetyStateMachine({ initialState: "BOOTING" }),
    });
    service.register({ descriptor: descriptor(), execute });

    await expect(service.execute(invocation("unsafe"))).resolves.toMatchObject({
      status: "rejected",
      errorCode: "UNSAFE_STATE",
      finalResources: [],
    });
    expect(execute).not.toHaveBeenCalled();
    expect(service.arbitrator.activeCount).toBe(0);
  });

  it("runs a command once and replays the same promise for duplicate commandId", async () => {
    let resolveExecution!: (value: JsonValue) => void;
    let reportStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });
    const execute = vi.fn(
      () =>
        new Promise<JsonValue>((resolve) => {
          reportStarted();
          resolveExecution = resolve;
        }),
    );
    const service = new ToolExecutionService({ safety: activeSafety() });
    service.register({ descriptor: descriptor(), execute });
    const command = invocation("idempotent", "move", "mission", { distance: 1 });

    const first = service.execute(command);
    const duplicate = service.execute(command);
    expect(duplicate).toBe(first);
    expect(execute).toHaveBeenCalledTimes(0);
    await started;
    expect(execute).toHaveBeenCalledTimes(1);

    const conflict = await service.execute({ ...command, args: { distance: 2 } });
    expect(conflict).toMatchObject({
      status: "rejected",
      errorCode: "COMMAND_ID_CONFLICT",
    });

    resolveExecution({ moved: true });
    await expect(first).resolves.toMatchObject({
      status: "succeeded",
      canonicalJson: { moved: true },
      commandId: "idempotent",
    });
    await expect(service.execute(command)).resolves.toMatchObject({ status: "succeeded" });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("keeps resources and the result pending until a cancelled handler settles", async () => {
    let settleHandler!: () => void;
    let reportStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      reportStarted = resolve;
    });
    let observedAbort = false;
    const execute: ToolHandler["execute"] = async (_args, context) =>
      new Promise<JsonValue>((resolve) => {
        reportStarted();
        settleHandler = () => resolve({ physicallyStopped: true });
        context.signal.addEventListener(
          "abort",
          () => {
            observedAbort = true;
          },
          { once: true },
        );
      });
    const service = new ToolExecutionService({ safety: activeSafety() });
    service.register({ descriptor: descriptor(), execute });

    const resultPromise = service.execute(invocation("cancel-me"));
    await started;
    expect(service.arbitrator.holder("base")).toBe("cancel-me");

    expect(service.cancel("cancel-me")).toBe(true);
    expect(observedAbort).toBe(true);
    expect(service.arbitrator.holder("base")).toBe("cancel-me");
    expect(service.arbitrator.activeCount).toBe(1);
    let resultSettled = false;
    void resultPromise.then(() => {
      resultSettled = true;
    });
    await Promise.resolve();
    expect(resultSettled).toBe(false);

    settleHandler();
    await expect(resultPromise).resolves.toMatchObject({
      status: "aborted",
      errorCode: "CANCELLED",
      finalResources: [],
    });
    expect(service.arbitrator.holder("base")).toBeUndefined();
    expect(service.arbitrator.activeCount).toBe(0);
  });

  it("does not start a preemptor until the old physical handler has drained", async () => {
    let settleMission!: () => void;
    let reportMissionStarted!: () => void;
    const missionStarted = new Promise<void>((resolve) => {
      reportMissionStarted = resolve;
    });
    let reportMissionAborted!: () => void;
    const missionAborted = new Promise<void>((resolve) => {
      reportMissionAborted = resolve;
    });
    let safetyStarted = false;
    const execute: ToolHandler["execute"] = async (_args, context) => {
      if (context.invocation.commandId === "mission") {
        reportMissionStarted();
        return new Promise<JsonValue>((resolve) => {
          settleMission = () => resolve({ physicallyStopped: true });
          context.signal.addEventListener(
            "abort",
            reportMissionAborted,
            { once: true },
          );
        });
      }
      safetyStarted = true;
      return { stopped: true };
    };
    const service = new ToolExecutionService({ safety: activeSafety() });
    service.register({ descriptor: descriptor(), execute });

    const mission = service.execute(invocation("mission", "move", "mission"));
    await missionStarted;
    const safety = service.execute(invocation("safety", "move", "safety"));
    await missionAborted;
    expect(safetyStarted).toBe(false);
    expect(service.arbitrator.holder("base")).toBe("mission");

    settleMission();

    await expect(mission).resolves.toMatchObject({
      status: "aborted",
      errorCode: "PREEMPTED",
      byCommandId: "safety",
    });
    await expect(safety).resolves.toMatchObject({
      status: "succeeded",
      canonicalJson: { stopped: true },
    });
    expect(service.arbitrator.activeCount).toBe(0);
  });

  it("enforces the descriptor deadline and releases its lease", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    const service = new ToolExecutionService({ safety: activeSafety() });
    service.register({
      descriptor: descriptor({ deadlineMs: 25 }),
      execute: async (_args, context) =>
        new Promise<JsonValue>((_resolve, reject) => {
          context.signal.addEventListener(
            "abort",
            () => reject(new Error("deadline observed and physical action stopped")),
            { once: true },
          );
        }),
    });

    const resultPromise = service.execute(invocation("timeout"));
    await vi.advanceTimersByTimeAsync(25);
    await expect(resultPromise).resolves.toMatchObject({
      status: "aborted",
      errorCode: "TIMEOUT",
      durationMs: 25,
    });
    expect(service.arbitrator.activeCount).toBe(0);
  });

  it("runs policy guards before resource acquisition", async () => {
    const execute = vi.fn(async (): Promise<JsonValue> => ({ moved: true }));
    const service = new ToolExecutionService({
      safety: activeSafety(),
      guards: [
        {
          name: "role-allowlist",
          evaluate: () => ({ allowed: false, reason: "principal lacks motion role" }),
        },
      ],
    });
    service.register({ descriptor: descriptor(), execute });

    await expect(service.execute(invocation("guarded"))).resolves.toMatchObject({
      status: "rejected",
      errorCode: "POLICY_REJECTED",
      reason: "principal lacks motion role",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(service.arbitrator.activeCount).toBe(0);
  });

  it("can cancel while an asynchronous policy guard is still pending", async () => {
    const service = new ToolExecutionService({
      safety: activeSafety(),
      guards: [
        {
          name: "remote-policy",
          evaluate: async () => new Promise(() => undefined),
        },
      ],
    });
    service.register({
      descriptor: descriptor(),
      execute: async () => ({ unreachable: true }),
    });

    const resultPromise = service.execute(invocation("pending-guard"));
    await Promise.resolve();
    expect(service.cancel("pending-guard")).toBe(true);
    await expect(resultPromise).resolves.toMatchObject({
      status: "aborted",
      errorCode: "CANCELLED",
    });
    expect(service.arbitrator.activeCount).toBe(0);
  });

  it("routes handler events through the bounded queue", async () => {
    const events = new BoundedEventQueue(1);
    const service = new ToolExecutionService({ safety: activeSafety(), eventQueue: events });
    service.register({
      descriptor: descriptor({ classification: "read", exclusiveResources: [] }),
      execute: async (_args, context) => {
        context.emit({
          eventId: "progress-1",
          runId: context.invocation.runId,
          type: "tool.progress",
          severity: "info",
          source: { kind: "tool", id: "move" },
          timestampMs: 1,
          payload: { percent: 10 },
          coalesceKey: context.invocation.commandId,
        });
        context.emit({
          eventId: "progress-2",
          runId: context.invocation.runId,
          type: "tool.progress",
          severity: "info",
          source: { kind: "tool", id: "move" },
          timestampMs: 2,
          payload: { percent: 90 },
          coalesceKey: context.invocation.commandId,
        });
        return { observed: true };
      },
    });

    await expect(service.execute(invocation("events"))).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(events.dequeue()).toMatchObject({
      eventId: "progress-2",
      payload: { percent: 90 },
    });
  });
});
