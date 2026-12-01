import { Context } from "@clawspine/dsh-runtime/compat";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { G1DshToolValue } from "../src/index.js";
import {
  BlockingClock,
  createHarness,
  emitFallenImu,
  emitHealthySensors,
  ManualClock,
  principalConfig,
  toolExecution,
} from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
  vi.useRealTimers();
});

describe("G1 in-process Cordis composition", () => {
  it("derives Agent identity from robotId + pluginId and rejects cross-plugin misbinding", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { principals: [principalConfig()] },
    });
    cleanup.push(() => harness.dispose());
    await expect(harness.tools.definitions.get("turn")!.execute(
      { angle: 0 },
      toolExecution("misbound-agent", new AbortController().signal, "hr-maintenance"),
    )).rejects.toMatchObject({ code: "UNTRUSTED_PRINCIPAL" });
    expect(harness.dsh.dispatches).toHaveLength(0);
    expect(harness.actuator.twists).toHaveLength(0);
  });

  it("keeps BOOTING when no structured Safeguard Agent is configured", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: {
        mode: "watchdog",
        agents: [{ pluginId: "test-agent-plugin", mode: "restore-or-create" }],
        principals: [principalConfig()],
      },
      configureSafety: false,
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("BOOTING");
    await expect(harness.tools.definitions.get("turn")!.execute(
      { angle: 0 },
      toolExecution("no-safeguard"),
    )).rejects.toMatchObject({ code: "UNSAFE_STATE" });
    expect(harness.actuator.twists).toHaveLength(0);
  });

  it("starts fail-closed, validates five topic probes, and keeps default shadow authority-free", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { principals: [principalConfig()] },
    });
    cleanup.push(() => harness.dispose());
    expect(harness.factoryCalls).toEqual([expect.objectContaining({ mode: "shadow" })]);
    expect(harness.actuator.startCount).toBe(0);
    expect(harness.plugin.execution.listTools().map(({ name }) => name)).toContain("walk_to");
    expect([...harness.tools.definitions.keys()].sort()).toEqual([
      "emergency_stop",
      "idle_robot",
      "read_camera",
      "read_depth",
      "read_health_metrics",
      "read_pose",
      "read_safety_sensors",
      "turn",
      "walk",
    ]);
    expect(harness.tools.definitions.get("read_pose")!.isConcurrencySafe?.({})).toBe(true);
    expect(harness.tools.definitions.get("read_camera")!.isConcurrencySafe?.({})).toBe(true);
    expect(harness.tools.definitions.get("walk")!.isConcurrencySafe?.({})).toBe(false);
    expect(harness.tools.definitions.get("turn")!.isConcurrencySafe?.({})).toBe(false);
    expect(harness.tools.definitions.get("emergency_stop")!.isConcurrencySafe?.({})).toBe(false);
    expect(harness.tools.definitions.get("idle_robot")!.isConcurrencySafe?.({})).toBe(false);

    const turn = harness.tools.definitions.get("turn")!;
    await expect(turn.execute({ angle: 0 }, toolExecution("turn-before-boot")))
      .rejects.toMatchObject({ code: "UNSAFE_STATE" });
    expect(harness.plugin.safetyState.snapshot.state).toBe("BOOTING");

    emitHealthySensors(harness.ros);
    for (let index = 0; index < 5; index += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    expect(harness.dsh.dispatches).toHaveLength(1);
    expect(harness.dsh.dispatches[0]).toMatchObject({
      invocation: {
        args: {
          kind: "health_probe",
          sensorEvidence: {
            imu: { rpy_rad: expect.any(Array) },
            jointSummary: {
              numJoints: expect.any(Number),
              maxAbsVelocityRadS: expect.any(Number),
              maxAbsTorqueNm: expect.any(Number),
            },
            pose: { frame: "world" },
            topicHealth: { healthy: true },
          },
        },
      },
    });
    const output = await turn.execute({ angle: 0 }, toolExecution("turn-shadow")) as G1DshToolValue;
    expect(output.canonical).toMatchObject({ shadow: true, published: false });
    expect(harness.actuator.startCount).toBe(0);
    expect(harness.actuator.twists).toHaveLength(0);
  });

  it("maps watchdog calls through one idempotent Core command and cleans up Cordis lifecycle", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: {
        mode: "watchdog",
        watchdogSocketPath: "/run/clawspine/g1.sock",
        watchdogOwnerId: "dsh-g1",
        principals: [principalConfig()],
      },
    });
    cleanup.push(() => harness.dispose());
    expect(harness.factoryCalls).toEqual([{
      mode: "watchdog",
      controller: "cmd_vel",
      sonicBaseHeightM: 0.78,
      sonicLocomotionMode: "commanded-speed",
      nodeName: "clawspine_platform_g1_dsh",
      watchdogSocketPath: "/run/clawspine/g1.sock",
      watchdogOwnerId: "dsh-g1",
    }]);
    expect(harness.actuator.startCount).toBe(1);
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");

    const definition = harness.tools.definitions.get("turn")!;
    const execution = toolExecution("idempotent-turn");
    const first = await definition.execute({ angle: 0 }, execution);
    const second = await definition.execute({ angle: 0 }, execution);
    expect(second).toEqual(first);
    expect(harness.actuator.stopCount).toBe(1);

    await harness.dispose();
    cleanup.pop();
    expect(harness.tools.definitions.size).toBe(0);
    expect(harness.ros.subscriptions.every(({ closed }) => closed)).toBe(true);
    expect(harness.actuator.closeCount).toBe(1);
  });

  it("propagates DSH cancellation and waits for zero-and-stand before settling", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()] },
      clock: new BlockingClock(),
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);

    const controller = new AbortController();
    const pending = harness.tools.definitions.get("walk")!.execute(
      { x: 1, y: 0 },
      toolExecution("cancel-walk", controller.signal),
    );
    await eventually(() => harness.actuator.twists.length > 0);
    controller.abort(new Error("operator cancelled"));
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    expect(harness.actuator.stopCount).toBe(1);
    expect(harness.plugin.execution.activeCount).toBe(0);
    expect(harness.plugin.execution.arbitrator.activeCount).toBe(0);
  });

  it("fails stop on real topic staleness and uses the independent stop channel", async () => {
    const clock = new ManualClock();
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()] },
      clock,
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");

    clock.now = 20_000;
    await vi.advanceTimersByTimeAsync(100);
    expect(harness.plugin.safetyState.snapshot).toMatchObject({ state: "FAIL_STOP" });
    expect(harness.plugin.safetyState.snapshot.reason).toMatch(/stale/i);
    expect(harness.actuator.stopCount).toBe(1);
    expect(harness.plugin.execution.activeCount).toBe(0);
  });

  it("starts one asynchronous Safeguard intent review without delaying execution", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()] },
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");

    const before = harness.dsh.dispatches.length;
    const gate = harness.dsh.holdNextSafetyDispatch();
    await expect(harness.tools.definitions.get("turn")!.execute(
      { angle: 0 },
      toolExecution("command-does-not-wait-for-llm"),
    )).resolves.toBeDefined();
    await gate.started;
    expect(harness.dsh.dispatches).toHaveLength(before + 1);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    gate.release();
    await Promise.resolve();
    await Promise.resolve();
  });

  it("uses the configured model budget at boot and for intents while ACTIVE probes stay local", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: {
        mode: "watchdog",
        principals: [principalConfig()],
        safetyReviewTimeoutMs: 10_000,
      },
      clock: new BlockingClock(),
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    const boot = harness.dsh.holdNextSafetyDispatch();
    await vi.advanceTimersByTimeAsync(1_000);
    await boot.started;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(harness.plugin.safetyState.snapshot.state).toBe("BOOTING");
    expect(harness.dsh.dispatches).toHaveLength(1);
    expect(harness.dsh.dispatches[0]).toMatchObject({ invocation: { deadlineMs: 11_000 } });
    boot.release();
    await vi.advanceTimersByTimeAsync(4_100);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    expect(harness.dsh.dispatches).toHaveLength(1);

    const intent = harness.dsh.holdNextSafetyDispatch();
    const controller = new AbortController();
    const walk = harness.tools.definitions.get("walk")!.execute(
      { x: 1, y: 0 }, toolExecution("slow-valid-cloud-review", controller.signal),
    );
    const cancelled = expect(walk).rejects.toMatchObject({ code: "CANCELLED" });
    await intent.started;
    await eventually(() => harness.actuator.twists.length > 0);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    expect(harness.plugin.execution.activeCount).toBe(1);
    expect(harness.dsh.dispatches).toHaveLength(2);
    intent.release();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    expect(harness.dsh.dispatches).toHaveLength(2);
    expect(harness.plugin.config.safetyHrLivenessTimeoutMs).toBe(1_000);
    controller.abort(new Error("test complete"));
    await cancelled;
  });

  it.each([
    ["block", "FAIL_STOP"],
    ["emergency", "ESTOP_LATCHED"],
    ["invalid", "FAIL_STOP"],
    ["unavailable", "FAIL_STOP"],
  ] as const)("applies asynchronous Safeguard %s evidence", async (behavior, state) => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()], safetyReviewTimeoutMs: 10_000 },
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    harness.dsh.setSafetyBehavior(behavior);
    await expect(harness.tools.definitions.get("turn")!.execute(
      { angle: 0 },
      toolExecution(`async-${behavior}`),
    )).rejects.toMatchObject({ code: "CANCELLED" });
    await eventually(() => harness.plugin.safetyState.snapshot.state === state);
    await expect(harness.tools.definitions.get("turn")!.execute(
      { angle: 0 },
      toolExecution(`after-async-${behavior}`),
    )).rejects.toMatchObject({ code: "UNSAFE_STATE" });
  });

  it("fails stop when the Safeguard Agent heartbeat disappears", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()], safetyReviewTimeoutMs: 10_000 },
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    harness.dsh.opened.delete("test-agent-plugin");
    await vi.advanceTimersByTimeAsync(100);
    expect(harness.plugin.safetyState.snapshot.state).toBe("FAIL_STOP");
  });

  it.each([1_000, 10_000])("enforces the %s ms semantic intent-review timeout and stops active motion", async (reviewTimeoutMs) => {
    const harness = await createHarness({
      ctx: new Context(),
      config: {
        mode: "watchdog",
        principals: [principalConfig()],
        safetyReviewTimeoutMs: reviewTimeoutMs,
      },
      clock: new BlockingClock(),
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");

    harness.dsh.setSafetyBehavior("timeout");
    const walk = harness.tools.definitions.get("walk")!.execute(
      { x: 1, y: 0 },
      toolExecution("motion-stopped-by-stale-safety"),
    );
    const cancelled = expect(walk).rejects.toMatchObject({ code: "CANCELLED" });
    await eventually(() => harness.actuator.twists.length > 0);
    await vi.advanceTimersByTimeAsync(reviewTimeoutMs - 1);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");
    expect(harness.plugin.execution.activeCount).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await cancelled;
    expect(harness.plugin.safetyState.snapshot.state).toBe("FAIL_STOP");
    expect(harness.plugin.safetyState.snapshot.reason).toMatch(/Safeguard/u);
    expect(harness.actuator.stopCount).toBeGreaterThan(0);
  });

  it("runs exactly one asynchronous Safeguard review for a physical intent", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()] },
      clock: new BlockingClock(),
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");

    const controller = new AbortController();
    const walk = harness.tools.definitions.get("walk")!.execute(
      { x: 1, y: 0 },
      toolExecution("async-health-during-motion", controller.signal),
    );
    const cancelled = expect(walk).rejects.toMatchObject({ code: "CANCELLED" });
    await eventually(() => harness.actuator.twists.length > 0);
    const afterIntentReview = harness.dsh.dispatches.length;
    expect(harness.plugin.execution.activeCount).toBe(1);

    await vi.advanceTimersByTimeAsync(600);
    expect(harness.dsh.dispatches).toHaveLength(afterIntentReview);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ACTIVE");

    controller.abort(new Error("test complete"));
    await cancelled;
  });

  it("latches deterministic IMU falls, stops independently, and never auto-recovers ESTOP", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()] },
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    emitFallenImu(harness.ros);
    await vi.advanceTimersByTimeAsync(100);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ESTOP_LATCHED");
    expect(harness.plugin.safetyState.snapshot.reason).toMatch(/IMU fall/);
    expect(harness.actuator.stopCount).toBeGreaterThan(0);
    await eventually(() => harness.dsh.steers.length === 1);
    expect(harness.dsh.steers[0]).toMatchObject({ pluginId: "test-agent-plugin" });
    expect(harness.timeline.indexOf("zero_and_stand"))
      .toBeLessThan(harness.timeline.indexOf("steer:test-agent-plugin"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(harness.plugin.safetyState.snapshot.state).toBe("ESTOP_LATCHED");
  });

  it("checks the latest IMU synchronously before liveness/kernel guards and arbitration", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { mode: "watchdog", principals: [principalConfig()] },
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    const auditCount = harness.dsh.dispatches.length;
    emitFallenImu(harness.ros);

    await expect(harness.tools.definitions.get("turn")!.execute(
      { angle: 0 },
      toolExecution("fall-before-monitor-tick"),
    )).rejects.toMatchObject({ code: "CANCELLED" });
    expect(harness.plugin.safetyState.snapshot.state).toBe("ESTOP_LATCHED");
    expect(harness.dsh.dispatches).toHaveLength(auditCount);
    expect(harness.actuator.twists).toHaveLength(0);
  });

  it("owns configured Agent sessions, routes domain requests through terminal ingress, and preserves critical steer", async () => {
    const allTools = [
      "read_safety_sensors", "emergency_stop", "idle_robot", "read_health_metrics",
      "read_camera", "read_depth", "read_pose", "walk", "turn",
    ];
    const domainCalls: Array<{ robotId: string; eventId: string }> = [];
    const domainTools = {
      handlesEvent: (type: string) => type === "mission.requested",
      targetForEvent: (type: string) => type === "mission.requested" ? "mission-agent" : undefined,
      async dispatchRobotEvent(robotId: string, event: { eventId: string; runId?: string }) {
        domainCalls.push({ robotId, eventId: event.eventId });
        return {
          eventId: `result:${event.eventId}`,
          ...(event.runId === undefined ? {} : { runId: event.runId }),
          type: "mission.committed",
          severity: "info" as const,
          source: { kind: "agent" as const, id: "mission-agent" },
          timestampMs: 2,
          payload: { commandId: "mission-command" },
        };
      },
    };
    const harness = await createHarness({
      ctx: new Context(),
      config: {
        principals: [],
        agents: [
          { pluginId: "mission-agent", mode: "restore-or-create" },
          { pluginId: "hr-safeguard", mode: "restore-or-create" },
        ],
        safetyAgentPluginId: "hr-safeguard",
      },
      agentSpecs: {
        "test-agent-plugin": {
          toolAllowlist: allTools,
          requiredModalities: ["text", "image"],
          subscriptions: [],
        },
        "mission-agent": {
          toolAllowlist: [],
          requiredModalities: ["text"],
          subscriptions: ["mission.requested"],
        },
        "hr-safeguard": {
          toolAllowlist: ["safety_review"],
          requiredModalities: ["text"],
          subscriptions: ["sensor.safety", "robot.safety-state"],
        },
      },
      domainTools,
    });
    cleanup.push(() => harness.dispose());
    expect(harness.dsh.openCalls).toEqual([
      expect.objectContaining({ pluginId: "mission-agent", mode: "restore-or-create" }),
      expect.objectContaining({ pluginId: "hr-safeguard", mode: "restore-or-create" }),
    ]);

    harness.plugin.events.enqueue({
      eventId: "mission-event",
      runId: "mission-1",
      type: "mission.requested",
      severity: "info",
      source: { kind: "system", id: "test" },
      timestampMs: 0,
      payload: {
        commandId: "mission-command",
        deadlineMs: Date.now() + 10_000,
        expectedRevision: 0,
        args: { objective: "dock" },
      },
    });
    harness.plugin.events.enqueue({
      eventId: "critical-event",
      type: "robot.fall",
      severity: "critical",
      source: { kind: "robot", id: "g1" },
      timestampMs: 1,
      payload: {},
    });
    await eventually(() => domainCalls.length === 1 && harness.dsh.steers.length === 1);
    expect(domainCalls).toEqual([{ robotId: "g1-unit-01", eventId: "mission-event" }]);
    expect(harness.dsh.followups).toHaveLength(0);
    expect(harness.dsh.steers[0]).toMatchObject({ pluginId: "hr-safeguard" });

    await harness.dispose();
    cleanup.pop();
    expect(harness.dsh.disposeAgentCalls).toEqual([
      expect.objectContaining({ pluginId: "hr-safeguard" }),
      expect.objectContaining({ pluginId: "mission-agent" }),
    ]);
  });

  it("serializes bounded domain requests per target, coalesces pending updates, reports overflow, and cancels on unload", async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let releaseFirst: (() => void) | undefined;
    let firstSignal: AbortSignal | undefined;
    const calls: string[] = [];
    const domainTools = {
      handlesEvent: (type: string) => type === "mission.requested",
      targetForEvent: (type: string) => type === "mission.requested" ? "mission-agent" : undefined,
      async dispatchRobotEvent(
        _robotId: string,
        event: { eventId: string; runId?: string },
        signal?: AbortSignal,
      ) {
        calls.push(event.eventId);
        concurrent += 1;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        if (calls.length === 1) {
          firstSignal = signal;
          await new Promise<void>((resolve, reject) => {
            releaseFirst = resolve;
            signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        concurrent -= 1;
        return {
          eventId: `result:${event.eventId}`,
          ...(event.runId === undefined ? {} : { runId: event.runId }),
          type: "mission.committed",
          severity: "info" as const,
          source: { kind: "agent" as const, id: "mission-agent" },
          timestampMs: 10,
          payload: { sourceEventId: event.eventId },
        };
      },
    };
    const harness = await createHarness({
      ctx: new Context(),
      configureSafety: false,
      domainTools,
      config: {
        agents: [{ pluginId: "mission-agent", mode: "restore-or-create" }],
        principals: [],
        domainRequestQueueCapacity: 2,
      },
      agentSpecs: {
        "mission-agent": {
          toolAllowlist: [],
          requiredModalities: ["text"],
          subscriptions: ["mission.requested", "mission.blocked", "robot.fall"],
        },
      },
    });
    cleanup.push(() => harness.dispose());
    const request = (eventId: string, coalesceKey?: string) => ({
      eventId,
      runId: "mission-replay",
      type: "mission.requested",
      severity: "info" as const,
      source: { kind: "system" as const, id: "test" },
      timestampMs: 1,
      payload: {
        commandId: `command:${eventId}`,
        deadlineMs: Date.now() + 10_000,
        expectedRevision: 0,
        args: { objective: "dock" },
      },
      ...(coalesceKey === undefined ? {} : { coalesceKey }),
    });

    harness.plugin.events.enqueue(request("first"));
    await eventually(() => calls.length === 1);
    harness.plugin.events.enqueue(request("pending-old", "mission-progress"));
    harness.plugin.events.enqueue(request("pending-new", "mission-progress"));
    harness.plugin.events.enqueue(request("overflow"));
    harness.plugin.events.enqueue({
      eventId: "critical-during-domain-run",
      type: "robot.fall",
      severity: "critical",
      source: { kind: "robot", id: "g1-unit-01" },
      timestampMs: 2,
      payload: {},
    });
    await eventually(() => {
      const queues = harness.plugin.telemetry.refresh()?.state.domainRequestQueues as any[] | undefined;
      return queues?.[0]?.coalesced === 1
        && queues[0].dropped === 1
        && harness.dsh.steers.length === 1
        && harness.dsh.followups.length === 1;
    });
    const overflowFollowup = harness.dsh.followups[0] as {
      input: { content: readonly [{ text: string }] };
    };
    expect(JSON.parse(overflowFollowup.input.content[0].text).event.payload).toMatchObject({
      errorCode: "DOMAIN_REQUEST_QUEUE_OVERFLOW",
      targetPluginId: "mission-agent",
      rejected: true,
    });
    expect(maxConcurrent).toBe(1);
    releaseFirst?.();
    await eventually(() => calls.length === 2);
    expect(calls).toEqual(["first", "pending-new"]);
    expect(maxConcurrent).toBe(1);
    expect(harness.plugin.telemetry.refresh()?.state.domainRequestQueues).toEqual([
      expect.objectContaining({
        targetPluginId: "mission-agent",
        capacity: 2,
        completed: 2,
        coalesced: 1,
        dropped: 1,
        pending: 0,
        inFlight: 0,
      }),
    ]);

    const held = request("cancel-on-unload");
    let cancelled = false;
    firstSignal = undefined;
    domainTools.dispatchRobotEvent = async (_robotId, _event, signal) => {
      firstSignal = signal;
      return new Promise((_, reject) => signal?.addEventListener("abort", () => {
        cancelled = true;
        reject(signal.reason);
      }, { once: true }));
    };
    harness.plugin.events.enqueue(held);
    await eventually(() => firstSignal !== undefined && !firstSignal.aborted);
    await harness.dispose();
    cleanup.pop();
    expect(cancelled).toBe(true);
    expect((firstSignal as AbortSignal | undefined)?.aborted).toBe(true);
  });

  it("bounds each busy Agent FIFO, coalesces progress, and never queues critical steer behind it", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: {
        agents: [{ pluginId: "hr-safeguard", mode: "restore-or-create" }],
        safetyAgentPluginId: "hr-safeguard",
        eventQueueCapacity: 2,
        principals: [],
      },
      blockAgentIdle: true,
      agentSpecs: {
        "test-agent-plugin": {
          toolAllowlist: ["turn"],
          requiredModalities: ["text"],
          subscriptions: [],
        },
        "hr-safeguard": {
          toolAllowlist: ["safety_review"],
          requiredModalities: ["text"],
          subscriptions: ["motion.progress"],
        },
      },
    });
    cleanup.push(() => harness.dispose());
    const progress = (eventId: string, sequence: number) => ({
      eventId,
      runId: "motion-1",
      type: "motion.progress",
      severity: "info" as const,
      source: { kind: "tool" as const, id: "walk_to" },
      timestampMs: sequence,
      payload: { sequence },
      coalesceKey: "motion-1:motion.progress",
    });
    harness.plugin.events.enqueue(progress("progress-1", 1));
    await eventually(() => harness.dsh.followups.length === 1);
    harness.plugin.events.enqueue(progress("progress-2", 2));
    harness.plugin.events.enqueue(progress("progress-3", 3));
    harness.plugin.events.enqueue({
      eventId: "fall-now",
      type: "robot.fall",
      severity: "critical",
      source: { kind: "robot", id: "g1" },
      timestampMs: 4,
      payload: {},
    });
    await eventually(() => harness.dsh.steers.length === 1);
    expect(harness.dsh.followups).toHaveLength(1);

    harness.dsh.releaseIdle("hr-safeguard");
    await eventually(() => harness.dsh.followups.length === 2);
    const delivered = harness.dsh.followups[1] as {
      input: { content: readonly [{ text: string }] };
    };
    expect(JSON.parse(delivered.input.content[0].text).event.payload.sequence).toBe(3);
    expect(harness.dsh.followups).toHaveLength(2);
  });

  it("provides latest-only dsh-ui telemetry and removes the structural service on unload", async () => {
    const ctx = new Context();
    const harness = await createHarness({
      ctx,
      config: { mode: "watchdog", principals: [principalConfig()] },
      clock: new BlockingClock(),
    });
    cleanup.push(() => harness.dispose());
    const observed: number[] = [];
    const unsubscribe = harness.plugin.telemetry.subscribe((snapshot) => {
      observed.push(snapshot.revision);
    });
    expect(ctx.get("clawspineTelemetry")).toBe(harness.plugin.telemetry);

    emitHealthySensors(harness.ros);
    await vi.advanceTimersByTimeAsync(5_000);
    const initial = harness.plugin.telemetry.refresh()!;
    expect(initial.synchronized).toBe(true);
    expect(initial.state).toMatchObject({
      safety: { state: "ACTIVE" },
      topicHealth: expect.arrayContaining([expect.objectContaining({ status: "healthy" })]),
      joints: { left_hip_pitch_joint: { position: 0, velocity: 0, effort: 0 } },
      pose: { frame: "world", x: 0, y: 0, yaw: 0 },
      blackboard: { imu: expect.any(Object), battery: expect.any(Object) },
      activeInvocations: [],
      resourceLocks: [],
      invocations: { history: [] },
    });

    const controller = new AbortController();
    const pending = harness.tools.definitions.get("walk")!.execute(
      { x: 1, y: 0 },
      toolExecution("telemetry-walk", controller.signal),
    );
    const cancelled = expect(pending).rejects.toMatchObject({ code: "CANCELLED" });
    await eventually(() => harness.actuator.twists.length > 0);
    const during = harness.plugin.telemetry.refresh()!;
    expect(during.state.activeInvocations).toEqual([
      expect.objectContaining({ status: "running", toolName: "walk_to" }),
    ]);
    expect(during.state.resourceLocks).toEqual(expect.arrayContaining([
      expect.objectContaining({ holderCommandId: "call-telemetry-walk" }),
    ]));

    controller.abort(new Error("telemetry test cancellation"));
    await cancelled;
    const completed = harness.plugin.telemetry.getSnapshot("g1-unit-01")!;
    expect(completed.state.activeInvocations).toEqual([]);
    expect(completed.state.invocations).toMatchObject({
      history: [expect.objectContaining({ status: "aborted", toolName: "walk_to" })],
    });
    expect(observed.length).toBeGreaterThan(2);
    unsubscribe();

    await harness.dispose();
    cleanup.pop();
    expect(ctx.get("clawspineTelemetry")).toBeUndefined();
    expect(harness.plugin.telemetry.refresh()).toBeUndefined();
  });
});

describe("G1 Harness image boundary", () => {
  it("converts RGB and depth raw ROS payloads to persisted PNG ImageBlocks", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { principals: [principalConfig()] },
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);

    const cameraDefinition = harness.tools.definitions.get("read_camera")!;
    const camera = await cameraDefinition.execute({}, toolExecution("rgb")) as G1DshToolValue;
    expect(camera.canonical).toMatchObject({
      width: 2,
      height: 1,
      encoding: "bgr8",
      attachment: { media_type: "image/png" },
    });
    expect(camera.canonical).not.toHaveProperty("data_base64");
    expect(camera.rawMedia).toBeUndefined();
    expect(camera.image).toMatchObject({ mediaType: "image/png", width: 2, height: 1 });
    expect(cameraDefinition.output.render({}, camera as never)).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "image", attachment: camera.image },
    ]);

    const depthDefinition = harness.tools.definitions.get("read_depth")!;
    const depth = await depthDefinition.execute({}, toolExecution("depth")) as G1DshToolValue;
    expect(depth.canonical).toMatchObject({
      stats: { min_m: 1, max_m: 2, valid_count: 2 },
      depth_mapping: { kind: "inverse_depth" },
      visualization_attachment: { media_type: "image/png" },
    });
    expect(depth.canonical).not.toHaveProperty("raw_data_base64");
    expect(depth.image).toMatchObject({ mediaType: "image/png", width: 2, height: 1 });
    expect(harness.attachments.saved).toHaveLength(2);
    expect(harness.plugin.telemetry.refresh()!.state).not.toHaveProperty("media");
  });

  it("publishes only short-lived opaque Robot View URLs and revokes them with the media host", async () => {
    const ctx = new Context();
    const media = new FakeMediaHost();
    const disposeMedia = ctx.provide("clawspineMedia", media as never);
    const harness = await createHarness({
      ctx,
      config: { principals: [principalConfig()] },
    });
    cleanup.push(async () => {
      await harness.dispose();
      await disposeMedia();
    });
    emitHealthySensors(harness.ros);

    await harness.tools.definitions.get("read_camera")!.execute({}, toolExecution("live-rgb"));
    await harness.tools.definitions.get("read_depth")!.execute({}, toolExecution("live-depth"));

    expect(media.providerId).toBe("platform-g1-dsh:g1-unit-01");
    expect(media.published).toHaveLength(2);
    expect(media.published.map(({ input }) => input.kind)).toEqual(["rgb", "depth"]);
    expect(media.published.every(({ input }) => input.mediaType === "image/png")).toBe(true);
    const snapshot = harness.plugin.telemetry.getSnapshot("g1-unit-01")!;
    expect(snapshot.state.media).toEqual({
      rgb: expect.objectContaining({
        url: "/clawspine/media/opaque-1",
        mediaType: "image/png",
        width: 2,
        height: 1,
      }),
      depth: expect.objectContaining({
        url: "/clawspine/media/opaque-2",
        mediaType: "image/png",
        width: 2,
        height: 1,
      }),
    });
    const serialized = JSON.stringify(snapshot.state.media);
    expect(serialized).not.toMatch(/base64|attachment-|\.png|\/home\//i);

    const initialExpiry = (snapshot.state.media as {
      rgb: { expiresAtMs: number };
      depth: { expiresAtMs: number };
    }).rgb.expiresAtMs;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(media.renewed).toHaveLength(2);
    const renewed = harness.plugin.telemetry.getSnapshot("g1-unit-01")!.state.media as {
      rgb: { url: string; expiresAtMs: number };
      depth: { url: string; expiresAtMs: number };
    };
    expect(renewed.rgb.url).toBe("/clawspine/media/opaque-1");
    expect(renewed.depth.url).toBe("/clawspine/media/opaque-2");
    expect(renewed.rgb.expiresAtMs).toBeGreaterThan(initialExpiry);

    await disposeMedia();
    await eventually(() => media.disposeCount === 1);
    expect(harness.plugin.telemetry.getSnapshot("g1-unit-01")!.state).not.toHaveProperty("media");
    const renewalCount = media.renewed.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(media.renewed).toHaveLength(renewalCount);

    await harness.dispose();
    cleanup.pop();
  });

  it("rejects a vision route before sensor execution for a text-only runtime capability", async () => {
    const harness = await createHarness({
      ctx: new Context(),
      config: { principals: [principalConfig()] },
      modalities: ["text"],
    });
    cleanup.push(() => harness.dispose());
    emitHealthySensors(harness.ros);

    await expect(harness.tools.definitions.get("read_camera")!.execute(
      {},
      toolExecution("text-only-camera"),
    )).rejects.toMatchObject({ code: "MODEL_MODALITY_UNAVAILABLE" });
    expect(harness.attachments.saved).toHaveLength(0);
  });
});

async function eventually(predicate: () => boolean): Promise<void> {
  for (let attempts = 0; attempts < 100; attempts += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
  throw new Error("condition did not become true");
}

class FakeMediaHost {
  providerId: string | undefined;
  disposeCount = 0;
  readonly renewed: string[] = [];
  readonly published: Array<{
    input: {
      robotId: string;
      kind: "rgb" | "depth";
      mediaType: "image/png";
      data: Uint8Array;
    };
    url: string;
  }> = [];

  registerProvider(providerId: string) {
    if (this.providerId !== undefined) throw new Error("duplicate fake media provider");
    this.providerId = providerId;
    let active = true;
    return {
      publish: (input: FakeMediaHost["published"][number]["input"]) => {
        if (!active) throw new Error("fake media provider disposed");
        const url = `/clawspine/media/opaque-${this.published.length + 1}`;
        this.published.push({
          input: { ...input, data: Uint8Array.from(input.data) },
          url,
        });
        return {
          url,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
          expiresAtMs: Date.now() + 15_000,
        };
      },
      renew: (url: string) => {
        if (!active) throw new Error("fake media provider disposed");
        const entry = this.published.find((candidate) => candidate.url === url);
        if (entry === undefined) return undefined;
        this.renewed.push(url);
        return {
          url,
          mediaType: entry.input.mediaType,
          bytes: entry.input.data.byteLength,
          expiresAtMs: Date.now() + 15_000,
        };
      },
      revoke: (url: string) => this.published.some((entry) => entry.url === url),
      dispose: () => {
        if (!active) return;
        active = false;
        this.disposeCount += 1;
      },
    };
  }
}
