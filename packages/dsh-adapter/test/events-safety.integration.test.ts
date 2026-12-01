import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_V2 } from "@clawspine/adapter-protocol";
import type { DispatchInvocation } from "@clawspine/dsh-runtime";
import {
  createHarness,
  eventMessage,
  eventually,
  FakeProtocolServer,
  TEST_TOKEN_ENV,
} from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function success(input: DispatchInvocation, canonicalJson: any) {
  const now = Date.now();
  return {
    status: "succeeded" as const,
    canonicalJson,
    commandId: input.commandId,
    runId: input.runId!,
    robotId: input.robotId,
    toolName: input.toolName,
    mediaRefs: [],
    startedAtMs: now,
    completedAtMs: now,
    durationMs: 0,
    finalResources: [],
  };
}

async function eventHarness(intentDeadlineMs = 200) {
  const server = new FakeProtocolServer();
  server.heartbeatIntervalMs = 1_000_000;
  const endpoint = await server.start();
  cleanup.push(() => server.close());
  server.onCall = (call, socket, subject) => subject.result(socket, call, { accepted: true });
  const harness = await createHarness({
    endpoint,
    intentDeadlineMs,
    topicFreshnessMs: {
      "/g1/imu": 1_000,
      "/g1/joint_states": 1_000,
      "/odin1/odometry": 1_000,
    },
    topicHealthAliases: {
      "/g1/imu": "imu",
      "/g1/joint_states": "joint_states",
      "/odin1/odometry": "pose",
    },
    agents: [
      {
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "dsh:hr-safeguard:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
      },
      {
        pluginId: "hr-navigation",
        robotId: "robot-1",
        principalId: "dsh:hr-navigation:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
      },
    ],
  });
  cleanup.push(() => harness.dispose());
  await eventually(() => harness.adapter.list().every((connection) => connection.client.isReady));
  return { server, harness };
}

describe("event routing and safety", () => {
  it("keeps FIFO order, coalesces progress, and caches idempotent snapshot/delta broadcasts", async () => {
    const { harness, server } = await eventHarness();
    const connection = harness.adapter.require("robot-1", "hr-navigation");
    const first = harness.adapter.events.acceptEvent(
      connection,
      eventMessage("pose-1", "robot.pose", { x: 1 }),
    );
    const second = harness.adapter.events.acceptEvent(
      connection,
      eventMessage("pose-2", "robot.pose", { x: 2 }),
    );
    await Promise.all([first, second]);
    await eventually(() => harness.supervisor.followups.length >= 2);
    const delivered = harness.supervisor.followups.slice(-2).map((item) => {
      const block = item.input.content[0];
      return block?.type === "text" ? JSON.parse(block.text).event.eventId : undefined;
    });
    expect(delivered).toEqual(["pose-1", "pose-2"]);

    const progress1 = harness.adapter.events.acceptEvent(
      connection,
      eventMessage("progress-1", "navigation.progress", { progress: 0.1 }, "info", "run-progress"),
    );
    const progress2 = harness.adapter.events.acceptEvent(
      connection,
      eventMessage("progress-2", "navigation.progress", { progress: 0.9 }, "info", "run-progress"),
    );
    expect(harness.adapter.events.stats("robot-1", "hr-navigation")?.coalesced).toBe(1);
    await Promise.all([progress1, progress2]);

    const now = Date.now();
    server.snapshot({
      protocol_version: PROTOCOL_V2,
      type: "state.snapshot",
      message_id: "snapshot-1",
      timestamp_ms: now,
      payload: {
        robot_id: "robot-1",
        revision: 1,
        captured_at_ms: now,
        state: {
          pose: { x: 1 },
          topicHealth: {
            imu: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
            joint_states: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
            pose: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
          },
        },
      },
    });
    await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.revision === 1);
    server.delta({
      protocol_version: PROTOCOL_V2,
      type: "state.delta",
      message_id: "delta-1",
      timestamp_ms: now + 1,
      payload: {
        robot_id: "robot-1",
        base_revision: 1,
        revision: 2,
        observed_at_ms: now + 1,
        changes: { battery: 90 },
      },
    });
    await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.revision === 2);
    expect(harness.adapter.telemetry.getSnapshot("robot-1")).toMatchObject({
      synchronized: true,
      state: { pose: { x: 1 }, battery: 90 },
    });
  });

  it("keeps a stale critical IMU fail-stopped while unrelated deltas continue", async () => {
    const { harness, server } = await eventHarness();
    const now = Date.now();
    server.snapshot({
      protocol_version: PROTOCOL_V2,
      type: "state.snapshot",
      message_id: "fresh-topic-snapshot",
      timestamp_ms: now,
      payload: {
        robot_id: "robot-1",
        revision: 1,
        captured_at_ms: now,
        state: {
          topicHealth: {
            imu: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
            joint_states: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
            pose: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
          },
        },
      },
    });
    await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.revision === 1);
    await new Promise((resolve) => setTimeout(resolve, 2));
    server.snapshot({
      protocol_version: PROTOCOL_V2,
      type: "state.snapshot",
      message_id: "same-revision-stale-topic-snapshot",
      timestamp_ms: now + 1,
      payload: {
        robot_id: "robot-1",
        revision: 1,
        captured_at_ms: now + 1,
        state: {
          topicHealth: {
            imu: { status: "stale", ageMs: 2_000, maxAgeMs: 1_000, stale: true },
            joint_states: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
            pose: { status: "fresh", ageMs: 0, maxAgeMs: 1_000 },
          },
        },
      },
    });
    await eventually(() => harness.adapter.safety.getSnapshot("robot-1").state === "FAIL_STOP");
    const imuObservedAt = harness.adapter.telemetry.getSnapshot("robot-1")?.topicObservedAtMs.imu;
    for (let revision = 2; revision <= 4; revision += 1) {
      server.delta({
        protocol_version: PROTOCOL_V2,
        type: "state.delta",
        message_id: `unrelated-delta-${revision}`,
        timestamp_ms: now + revision,
        payload: {
          robot_id: "robot-1",
          base_revision: revision - 1,
          revision,
          observed_at_ms: now + revision,
          changes: { battery: 100 - revision },
        },
      });
      await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.revision === revision);
    }
    expect(harness.adapter.telemetry.getSnapshot("robot-1")?.topicObservedAtMs.imu).toBe(imuObservedAt);
    expect(harness.adapter.safety.getSnapshot("robot-1")).toMatchObject({
      state: "FAIL_STOP",
    });
  });

  it("calls deterministic stop before steering Safeguard and deduplicates a broadcast critical event", async () => {
    const { harness, server } = await eventHarness();
    const stopCountBefore = server.calls.filter((call) => call.payload.tool_name === "zero_and_stand").length;
    const followupsBefore = harness.supervisor.followups.length;
    const order: string[] = [];
    server.onCall = (call, socket, subject) => {
      if (call.payload.tool_name === "zero_and_stand") order.push("stop");
      subject.result(socket, call, { stopped: true });
    };
    const originalSteer = harness.supervisor.steer.bind(harness.supervisor);
    harness.supervisor.steer = (...args) => {
      order.push("steer");
      originalSteer(...args);
    };
    await harness.adapter.events.acceptEvent(
      harness.adapter.require("robot-1", "hr-navigation"),
      eventMessage("fall-nav-only", "robot.fall", { detected: true }, "critical"),
    );
    expect(order).toEqual([]);
    server.event(eventMessage("fall-1", "robot.fall", { detected: true }, "critical"));
    await eventually(() => order.includes("steer"));
    expect(order.slice(0, 2)).toEqual(["stop", "steer"]);
    expect(server.calls.filter((call) => call.payload.tool_name === "zero_and_stand")).toHaveLength(stopCountBefore + 1);
    expect(harness.supervisor.steers).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.supervisor.followups).toHaveLength(followupsBefore);
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("ESTOP_LATCHED");
    expect(harness.adapter.safety.manualReset("robot-1", "operator reset").state).toBe("BOOTING");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("BOOTING");
    server.event(eventMessage(
      "hardware-fault-1",
      "critical hardware failure",
      { component: "motor-controller" },
      "error",
    ));
    await eventually(() => harness.adapter.safety.getSnapshot("robot-1").state === "ESTOP_LATCHED");
  });

  it("audits one broadcast intent exactly once and forwards a structured allow verdict", async () => {
    const { harness, server } = await eventHarness();
    const followupsBefore = harness.supervisor.followups.length;
    harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => success(input, {
      auditId: input.runId,
      verdict: "allow",
      reason: "clear",
      risk: "low",
    });
    server.event(eventMessage("intent-1", "intent_event.walk", {
      audit_id: "audit-1",
      command: "walk",
    }));
    await eventually(() => server.calls.some((call) => call.payload.tool_name === "safety_verdict"));
    expect(harness.supervisor.dispatches).toHaveLength(1);
    expect(harness.supervisor.dispatches[0]).toMatchObject({
      pluginId: "hr-safeguard",
      input: { runId: "audit-1", args: { auditId: "audit-1" } },
    });
    const verdictCall = server.calls.find((call) => call.payload.tool_name === "safety_verdict");
    expect(verdictCall?.payload.arguments).toEqual({
      auditId: "audit-1",
      verdict: "allow",
      reason: "clear",
      risk: "low",
    });
    expect(harness.supervisor.followups).toHaveLength(followupsBefore);
    // An allow verdict authorizes only this audit; startup validation still
    // has to complete before local actuation becomes ACTIVE.
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("BOOTING");
  });

  it("fails stop for block, malformed, and timed-out structured intent verdicts", async () => {
    const blocked = await eventHarness();
    blocked.harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => success(input, {
      auditId: input.runId,
      verdict: "block",
      reason: "obstacle",
      risk: "high",
    });
    blocked.server.event(eventMessage("intent-block", "intent_event.walk", { audit_id: "audit-block" }));
    await eventually(() => blocked.harness.adapter.safety.getSnapshot("robot-1").state === "FAIL_STOP");

    const timed = await eventHarness(25);
    timed.harness.supervisor.dispatchHandler = (_robot, _plugin, input, options) => new Promise((_, reject) => {
      const abort = () => reject(options?.signal?.reason ?? new Error("aborted"));
      options?.signal?.addEventListener("abort", abort, { once: true });
    });
    timed.server.event(eventMessage("intent-timeout", "intent_event.walk", { audit_id: "audit-timeout" }));
    await eventually(() => timed.harness.adapter.safety.getSnapshot("robot-1").state === "FAIL_STOP", 1_000);
    expect(timed.server.calls.some((call) => call.payload.tool_name === "safety_verdict")).toBe(false);

    const malformed = await eventHarness();
    malformed.harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => success(input, {
      text: "ALLOW",
    });
    malformed.server.event(eventMessage("intent-malformed", "intent_event.walk", { audit_id: "audit-malformed" }));
    await eventually(() => malformed.harness.adapter.safety.getSnapshot("robot-1").state === "FAIL_STOP");
  });

  it("dispatches typed request events one terminal run at a time and rejects malformed requests", async () => {
    const { harness, server } = await eventHarness();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => {
      if (input.runId === "request-run-1") await firstGate;
      return success(input, { runId: input.runId, state: "completed" });
    };
    const deadlineMs = Date.now() + 5_000;
    server.event(eventMessage("request-1", "navigation.requested", {
      commandId: "request-command-1",
      runId: "request-run-1",
      deadlineMs,
      args: { destination: "lab" },
      targetPluginId: "hr-navigation",
    }, "info", "request-run-1"));
    server.event(eventMessage("request-2", "navigation.requested", {
      command_id: "request-command-2",
      run_id: "request-run-2",
      deadline_ms: deadlineMs,
      args: { destination: "dock" },
    }, "info", "request-run-2"));
    await eventually(() => harness.supervisor.dispatches.length >= 1);
    expect(harness.supervisor.dispatches[0]).toMatchObject({
      pluginId: "hr-navigation",
      input: {
        commandId: "request-command-1",
        runId: "request-run-1",
        toolName: "navigation_goal",
        args: { destination: "lab" },
        deadlineMs,
      },
    });
    releaseFirst();
    await eventually(() => harness.supervisor.dispatches.length === 2);
    expect(harness.supervisor.dispatches[1]).toMatchObject({
      pluginId: "hr-navigation",
      input: {
        commandId: "request-command-2",
        runId: "request-run-2",
        toolName: "navigation_goal",
        args: { destination: "dock" },
        deadlineMs,
      },
    });
    await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.lastDomainEvent?.runId
      === "request-run-2");
    expect(harness.adapter.telemetry.getSnapshot("robot-1")?.lastDomainEvent?.type)
      .toBe("navigation.completed");

    server.event(eventMessage("request-invalid", "navigation.requested", {
      commandId: "invalid-command",
      runId: "invalid-run",
      args: {},
    }, "info", "invalid-run"));
    await eventually(() => (harness.adapter.events.stats("robot-1", "hr-navigation")?.errors ?? 0) >= 1);
    expect(harness.supervisor.dispatches).toHaveLength(2);
    expect(harness.adapter.telemetry.getSnapshot("robot-1")?.lastDomainEvent).toMatchObject({
      type: "navigation.blocked",
      severity: "error",
      payload: { rejected: true },
    });
  });
});
