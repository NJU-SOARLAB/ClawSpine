import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { AgentWorkspaceEntry } from "../src/types.js";
import {
  AGENT_SESSION_SWITCHER_THEME,
  agentInteractionLabel,
  orderAgentNavigation,
  findMissionOperator,
  installMissionOperatorAutoOpen,
} from "../src/client/agent-session-switcher.js";

function agent(overrides: Partial<AgentWorkspaceEntry> = {}): AgentWorkspaceEntry {
  return {
    robotId: "g1",
    pluginId: "hr-navigation",
    displayName: "Navigation HR",
    sessionId: "session-navigation",
    preset: "navigation",
    status: "idle",
    interactionMode: "hybrid",
    priorityTier: "navigation",
    modelRole: "vision",
    requiredModalities: ["text", "image"],
    advisoryTools: ["read_pose"],
    idleConversation: "advisory-read-only",
    steerPolicy: "active-typed-run-only",
    ...overrides,
  };
}

describe("native Agent session navigation", () => {
  it("prioritizes the human task entry and safety rather than alphabetical HR order", () => {
    const maintenance = agent({ pluginId: "hr-maintenance", priorityTier: "maintenance" });
    const safety = agent({ pluginId: "hr-safeguard", priorityTier: "safety" });
    const mission = agent({ pluginId: "mission-operator", priorityTier: "mission", idleConversation: "operator-command" });
    expect(orderAgentNavigation([maintenance, safety, mission]).map((value) => value.pluginId)).toEqual(["mission-operator", "hr-safeguard", "hr-maintenance"]);
  });
  it("uses rc.6 public theme tokens in both light and dark modes", () => {
    expect(AGENT_SESSION_SWITCHER_THEME).toEqual({
      border: "var(--dsw-alias-border-l2, #d1d5db)",
      text: "var(--dsw-alias-label-primary, #111827)",
      muted: "var(--dsw-alias-label-secondary, #6b7280)",
      raised: "var(--dsw-alias-bg-layer-1, transparent)",
    });
    expect(Object.values(AGENT_SESSION_SWITCHER_THEME).join(" ")).not.toContain("--dsw-alias-text-");
  });

  it("selects the exact Mission Operator instead of an advisory Agent", () => {
    const customOperator = agent({
      pluginId: "custom-operator",
      displayName: "Custom Operator",
      sessionId: "session-custom",
      idleConversation: "operator-command",
    });
    const missionOperator = agent({
      pluginId: "mission-operator",
      displayName: "Mission Operator",
      sessionId: "session-mission",
      idleConversation: "operator-command",
    });
    expect(findMissionOperator([agent(), customOperator, missionOperator])).toBe(missionOperator);
  });

  it("opens Mission Operator only in the initial no-session window", async () => {
    const missionOperator = agent({
      pluginId: "mission-operator",
      displayName: "Mission Operator",
      sessionId: "session-mission",
      idleConversation: "operator-command",
    });
    const open = vi.fn();
    const unsubscribe = vi.fn();
    const call = vi.fn().mockResolvedValue({
      ok: true,
      value: {
        cursor: 1,
        runtimeAvailable: true,
        generatedAtMs: 1,
        agents: [missionOperator],
      },
    });
    const dispose = installMissionOperatorAutoOpen({
      connection: { rpc: { call } },
      uiWorkspace: { openSession: open },
      sessions: {
        list: {
          getSnapshot: () => sessionList({
            ids: ["session-mission"],
            byId: { "session-mission": { id: "session-mission" } },
            current: undefined,
            phase: "ready",
          }),
          subscribe: vi.fn(() => unsubscribe),
        },
        open,
      },
    } as never, {
      getSnapshot: () => ({ cursor: 1, runtimeAvailable: true, generatedAtMs: 1, agents: [missionOperator] }),
      subscribe: () => () => {},
    });

    await vi.waitFor(() => expect(open).toHaveBeenCalledWith("session-mission"));
    expect(call).not.toHaveBeenCalled();
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it("never overrides an existing DSH session selection", async () => {
    const open = vi.fn();
    const call = vi.fn();
    const dispose = installMissionOperatorAutoOpen({
      connection: { rpc: { call } },
      uiWorkspace: { openSession: open },
      sessions: {
        list: {
          getSnapshot: () => sessionList({ ids: ["coding"], byId: {}, current: "coding" }),
          subscribe: vi.fn(() => vi.fn()),
        },
        open,
      },
    } as never, {
      getSnapshot: () => ({ cursor: 0, runtimeAvailable: false, generatedAtMs: 0, agents: [] }),
      subscribe: () => () => {},
    });

    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    dispose();
  });

  it("explains command entry, idle consultation, and in-progress interjection", () => {
    expect(agentInteractionLabel(agent({ idleConversation: "operator-command" }))).toBe("可执行任务");
    expect(agentInteractionLabel(agent())).toBe("空闲 · 咨询");
    expect(agentInteractionLabel(agent({ status: "running" }))).toBe("执行中 · 可插话");
    expect(agentInteractionLabel(agent({ idleConversation: "disabled" }))).toBe("仅监看");
  });
});
