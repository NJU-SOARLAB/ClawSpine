import { describe, expect, it, vi } from "vitest";
import { AgentDirectoryStore } from "../src/client/agent-directory.js";

const directory = {
  cursor: 1, runtimeAvailable: true, generatedAtMs: 1, agents: [],
};

describe("shared Host Agent directory", () => {
  it("serves all subscribers from one long-poll stream and ignores a late reply after disposal", async () => {
    let reply: ((value: unknown) => void) | undefined;
    let watchSignal: AbortSignal | undefined;
    const call = vi.fn((_channel: string, endpoint: string, _payload: unknown, signal: AbortSignal) => {
      if (endpoint === "agents/list") return Promise.resolve({ ok: true, value: directory });
      watchSignal = signal;
      return new Promise((resolve) => { reply = resolve; });
    });
    const store = new AgentDirectoryStore({ call } as never);
    const listeners = [vi.fn(), vi.fn(), vi.fn()];
    const unsubscribe = listeners.map((listener) => store.subscribe(listener));
    const dispose = store.start();
    await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(2));
    expect(listeners.every((listener) => listener.mock.calls.length === 1)).toBe(true);
    expect(store.getSnapshot().runtimeAvailable).toBe(true);
    dispose();
    expect(watchSignal?.aborted).toBe(true);
    reply?.({ ok: true, value: { ...directory, cursor: 2 } });
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getSnapshot().runtimeAvailable).toBe(false);
    expect(call).toHaveBeenCalledTimes(2);
    unsubscribe.forEach((dispose) => dispose());
  });

  it("removes stale ownership on transport failure and retries from a fresh directory", async () => {
    vi.useFakeTimers();
    try {
      const call = vi.fn()
        .mockResolvedValueOnce({ ok: true, value: directory })
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockImplementation(() => new Promise(() => {}));
      const store = new AgentDirectoryStore({ call } as never);
      const dispose = store.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot().runtimeAvailable).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(call.mock.calls.map((args) => args[1])).toEqual(["agents/list", "agents/watch", "agents/list"]);
      dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
