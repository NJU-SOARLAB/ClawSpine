import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { installManagedAgentModelControl, managedModelLabel } from "../src/client/managed-agent-model.js";

describe("managed robot model control", () => {
  it("shows the Host's next native model projection rather than a default provider guess", () => {
    expect(managedModelLabel(undefined, "vision")).toBe("vision · 模型同步中");
    expect(managedModelLabel({
      lastUsed: { provider: "old", model: "old-model" },
      next: { provider: "vision", model: "correct-vision-model" },
    }, "vision")).toBe("correct-vision-model");
  });

  it("owns only the managed Session model seat, yields to coding, and disposes listeners", () => {
    let current = "robot-agent";
    let notify = () => {};
    const dispose = vi.fn();
    const unsubscribe = vi.fn();
    const register = vi.fn(() => dispose);
    const unload = installManagedAgentModelControl({
      slots: { register },
      sessions: { list: {
        getSnapshot: () => sessionList({ current }),
        subscribe(listener: () => void) { notify = listener; return unsubscribe; },
      } },
    } as never, {
      getSnapshot: () => ({
        cursor: 1, runtimeAvailable: true, generatedAtMs: 0,
        agents: [{ sessionId: "robot-agent", modelRole: "fast-safety" }] as never,
      }),
      subscribe: () => unsubscribe,
    });
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ name: "conversation.input.model" }), expect.any(Function));
    notify();
    expect(register).toHaveBeenCalledOnce();
    current = "coding";
    notify();
    expect(dispose).toHaveBeenCalledOnce();
    unload();
    expect(dispose).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledTimes(2);
  });
});
