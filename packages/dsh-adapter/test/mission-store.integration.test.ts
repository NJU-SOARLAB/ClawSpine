import { afterEach, describe, expect, it } from "vitest";
import { stableAgentSessionId, type DispatchInvocation } from "@clawspine/dsh-runtime";
import {
  createHarness,
  DEFAULT_SPECS,
  eventMessage,
  eventually,
  FakeProtocolServer,
  TEST_TOKEN_ENV,
  toolExecution,
} from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

function succeeded(input: DispatchInvocation, canonicalJson: unknown) {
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

async function missionHarness() {
  const server = new FakeProtocolServer();
  server.heartbeatIntervalMs = 1_000_000;
  const endpoint = await server.start();
  cleanup.push(() => server.close());
  const harness = await createHarness({
    endpoint,
    agents: [{
      pluginId: "mission-agent",
      robotId: "robot-1",
      principalId: "dsh:mission-agent:robot-1",
      tokenEnv: TEST_TOKEN_ENV,
    }],
  });
  cleanup.push(() => harness.dispose());
  await eventually(() => harness.adapter.list()[0]?.session !== null);
  return { server, harness };
}

describe("authoritative mission store", () => {
  it("fails adapter composition when mission-agent has no host-owned store", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    await expect(createHarness({
      endpoint,
      agents: [{
        pluginId: "mission-agent",
        robotId: "robot-1",
        principalId: "dsh:mission-agent:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
      }],
    }, DEFAULT_SPECS, { missionStore: null })).rejects.toThrow(/MISSION_STORE_UNAVAILABLE/);
    expect(server.hellos).toHaveLength(0);
  });

  it("creates with revision zero, commits the exact terminal contract, and serves domain tools locally", async () => {
    const { server, harness } = await missionHarness();
    harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => succeeded(input, {
      missionRunId: input.runId,
      state: "completed",
      summary: "dock reached",
    });
    server.event(eventMessage("mission-request-1", "mission.requested", {
      commandId: "mission-command-1",
      runId: "mission-run-1",
      deadlineMs: Date.now() + 5_000,
      expectedRevision: 0,
      args: { destination: "dock" },
      targetPluginId: "mission-agent",
    }, "info", "mission-run-1"));

    await eventually(() => harness.missionStore?.read("robot-1", "mission-run-1")?.state === "completed");
    expect(harness.missionStore?.read("robot-1", "mission-run-1")).toMatchObject({
      revision: 2,
      state: "completed",
      summary: "dock reached",
      payload: { destination: "dock" },
    });
    expect(harness.adapter.telemetry.getSnapshot("robot-1")?.lastDomainEvent).toMatchObject({
      type: "mission.committed",
      runId: "mission-run-1",
    });

    const missionSession = String(stableAgentSessionId("robot-1", "mission-agent"));
    const remoteCalls = server.calls.length;
    const read = await harness.tools.definition("read_mission_state").execute(
      { missionRunId: "mission-run-1" },
      toolExecution(missionSession),
    ) as any;
    expect(read.canonical.mission).toMatchObject({ missionRunId: "mission-run-1", revision: 2 });

    harness.missionStore!.create({
      robotId: "robot-1",
      missionRunId: "manual-run",
      state: "running",
    });
    const updated = await harness.tools.definition("update_mission_state").execute({
      missionRunId: "manual-run",
      expectedRevision: 1,
      state: "blocked",
      summary: "operator hold",
    }, toolExecution(missionSession)) as any;
    expect(updated.canonical.mission).toMatchObject({
      missionRunId: "manual-run",
      revision: 2,
      state: "blocked",
    });
    expect(server.calls).toHaveLength(remoteCalls);
  });

  it("rejects missing revisions and persists malformed terminal results as failed", async () => {
    const { server, harness } = await missionHarness();
    server.event(eventMessage("mission-no-revision", "mission.requested", {
      commandId: "missing-revision-command",
      runId: "missing-revision-run",
      deadlineMs: Date.now() + 5_000,
      args: {},
    }, "info", "missing-revision-run"));
    await eventually(() => (harness.adapter.events.stats("robot-1", "mission-agent")?.errors ?? 0) >= 1);
    expect(harness.supervisor.dispatches).toHaveLength(0);
    expect(harness.missionStore?.read("robot-1", "missing-revision-run")).toBeUndefined();

    harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => succeeded(input, {
      missionRunId: input.runId,
      state: "completed",
      summary: "invalid extra field",
      extra: true,
    });
    server.event(eventMessage("mission-malformed", "mission.requested", {
      command_id: "malformed-command",
      run_id: "malformed-run",
      deadline_ms: Date.now() + 5_000,
      expected_revision: 0,
      args: {},
    }, "info", "malformed-run"));
    await eventually(() => harness.missionStore?.read("robot-1", "malformed-run")?.state === "failed");
    expect(harness.adapter.telemetry.getSnapshot("robot-1")?.lastDomainEvent).toMatchObject({
      type: "mission.blocked",
      severity: "error",
    });
  });

  it("resumes from the injected authority after adapter HMR instead of Session state", async () => {
    const { server, harness } = await missionHarness();
    harness.missionStore!.create({
      robotId: "robot-1",
      missionRunId: "crash-resume-run",
      state: "running",
      payload: { checkpoint: "before-restart" },
    });
    await harness.fiber.restart();
    await eventually(() => server.hellos.length >= 2);
    harness.supervisor.dispatchHandler = async (_robot, _plugin, input) => succeeded(input, {
      missionRunId: input.runId,
      state: "completed",
      summary: "resumed from durable checkpoint",
    });
    server.event(eventMessage("mission-resume", "mission.requested", {
      commandId: "resume-command",
      runId: "crash-resume-run",
      deadlineMs: Date.now() + 5_000,
      expectedRevision: 1,
      args: { checkpoint: "after-restart" },
    }, "info", "crash-resume-run"));
    await eventually(() => harness.missionStore?.read("robot-1", "crash-resume-run")?.state === "completed");
    expect(harness.missionStore?.read("robot-1", "crash-resume-run")).toMatchObject({
      revision: 3,
      summary: "resumed from durable checkpoint",
      payload: { checkpoint: "after-restart" },
    });
  });
});
