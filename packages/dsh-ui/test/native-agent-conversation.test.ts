import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import type { AgentWorkspaceDirectory } from "../src/types.js";
import { installNativeAgentConversation, robotDashboardTarget } from "../src/client/native-agent-conversation.js";

function fixture() {
  const id = "clawspine:mission-operator";
  let current: string | undefined = id;
  let directory: AgentWorkspaceDirectory = {
    cursor: 0, generatedAtMs: 0, runtimeAvailable: true,
    agents: [{ sessionId: id, robotId: "g1" }] as never,
  };
  const sessionListeners = new Set<() => void>();
  const directoryListeners = new Set<() => void>();
  const activeTargets = new Set<string>();
  const activate = vi.fn((target: string) => activeTargets.add(target));
  const binding = vi.fn(() => ({ activate }));
  const currentBinding = { activate };
  binding.mockReturnValue(currentBinding);
  const disposeView = vi.fn();
  const registerView = vi.fn(() => disposeView);
  const context = {
    uiConversation: { binding, views: { register: registerView } },
    sessions: {
      open: vi.fn(),
      list: {
        getSnapshot: () => sessionList({ current, byId: { [id]: { id, blank: true } } }),
        subscribe: (listener: () => void) => {
          sessionListeners.add(listener);
          return () => sessionListeners.delete(listener);
        },
      },
    },
  };
  const source = {
    getSnapshot: () => directory,
    subscribe: (listener: () => void) => {
      directoryListeners.add(listener);
      return () => directoryListeners.delete(listener);
    },
  };
  return {
    context, source, activate, activeTargets, binding, id, registerView, disposeView,
    select(id: string | undefined) { current = id; sessionListeners.forEach((listener) => listener()); },
    setDirectory(next: AgentWorkspaceDirectory) { directory = next; directoryListeners.forEach((listener) => listener()); },
    sessionListeners, directoryListeners,
  };
}

describe("native first-message Agent Conversation", () => {
  it("activates an empty ordinary Session using Host robot metadata with no fragment or HR roster", () => {
    const f = fixture();
    f.setDirectory({ cursor: 0, generatedAtMs: 0, runtimeAvailable: false, agents: [] });
    const robots = { getSnapshot: () => ({ cursor: 1, generatedAtMs: 0, telemetryAvailable: true,
      robots: [], nativeSessions: [{ robotId: "g1-sim", sessionId: f.id }] }),
    subscribe: () => () => {} };
    const stop = installNativeAgentConversation(f.context as never, f.source, undefined, robots);
    expect(f.activeTargets.has(robotDashboardTarget("g1-sim"))).toBe(true);
    expect(f.context.sessions.open).not.toHaveBeenCalled();
    f.select("coding");
    expect(f.disposeView).toHaveBeenCalledOnce();
    f.select(undefined);
    expect(f.activate).toHaveBeenCalledOnce();
    stop();
  });
  it("activates native Chat for an exact blank Host-listed Agent without opening or writing a Session", () => {
    const f = fixture();
    const dispose = installNativeAgentConversation(f.context as never, f.source);
    expect(f.binding).toHaveBeenCalledWith(f.id);
    expect(f.activeTargets.has(robotDashboardTarget("g1"))).toBe(true);
    expect(f.context.sessions.open).not.toHaveBeenCalled();
    f.select(f.id);
    expect(f.activate).toHaveBeenCalledOnce();
    dispose();
    expect(f.disposeView).toHaveBeenCalledOnce();
    expect(f.sessionListeners.size + f.directoryListeners.size).toBe(0);
  });

  it("does not activate an ordinary coding Session, a merely matching prefix, or a disconnected roster", () => {
    const f = fixture();
    f.select("coding");
    const dispose = installNativeAgentConversation(f.context as never, f.source);
    f.select("clawspine:forged");
    f.setDirectory({ cursor: 2, generatedAtMs: 0, runtimeAvailable: false, agents: [] });
    f.select(f.id);
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.registerView).not.toHaveBeenCalled();
    dispose();
  });

  it("withdraws live robot activity on coding/new selection and unregisters on teardown", () => {
    const f = fixture();
    const dispose = installNativeAgentConversation(f.context as never, f.source);
    expect(f.registerView).toHaveBeenCalledOnce();
    f.select("coding");
    expect(f.disposeView).toHaveBeenCalledOnce();
    f.select(undefined);
    expect(f.registerView).toHaveBeenCalledOnce();
    dispose();
    expect(f.disposeView).toHaveBeenCalledOnce();
  });

  it("retries a binding still synchronizing and reactivates a recreated controller binding", () => {
    const f = fixture();
    f.binding.mockImplementationOnce(() => { throw new Error("binding is synchronizing"); });
    const dispose = installNativeAgentConversation(f.context as never, f.source);
    expect(f.activate).not.toHaveBeenCalled();
    f.select(f.id);
    expect(f.activate).toHaveBeenCalledOnce();
    f.binding.mockReturnValue({ activate: f.activate });
    f.select(f.id);
    expect(f.activate).toHaveBeenCalledTimes(2);
    dispose();
  });
});
