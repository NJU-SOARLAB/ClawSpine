import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { apply } from "../src/client.js";

describe("dsh-ui client registry lifecycle", () => {
  it("registers native Agent interaction, split Dashboard, lifecycle cards, and owns every disposer", async () => {
    const effectDisposers: Array<() => void> = [];
    const conversationDisposers: Array<ReturnType<typeof vi.fn>> = [];
    const slotDisposers: Array<ReturnType<typeof vi.fn>> = [];
    const registerConversation = vi.fn(() => {
      const dispose = vi.fn();
      conversationDisposers.push(dispose);
      return dispose;
    });
    const registerSlot = vi.fn((_options: unknown, _component: unknown) => {
      const dispose = vi.fn();
      slotDisposers.push(dispose);
      return dispose;
    });
    const injectSlot = vi.fn((_name: string, callback: () => () => void) => {
      const active = callback();
      return vi.fn(() => active());
    });
    const unsubscribeSessions = vi.fn();
    const directoryResult = {
        ok: true,
        value: {
          cursor: 1,
          runtimeAvailable: true,
          generatedAtMs: 1,
          agents: [{
            robotId: "g1-unit-01",
            pluginId: "mission-operator",
            displayName: "Mission Operator",
            sessionId: "clawspine:mission-operator",
            preset: "clawspine-mission-operator",
            status: "idle",
            interactionMode: "event-driven",
            priorityTier: "mission",
            modelRole: "reasoning",
            requiredModalities: ["text"],
            advisoryTools: [],
            idleConversation: "operator-command",
            steerPolicy: "active-typed-run-only",
          }],
        },
      } as const;
    const callRpc = vi.fn((
      _channel: string,
      endpoint: string,
      _payload: unknown,
      signal?: AbortSignal,
    ) => {
      if (endpoint !== "agents/watch") return Promise.resolve(directoryResult);
      return new Promise<typeof directoryResult>((resolve) => {
        signal?.addEventListener("abort", () => resolve(directoryResult), { once: true });
      });
    });
    const ctx = {
      connection: { rpc: { call: callRpc } },
      uiConversation: {
        events: { register: registerConversation },
        views: { register: vi.fn(() => vi.fn()) },
        binding: vi.fn(() => ({ activate: vi.fn() })),
      },
      slots: { inject: injectSlot, register: registerSlot },
      sidebarRight: { openTab: vi.fn(), isExpanded: vi.fn(), toggleExpanded: vi.fn() },
      sidebarRightTabs: { register: vi.fn(() => vi.fn()) },
      sessions: {
        list: {
          getSnapshot: () => sessionList({
            ids: ["clawspine:mission-operator"],
            byId: {
              "clawspine:mission-operator": {
                id: "clawspine:mission-operator",
                blank: true,
              },
            },
            current: "clawspine:mission-operator",
          }),
          subscribe: vi.fn(() => unsubscribeSessions),
        },
        open: vi.fn(),
      },
      effect(execute: () => unknown) {
        const result = execute();
        if (typeof result === "function") effectDisposers.push(result as () => void);
        return result;
      },
    };

    apply(ctx as never);
    expect(registerConversation).toHaveBeenCalledTimes(6);
    expect(injectSlot).toHaveBeenCalledTimes(8);
    expect(injectSlot.mock.calls.map(([slot]) => slot)).toEqual([
      "settings.plugins.tab",
      "conversation.session.header.actions",
      "conversation.session.header.utilities",
      "sidebar.footer.action",
      "conversation.input.model",
      "sidebar.right.pane.tab",
      "conversation.view",
      "conversation.chat.node",
    ]);
    await vi.waitFor(() => expect(registerSlot).toHaveBeenCalledTimes(8));
    expect(registerSlot).toHaveBeenCalledWith(expect.objectContaining({ name: "settings.plugins.tab", id: "clawspine" }), expect.any(Function));
    expect(registerSlot).toHaveBeenCalledWith(expect.objectContaining({
      name: "conversation.session.header.actions",
      id: "agent-preset",
      priority: -10,
      order: 30,
      registrant: "@clawspine/dsh-ui",
    }), expect.any(Function));
    expect(registerSlot).toHaveBeenCalledWith(expect.objectContaining({
      name: "conversation.session.header.utilities",
      id: "clawspine.split-dashboard-toggle",
      order: 40,
      registrant: "@clawspine/dsh-ui",
    }), expect.any(Function));
    expect(registerSlot).toHaveBeenCalledWith(expect.objectContaining({
      name: "sidebar.footer.action",
      id: "clawspine.robot-agent-tree",
      order: 10,
      registrant: "@clawspine/dsh-ui",
    }), expect.any(Function));
    expect(registerSlot).toHaveBeenCalledWith(expect.objectContaining({
      name: "sidebar.right.pane.tab",
      key: "@clawspine/dsh-ui/robot-dashboard",
      registrant: "@clawspine/dsh-ui",
    }), expect.any(Function));
    expect(registerSlot).toHaveBeenCalledWith(expect.objectContaining({
      name: "conversation.view",
      id: "clawspine.dashboard",
      order: 20,
      label: "Dashboard",
      registrant: "@clawspine/dsh-ui",
    }), expect.any(Function));
    expect(registerSlot.mock.calls.some(([options]) =>
      (options as { name?: string }).name === "shell.overlay")).toBe(false);
    expect(registerSlot.mock.calls.some(([options]) =>
      (options as { name?: string }).name === "conversation.composer")).toBe(false);
    for (const dispose of effectDisposers.reverse()) dispose();
    expect(conversationDisposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
    expect(slotDisposers.every((dispose) => dispose.mock.calls.length === 1)).toBe(true);
    expect(unsubscribeSessions).toHaveBeenCalledTimes(5);
  });
});
