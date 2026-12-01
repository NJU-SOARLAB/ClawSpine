import { afterEach, describe, expect, it } from "vitest";
import { stableAgentSessionId } from "@clawspine/dsh-runtime";
import type { ToolRunContext } from "@clawspine/dsh-runtime/compat";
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
});

describe("Protocol v2 DSH tools", () => {
  it("starts fail-closed and blocks semantic/aliased actuation while permitting read, idle, emergency, and diagnostics", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    const harness = await createHarness({
      endpoint,
      agents: [
        {
          pluginId: "hr-safeguard",
          robotId: "robot-1",
          principalId: "dsh:hr-safeguard:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
          toolAliases: { read_safety_sensors: "walk_to" },
        },
        {
          pluginId: "hr-navigation",
          robotId: "robot-1",
          principalId: "dsh:hr-navigation:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
        },
        {
          pluginId: "hr-maintenance",
          robotId: "robot-1",
          principalId: "dsh:hr-maintenance:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
          toolAliases: { run_diagnostics: "run_diagnostics" },
        },
      ],
    });
    cleanup.push(() => harness.dispose());
    await eventually(() => harness.adapter.list().every((connection) => connection.session !== null));
    expect(harness.adapter.safety.getSnapshot("robot-1").state).toBe("BOOTING");

    const navigation = String(stableAgentSessionId("robot-1", "hr-navigation"));
    const safeguard = String(stableAgentSessionId("robot-1", "hr-safeguard"));
    const maintenance = String(stableAgentSessionId("robot-1", "hr-maintenance"));
    const before = server.calls.length;
    expect(harness.tools.definitions.has("navigation_goal")).toBe(false);
    expect(harness.tools.definition("read_pose").isConcurrencySafe?.({})).toBe(true);
    expect(harness.tools.definition("read_safety_sensors").isConcurrencySafe?.({})).toBe(false);
    expect(harness.tools.definition("walk").isConcurrencySafe?.({})).toBe(false);
    expect(harness.tools.definition("emergency_stop").isConcurrencySafe?.({})).toBe(false);
    await expect(harness.tools.definition("walk").execute({}, toolExecution(navigation)))
      .rejects.toThrow(/SAFETY_STATE_BLOCKED/);
    await expect(harness.tools.definition("turn").execute({}, toolExecution(navigation)))
      .rejects.toThrow(/SAFETY_STATE_BLOCKED/);
    await expect(harness.tools.definition("read_safety_sensors").execute({}, toolExecution(safeguard)))
      .rejects.toThrow(/SAFETY_STATE_BLOCKED/);
    expect(server.calls).toHaveLength(before);

    await expect(harness.tools.definition("read_pose").execute({}, toolExecution(navigation))).resolves.toBeDefined();
    await expect(harness.tools.definition("idle_robot").execute({}, toolExecution(safeguard))).resolves.toBeDefined();
    await expect(harness.tools.definition("emergency_stop").execute({}, toolExecution(safeguard))).resolves.toBeDefined();
    await expect(harness.tools.definition("run_diagnostics").execute({}, toolExecution(maintenance))).resolves.toBeDefined();
    expect(server.calls.slice(before).map((call) => call.payload.tool_name)).toEqual([
      "get_pose",
      "zero_and_stand",
      "zero_and_stand",
      "run_diagnostics",
    ]);
  });

  it("maps/aggregates aliases, streams progress, saves media, waits for cancelled terminal, and proxies HR locally", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    let heldPose: { socket: import("ws").default; call: any } | undefined;
    let holdNextPose = false;
    const image = Uint8Array.from([137, 80, 78, 71, 1, 2, 3]);
    server.media.set("image-1", image);
    server.onCall = (call, socket, subject) => {
      if (call.payload.tool_name === "get_pose" && holdNextPose) {
        holdNextPose = false;
        heldPose = { socket, call };
        return;
      }
      if (call.payload.tool_name === "get_pose") {
        subject.progress(socket, call, 1, 0.25);
        subject.progress(socket, call, 2, 0.75);
      }
      if (call.payload.tool_name === "get_camera_rgb") {
        subject.result(socket, call, { frame: 1 }, [{
          media_id: "image-1",
          kind: "image",
          mime_type: "image/png",
          size_bytes: image.byteLength,
        }]);
        return;
      }
      subject.result(socket, call, { remote: call.payload.tool_name });
    };

    const harness = await createHarness({
      endpoint,
      reconnect: { initialDelayMs: 5, maxDelayMs: 5, jitterRatio: 0 },
      agents: [
        {
          pluginId: "hr-safeguard",
          robotId: "robot-1",
          principalId: "dsh:hr-safeguard:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
          toolAliases: { read_safety_sensors: ["get_imu", "get_joint_states", "get_pose"] },
        },
        {
          pluginId: "hr-navigation",
          robotId: "robot-1",
          principalId: "dsh:hr-navigation:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
        },
        {
          pluginId: "hr-maintenance",
          robotId: "robot-1",
          principalId: "dsh:hr-maintenance:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
        },
        {
          pluginId: "mission-agent",
          robotId: "robot-1",
          principalId: "dsh:mission-agent:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
        },
        {
          pluginId: "vision-observer",
          robotId: "robot-1",
          principalId: "dsh:vision-observer:robot-1",
          tokenEnv: TEST_TOKEN_ENV,
        },
      ],
    });
    cleanup.push(() => harness.dispose());
    await eventually(() => harness.adapter.list().every((connection) => connection.client.isReady));
    expect(server.hellos).toHaveLength(5);
    const hello = server.hellos.find((item) => item.type === "hello"
      && item.payload.client.id === "dsh:hr-navigation:robot-1");
    expect(hello?.type === "hello" && hello.payload.client.metadata?.subscriptions).toEqual([
      "sensor.camera",
      "sensor.depth",
      "robot.pose",
      "navigation.progress",
      "navigation.requested",
    ]);

    const safetySession = String(stableAgentSessionId("robot-1", "hr-safeguard"));
    const aggregate = await harness.tools.definition("read_safety_sensors").execute(
      {},
      toolExecution(safetySession),
    ) as any;
    expect(server.calls.filter((call) => ["get_imu", "get_joint_states", "get_pose"]
      .includes(call.payload.tool_name)).slice(0, 3).map((call) => call.payload.tool_name)).toEqual([
      "get_imu",
      "get_joint_states",
      "get_pose",
    ]);
    expect(aggregate.canonical).toEqual({
      get_imu: { remote: "get_imu" },
      get_joint_states: { remote: "get_joint_states" },
      get_pose: { remote: "get_pose" },
    });
    await eventually(() => harness.adapter.telemetry.getSnapshot("robot-1")?.lastProgress?.sequence === 2);

    const navigationSession = String(stableAgentSessionId("robot-1", "hr-navigation"));
    const camera = await harness.tools.definition("read_camera").execute(
      {},
      toolExecution(navigationSession),
    ) as any;
    expect(harness.attachments.saved).toHaveLength(1);
    const rendered = harness.tools.definition("read_camera").output.render({}, camera);
    expect(rendered.map((block) => block.type)).toEqual(["text", "image"]);

    const maintenanceSession = String(stableAgentSessionId("robot-1", "hr-maintenance"));
    const callsBeforeUnavailable = server.calls.length;
    await expect(harness.tools.definition("run_diagnostics").execute(
      {},
      toolExecution(maintenanceSession),
    )).rejects.toThrow(/REMOTE_TOOL_UNAVAILABLE/);
    expect(server.calls).toHaveLength(callsBeforeUnavailable);

    holdNextPose = true;
    const controller = new AbortController();
    const cancellationExecution = toolExecution(navigationSession, controller.signal);
    const pending = harness.tools.definition("read_pose").execute({}, cancellationExecution);
    await eventually(() => heldPose !== undefined);
    let settled = false;
    void pending.finally(() => { settled = true; });
    controller.abort(new Error("model cancelled"));
    await eventually(() => server.cancels.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(settled).toBe(false);
    server.result(heldPose!.socket, heldPose!.call, { terminal: true });
    await expect(pending).resolves.toMatchObject({ canonical: { terminal: true } });

    const missionSession = String(stableAgentSessionId("robot-1", "mission-agent"));
    const remoteCallsBeforeProxy = server.calls.length;
    const proxyExecution = toolExecution(missionSession);
    const navigationArgs = { objective: "Walk forward 0.50 m, turn left 30 degrees, then stop." };
    await harness.tools.definition("invoke_hr_navigation").execute(
      navigationArgs,
      proxyExecution,
    );
    expect(server.calls).toHaveLength(remoteCallsBeforeProxy);
    expect(harness.supervisor.dispatches.at(-1)).toMatchObject({
      pluginId: "hr-navigation",
      input: {
        commandId: String(proxyExecution.callId),
        runId: `${String(proxyExecution.callId)}:hr-navigation`,
        toolName: "navigation_goal",
        args: navigationArgs,
      },
    });

    server.closeConnections();
    await eventually(() => server.hellos.length >= 10, 2_000);
    await eventually(() => harness.adapter.list().every((connection) => connection.client.isReady), 2_000);
  });

  it("fails fast before fetching or submitting an image to a text-only model", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    server.media.set("image-text", Uint8Array.from([1, 2, 3]));
    server.onCall = (call, socket, subject) => subject.result(socket, call, { frame: 1 }, [{
      media_id: "image-text",
      kind: "image",
      mime_type: "image/png",
      size_bytes: 3,
    }]);
    const harness = await createHarness({
      endpoint,
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "dsh:hr-safeguard:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
        toolAliases: { read_safety_sensors: "get_camera_rgb" },
      }],
    });
    cleanup.push(() => harness.dispose());
    await eventually(() => harness.adapter.list()[0]?.client.isReady === true);
    const sessionId = String(stableAgentSessionId("robot-1", "hr-safeguard"));
    await expect(harness.tools.definition("read_safety_sensors").execute(
      {},
      toolExecution(sessionId),
    )).rejects.toThrow(/MODEL_MODALITY_UNAVAILABLE/);
    expect(harness.attachments.saved).toHaveLength(0);
  });
});
