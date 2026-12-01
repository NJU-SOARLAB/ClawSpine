import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_V2 } from "@clawspine/adapter-protocol";
import { stableAgentSessionId } from "@clawspine/dsh-runtime";
import {
  createHarness,
  eventually,
  FakeProtocolServer,
  TEST_TOKEN_ENV,
  toolExecution,
} from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
  vi.useRealTimers();
});

async function recoveryHarness(recoveryFails = false) {
  const server = new FakeProtocolServer();
  server.heartbeatIntervalMs = 1_000_000;
  const endpoint = await server.start();
  cleanup.push(() => server.close());
  server.onCall = (call, socket, subject) => {
    if (call.payload.tool_name === "resume_from_fail_stop" && recoveryFails) {
      subject.send(socket, {
        protocol_version: PROTOCOL_V2,
        type: "tool.result",
        message_id: `failed-${call.message_id}`,
        request_id: call.request_id,
        timestamp_ms: Date.now(),
        payload: {
          command_id: call.payload.command_id,
          run_id: call.payload.run_id,
          status: "error",
          error: { code: "RECOVERY_REJECTED", message: "remote runtime remains unsafe" },
        },
      });
      return;
    }
    subject.result(socket, call, { accepted: true });
  };
  const harness = await createHarness({
    endpoint,
    telemetryFreshnessMs: 20_000,
    topicFreshnessMs: { imu: 20_000, joint_states: 20_000, pose: 20_000 },
    agents: [{
      pluginId: "hr-safeguard",
      robotId: "robot-1",
      principalId: "dsh:hr-safeguard:robot-1",
      tokenEnv: TEST_TOKEN_ENV,
    }],
  });
  cleanup.push(() => harness.dispose());
  harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => {
    const completedAtMs = Date.now();
    return {
      status: "succeeded",
      canonicalJson: {
        auditId: input.runId,
        verdict: "allow",
        reason: "structured recovery health is clear",
        risk: "low",
      },
      commandId: input.commandId,
      runId: input.runId!,
      robotId: input.robotId,
      toolName: input.toolName,
      mediaRefs: [],
      startedAtMs: completedAtMs,
      completedAtMs,
      durationMs: 0,
      finalResources: [],
    };
  };
  await eventually(() => harness.adapter.list()[0]?.client.isReady === true);
  const now = Date.now();
  server.snapshot({
    protocol_version: PROTOCOL_V2,
    type: "state.snapshot",
    message_id: "fresh-state",
    timestamp_ms: now,
    payload: {
      robot_id: "robot-1",
      revision: 1,
      captured_at_ms: now,
      state: {
        healthy: true,
        topicHealth: {
          imu: { status: "fresh", ageMs: 0, maxAgeMs: 20_000 },
          joint_states: { status: "fresh", ageMs: 0, maxAgeMs: 20_000 },
          pose: { status: "fresh", ageMs: 0, maxAgeMs: 20_000 },
        },
      },
    },
  });
  await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.revision === 1);
  return { server, harness, now };
}

describe("safety health integration", () => {
  it("notifies SafetySupervisor on heartbeat failure", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    server.acknowledgeHeartbeats = false;
    server.onCall = (call, socket, subject) => subject.result(socket, call, { stopped: true });
    const harness = await createHarness({
      endpoint,
      reconnect: { initialDelayMs: 5, maxDelayMs: 5, jitterRatio: 0 },
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "dsh:hr-safeguard:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
      }],
    });
    cleanup.push(() => harness.dispose());
    const notifications: string[] = [];
    harness.adapter.safety.subscribe((notification) => notifications.push(notification.kind));
    await eventually(() => notifications.includes("heartbeat"), 1_000);
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("FAIL_STOP");
  });

  it("keeps local actuation closed until boot activation is acknowledged by the Safeguard principal", async () => {
    const server = new FakeProtocolServer();
    server.heartbeatIntervalMs = 1_000_000;
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    let heldActivation: { call: any; socket: import("ws").default } | undefined;
    server.onCall = (call, socket, subject) => {
      if (call.payload.tool_name === "resume_from_fail_stop") {
        heldActivation = { call, socket };
        return;
      }
      subject.result(socket, call, { accepted: true });
    };
    const harness = await createHarness({
      endpoint,
      telemetryFreshnessMs: 20_000,
      topicFreshnessMs: { imu: 20_000, joint_states: 20_000, pose: 20_000 },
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
    harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => {
      const now = Date.now();
      return {
        status: "succeeded",
        canonicalJson: {
          auditId: input.runId,
          verdict: "allow",
          reason: "boot health clear",
          risk: "low",
        },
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
    };
    await eventually(() => harness.adapter.list().every((connection) => connection.client.isReady));
    const now = Date.now();
    server.snapshot({
      protocol_version: PROTOCOL_V2,
      type: "state.snapshot",
      message_id: "boot-topic-health",
      timestamp_ms: now,
      payload: {
        robot_id: "robot-1",
        revision: 1,
        captured_at_ms: now,
        state: {
          topicHealth: {
            imu: { status: "fresh", ageMs: 0, maxAgeMs: 20_000 },
            joint_states: { status: "fresh", ageMs: 0, maxAgeMs: 20_000 },
            pose: { status: "fresh", ageMs: 0, maxAgeMs: 20_000 },
          },
        },
      },
    });
    // Boot validation intentionally spans five one-second probes. Keep enough
    // scheduling headroom for this real-WebSocket test when Vitest runs every
    // workspace package concurrently.
    await eventually(() => heldActivation !== undefined, 9_000);
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("BOOTING");
    expect(server.clientIdForCall(heldActivation!.call)).toBe("dsh:hr-safeguard:robot-1");
    const navigationSession = String(stableAgentSessionId("robot-1", "hr-navigation"));
    const callsBeforeWalk = server.calls.length;
    await expect(harness.tools.definition("walk").execute({}, toolExecution(navigationSession)))
      .rejects.toThrow(/SAFETY_STATE_BLOCKED/);
    expect(server.calls).toHaveLength(callsBeforeWalk);

    server.result(heldActivation!.socket, heldActivation!.call, { safety_state: "ACTIVE" });
    await eventually(() => harness.adapter.safety.getSnapshot("robot-1").state === "ACTIVE", 1_000);
    expect(harness.adapter.safety.isActuationAllowed("robot-1")).toBe(true);
  }, 12_000);

  it("enters fail-stop when the remote runtime rejects boot activation", async () => {
    const { server, harness } = await recoveryHarness(true);
    await eventually(
      () => server.calls.some((call) => call.payload.tool_name === "resume_from_fail_stop"),
      9_000,
    );
    await eventually(() => harness.adapter.safety.getSnapshot("robot-1").state === "FAIL_STOP");
    expect(harness.adapter.safety.isActuationAllowed("robot-1")).toBe(false);
    // State publication and the fail-stop transport command are intentionally
    // separate async effects. Observe the command instead of assuming the
    // WebSocket callback has run in the same microtask as the state change.
    await eventually(
      () => server.calls.some((call) => call.payload.tool_name === "zero_and_stand"),
      1_000,
    );

    await harness.dispose();
    cleanup.pop();
  }, 12_000);

  it("calls reserved remote recovery after five probes and a two-second idle hold", async () => {
    const { server, harness } = await recoveryHarness();
    await harness.adapter.safety.notifyHealthFailure("robot-1", "intent", "test transient intent timeout");
    await eventually(
      () => server.calls.some((call) => call.payload.tool_name === "resume_from_fail_stop"),
      10_500,
    );
    await eventually(() => harness.adapter.safety.getSnapshot("robot-1").state === "ACTIVE", 1_000);
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("ACTIVE");
    expect(server.calls.some((call) => call.payload.tool_name === "resume_from_fail_stop")).toBe(true);
    expect(harness.supervisor.dispatches.filter((item) => item.input.runId?.startsWith("recovery:")).length)
      .toBeGreaterThanOrEqual(7);

    await harness.dispose();
    cleanup.pop();
  }, 14_000);

  it("immediately re-enters fail-stop when reserved remote recovery fails", async () => {
    const { server, harness } = await recoveryHarness(true);
    await harness.adapter.safety.enterFailStop("robot-1", "test recovery rejection");
    await eventually(
      () => server.calls.some((call) => call.payload.tool_name === "resume_from_fail_stop"),
      10_500,
    );
    await eventually(() => harness.adapter.safety.getSnapshot("robot-1").state === "FAIL_STOP", 1_000);

    await harness.dispose();
    cleanup.pop();
  }, 14_000);
});
