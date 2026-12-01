import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExecutionResult, JsonValue } from "@clawspine/core";
import {
  DomainRequestDispatcher,
  type DomainDshRuntimePort,
} from "@clawspine/dsh-domain-tools";
import {
  stableAgentSessionId,
  type DispatchInvocation,
  type DshAgentPluginSpec,
} from "@clawspine/dsh-runtime";
import { afterEach, describe, expect, it } from "vitest";

import { AtomicJsonMissionStore } from "../src/index.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("durable domain request integration", () => {
  it("replays an exact terminal Mission after restart without another Agent turn and preserves CAS", async () => {
    const root = mkdtempSync(join(tmpdir(), "clawspine-domain-restart-"));
    temporaryRoots.push(root);
    const path = join(root, "missions.json");
    let dispatches = 0;
    const runtime = fakeRuntime(async (robotId, input) => {
      dispatches += 1;
      return succeeded(robotId, input, {
        missionRunId: input.runId!,
        state: "completed",
        summary: "durable mission complete",
      });
    });
    const firstStore = new AtomicJsonMissionStore({ path });
    const first = new DomainRequestDispatcher(runtime, () => firstStore);
    const request = {
      kind: "mission" as const,
      robotId: "g1",
      commandId: "command-first",
      runId: "mission-durable",
      args: { objective: "inspect" },
      deadlineMs: Date.now() + 10_000,
      principal: { id: "operator", kind: "user" as const, roles: ["operator"] },
      sourceAgentId: "g1-ingress",
      sourceSessionId: "event:first",
      expectedRevision: 0,
    };
    await expect(first.dispatch(request)).resolves.toMatchObject({
      mission: { state: "completed", revision: 2 },
    });
    first.dispose();

    const restartedStore = new AtomicJsonMissionStore({ path });
    const restarted = new DomainRequestDispatcher(runtime, () => restartedStore);
    await expect(restarted.dispatch({
      ...request,
      commandId: "command-replay",
      sourceSessionId: "event:replay",
    })).resolves.toMatchObject({
      replayed: true,
      mission: { state: "completed", revision: 2 },
    });
    expect(dispatches).toBe(1);
    await expect(restarted.dispatch({
      ...request,
      commandId: "command-conflict",
      args: { objective: "different" },
      sourceSessionId: "event:conflict",
    })).rejects.toMatchObject({ code: "MISSION_ID_CONFLICT" });
    expect(() => restartedStore.update({
      robotId: "g1",
      missionRunId: "mission-durable",
      expectedRevision: 1,
      summary: "stale",
    })).toThrowError(expect.objectContaining({ code: "MISSION_REVISION_CONFLICT" }));
    restarted.dispose();
  });
});

const MISSION_SPEC: DshAgentPluginSpec = {
  id: "mission-agent",
  preset: "test-mission",
  subscriptions: ["mission.requested"],
  toolAllowlist: ["read_mission_state"],
  requiredModalities: ["text"],
  interactionMode: "request-response",
  priorityTier: "mission",
  publishes: ["mission.committed", "mission.blocked"],
  modelRole: "reasoning",
  terminalResult: "mission-commit",
};

function fakeRuntime(
  handler: (robotId: string, input: DispatchInvocation) => Promise<ExecutionResult>,
): DomainDshRuntimePort {
  const view = {
    robotId: "g1",
    pluginId: "mission-agent",
    sessionId: stableAgentSessionId("g1", "mission-agent"),
    status: "idle" as const,
  };
  return {
    agentPlugins: {
      require(pluginId) {
        if (pluginId !== "mission-agent") throw new Error(`unknown plugin ${pluginId}`);
        return MISSION_SPEC;
      },
    },
    supervisor: {
      list: () => [view],
      get: (robotId, pluginId) => robotId === "g1" && pluginId === "mission-agent"
        ? view
        : undefined,
      dispatch: (robotId, _pluginId, input) => handler(robotId, input),
    },
  };
}

function succeeded(
  robotId: string,
  input: DispatchInvocation,
  canonicalJson: JsonValue,
): ExecutionResult {
  if (input.runId === undefined) throw new Error("test dispatch requires runId");
  return {
    status: "succeeded",
    canonicalJson,
    commandId: input.commandId,
    runId: input.runId,
    robotId,
    toolName: input.toolName,
    mediaRefs: [],
    startedAtMs: 1,
    completedAtMs: 2,
    durationMs: 1,
    finalResources: [],
  };
}
