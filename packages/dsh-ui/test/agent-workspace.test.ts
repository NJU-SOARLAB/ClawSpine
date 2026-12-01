import { describe, expect, it } from "vitest";
import {
  AgentWorkspaceHost,
  type AgentWorkspaceRuntimePort,
} from "../src/agent-workspace-host.js";
import { parseAgentWorkspaceDirectory } from "../src/client/agent-workspace-rpc.js";
import { createRobotViewRpcHandler, RobotViewHost } from "../src/host.js";

function fixture() {
  const active: Array<{
    robotId: string;
    pluginId: string;
    sessionId: string;
    status: "idle" | "running";
    activeRunId?: string;
  }> = [{
    robotId: "g1-01",
    pluginId: "hr-navigation",
    sessionId: "clawspine:session",
    status: "idle",
  }];
  const runtime: AgentWorkspaceRuntimePort = {
    supervisor: { list: () => active },
    agentPlugins: {
      get: (pluginId) => pluginId === "hr-navigation" ? {
        id: pluginId,
        displayName: "Navigation HR",
        preset: "clawspine-hr-navigation",
        interactionMode: "request-response",
        priorityTier: "high-reflex",
        modelRole: "vision",
        requiredModalities: ["text", "image"],
        terminalResult: "navigation-complete",
        webAdvisoryToolAllowlist: ["read_camera", "read_depth", "read_pose"],
      } : undefined,
    },
  };
  return { active, runtime };
}

describe("AgentWorkspaceHost", () => {
  it("projects friendly Supervisor sessions, follows active runs, and detaches", async () => {
    const { active, runtime } = fixture();
    const host = new AgentWorkspaceHost({ now: () => 500, pollMs: 60_000 });
    const detach = host.attach(runtime);
    expect(host.directory()).toMatchObject({
      cursor: 1,
      runtimeAvailable: true,
      generatedAtMs: 500,
      agents: [{
        displayName: "Navigation HR",
        sessionId: "clawspine:session",
        idleConversation: "advisory-read-only",
        advisoryTools: ["read_camera", "read_depth", "read_pose"],
        steerPolicy: "active-typed-run-only",
      }],
    });

    const pending = host.waitForChange(host.cursor, undefined, 1_000);
    active[0] = { ...active[0]!, status: "running", activeRunId: "nav-run-1" };
    host.refresh();
    await expect(pending).resolves.toMatchObject({
      cursor: 2,
      agents: [{ status: "running", activeRunId: "nav-run-1" }],
    });

    detach();
    expect(host.directory()).toMatchObject({ runtimeAvailable: false, agents: [] });
    host.dispose();
  });

  it("serves read-only agent list/watch endpoints and validates browser payloads", async () => {
    const { runtime } = fixture();
    const agents = new AgentWorkspaceHost({ pollMs: 60_000 });
    agents.attach(runtime);
    const handler = createRobotViewRpcHandler(new RobotViewHost(), agents);
    const signal = new AbortController().signal;
    const listed = await handler("agents/list", {}, signal);
    expect(listed).toMatchObject({ ok: true, value: { runtimeAvailable: true } });
    if (!listed.ok) throw new Error("unexpected error");
    const parsed = parseAgentWorkspaceDirectory(listed.value);
    expect(parsed.agents).toHaveLength(1);
    const first = parsed.agents[0];
    if (first === undefined) throw new Error("missing projected Agent");
    expect(first.advisoryTools).toEqual([
      "read_camera", "read_depth", "read_pose",
    ]);
    expect(() => parseAgentWorkspaceDirectory({
      ...parsed,
      agents: [{ ...first, advisoryTools: "read_camera" }],
    })).toThrow(/invalid/);
    await expect(handler("agents/watch", { cursor: -1 }, signal)).resolves.toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    expect(() => parseAgentWorkspaceDirectory({ cursor: 0, agents: [] })).toThrow(/invalid/);
    agents.dispose();
  });
});
