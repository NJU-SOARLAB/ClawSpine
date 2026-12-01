import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { AgentWorkspaceEntry } from "../src/types.js";
import { installMissionOperatorAutoOpen } from "../src/client/agent-session-switcher.js";
import { parseInitialAgentFragment, withInitialAgentFragment } from "../src/client/initial-agent.js";

function agent(robotId: string, pluginId = "mission-operator"): AgentWorkspaceEntry {
  return { robotId, pluginId, sessionId: `${robotId}:${pluginId}`, displayName: pluginId,
    preset: `clawspine-${pluginId}`, status: "idle", interactionMode: "request-response",
    priorityTier: "mission", modelRole: "reasoning", requiredModalities: ["text"], advisoryTools: [],
    idleConversation: pluginId === "mission-operator" ? "operator-command" : "advisory-read-only",
    steerPolicy: "active-typed-run-only" };
}

function fixture() {
  const first = agent("robot-a"), target = agent("g1-arena"), hr = agent("g1-arena", "hr-manipulation");
  const roster = { cursor: 1, runtimeAvailable: true, generatedAtMs: 1, agents: [first, target, hr] };
  const sessions: { ids: string[]; byId: Record<string, { id: string }>; current?: string; phase: "pending" | "ready" } = {
    ids: roster.agents.map((entry) => entry.sessionId),
    byId: Object.fromEntries(roster.agents.map((entry) => [entry.sessionId, { id: entry.sessionId }])), phase: "ready",
  };
  const listListeners = new Set<() => void>(), directoryListeners = new Set<() => void>();
  const changed = () => { for (const listener of listListeners) listener(); };
  const directoryChanged = () => { for (const listener of directoryListeners) listener(); };
  const open = vi.fn((id: string) => { sessions.current = id; changed(); });
  const ctx = { uiWorkspace: { openSession: open }, sessions: { list: { getSnapshot: () => sessionList(sessions),
    subscribe: (listener: () => void) => { listListeners.add(listener); return () => { listListeners.delete(listener); }; } }, open } };
  const directory = { getSnapshot: () => roster, subscribe: (listener: () => void) => {
    directoryListeners.add(listener); return () => { directoryListeners.delete(listener); };
  } };
  return { first, target, hr, roster, sessions, ctx, directory, open, changed, directoryChanged, listListeners, directoryListeners };
}

describe("one-shot exact managed Agent launch preference", () => {
  it("parses only namespaced fragment fields without reading authentication parameters", () => {
    expect(parseInitialAgentFragment("#clawspine-robot=g1-arena&clawspine-agent=mission-operator"))
      .toEqual({ robotId: "g1-arena", pluginId: "mission-operator" });
    expect(parseInitialAgentFragment("")).toBeUndefined();
    expect(parseInitialAgentFragment("#unrelated=preserved")).toBeUndefined();
    expect(parseInitialAgentFragment("#clawspine-robot=g1-arena")).toBeNull();
    expect(parseInitialAgentFragment("#clawspine-robot=g1&clawspine-agent=mission-operator&clawspine-robot=foreign")).toBeNull();
    expect(parseInitialAgentFragment("#clawspine-robot=%2Fforeign&clawspine-agent=mission-operator")).toBeNull();
    expect(parseInitialAgentFragment("#clawspine-robot=g1&clawspine-agent=%00")).toBeNull();
    expect(parseInitialAgentFragment("x".repeat(2049))).toBeNull();
  });

  it("preserves the authenticated query and unrelated fragments in launcher URLs", () => {
    const original = "http://127.0.0.1:37915/?launch-token=private%2Fvalue#unrelated=1";
    const target = { robotId: "g1-arena", pluginId: "mission-operator" };
    const url = new URL(withInitialAgentFragment(original, target));
    expect(url.search).toBe(new URL(original).search);
    expect(url.hash).toContain("unrelated=1");
    expect(parseInitialAgentFragment(url.hash)).toEqual(target);
    expect(() => withInitialAgentFragment("javascript:alert(1)", target)).toThrow();
    expect(() => withInitialAgentFragment("http://user:secret@127.0.0.1/", target)).toThrow();
    expect(() => withInitialAgentFragment(original, { ...target, robotId: "invalid/robot" })).toThrow();
  });

  it("opens exactly the requested attached robot Agent once through native sessions.open", () => {
    const value = fixture();
    const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory,
      { robotId: "g1-arena", pluginId: "hr-manipulation" });
    expect(value.open).toHaveBeenCalledExactlyOnceWith(value.hr.sessionId);
    value.changed(); value.directoryChanged();
    expect(value.open).toHaveBeenCalledTimes(1);
    dispose();
    expect(value.listListeners.size).toBe(0);
    expect(value.directoryListeners.size).toBe(0);
  });

  it("waits for the native baseline so pending restoration cannot be stolen", () => {
    const value = fixture(); value.sessions.phase = "pending";
    const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory,
      { robotId: "g1-arena", pluginId: "mission-operator" });
    expect(value.open).not.toHaveBeenCalled();
    value.sessions.current = "existing-coding-session";
    value.sessions.phase = "ready"; value.changed();
    delete value.sessions.current; value.changed(); value.directoryChanged();
    expect(value.open).not.toHaveBeenCalled();
    dispose();
  });

  it("opens after a genuinely empty baseline becomes ready, without a workspace requirement", () => {
    const value = fixture(); value.sessions.phase = "pending";
    const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory,
      { robotId: "g1-arena", pluginId: "mission-operator" });
    value.sessions.phase = "ready"; value.changed();
    expect(value.open).toHaveBeenCalledExactlyOnceWith(value.target.sessionId);
    dispose();
  });

  it("honors an existing or later user-selected session permanently", () => {
    for (const existing of [true, false]) {
      const value = fixture();
      if (existing) value.sessions.current = "coding";
      else value.roster.runtimeAvailable = false;
      const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory,
        { robotId: "g1-arena", pluginId: "mission-operator" });
      value.sessions.current = "coding"; value.changed();
      value.roster.runtimeAvailable = true; delete value.sessions.current; value.directoryChanged();
      expect(value.open).not.toHaveBeenCalled(); dispose();
    }
  });

  it("never chooses another robot or invents a Session when the explicit target is missing", () => {
    const value = fixture();
    const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory,
      { robotId: "unattached", pluginId: "mission-operator" });
    value.changed(); value.directoryChanged();
    expect(value.open).not.toHaveBeenCalled(); dispose();
    const reject = installMissionOperatorAutoOpen(value.ctx as never, value.directory, null);
    expect(value.open).not.toHaveBeenCalled(); reject();
  });

  it("preserves default Mission bootstrap and retries a transient native open error", () => {
    const value = fixture(); value.open.mockImplementationOnce(() => { throw new Error("scope not mounted"); });
    const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory);
    expect(value.open).toHaveBeenCalledExactlyOnceWith(value.first.sessionId);
    value.changed();
    expect(value.open).toHaveBeenLastCalledWith(value.first.sessionId);
    expect(value.open).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("requires the target in the actual native list and stops waiting when disposed", () => {
    const value = fixture(); delete value.sessions.byId[value.target.sessionId];
    const dispose = installMissionOperatorAutoOpen(value.ctx as never, value.directory,
      { robotId: "g1-arena", pluginId: "mission-operator" });
    expect(value.open).not.toHaveBeenCalled();
    dispose();
    value.sessions.byId[value.target.sessionId] = { id: value.target.sessionId };
    value.changed(); value.directoryChanged();
    expect(value.open).not.toHaveBeenCalled();
  });
});
