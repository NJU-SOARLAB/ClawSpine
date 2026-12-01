import { describe, expect, it, vi } from "vitest";
import { RobotDirectoryStore, robotConnected } from "../src/client/robot-directory.js";
import { robotSidebarEntries } from "../src/client/robot-agent-sidebar.js";
import { parseRobotViewDirectory } from "../src/client/rpc.js";
import type { RobotViewDirectory } from "../src/types.js";
import { normalizeTelemetrySnapshot } from "../src/normalize.js";

export function nativeRobots(synchronized = true): RobotViewDirectory {
  return { cursor: 1, generatedAtMs: 100, telemetryAvailable: true,
    nativeSessions: [{ robotId: "g1-sim", sessionId: "native-main" }],
    robots: [normalizeTelemetrySnapshot({ robotId: "g1-sim", revision: 1, capturedAtMs: 99,
      observedAtMs: 100, synchronized, state: { safety_state: "ACTIVE" } })] };
}

describe("platform-owned robot directory", () => {
  it("finds a synchronized robot with an empty HR directory and does not infer connection from safety", () => {
    expect(robotSidebarEntries(nativeRobots(), [])).toMatchObject([
      { robotId: "g1-sim", connected: true, agents: [], nativeSession: { sessionId: "native-main" } },
    ]);
    expect(robotConnected(nativeRobots(false), "g1-sim")).toBe(false);
    expect(robotConnected({ ...nativeRobots(), telemetryAvailable: false }, "g1-sim")).toBe(false);
    expect(robotConnected(nativeRobots(), "not-a-robot")).toBe(false);
  });

  it("accepts optional native binding metadata, rejects malformed bindings, and keeps old servers compatible", () => {
    expect(parseRobotViewDirectory(nativeRobots()).nativeSessions).toHaveLength(1);
    const { nativeSessions: _, ...old } = nativeRobots();
    expect(parseRobotViewDirectory(old)).toEqual(old);
    expect(() => parseRobotViewDirectory({ ...old, nativeSessions: [{ robotId: "g1" }] })).toThrow();
  });

  it("drops connected status on RPC disconnect, retains identity, then reconnects using only robots endpoints", async () => {
    vi.useFakeTimers();
    try {
      let failWatch!: (reason: Error) => void;
      let watchCount = 0;
      const rpc = { call: vi.fn(async (_channel, endpoint) => {
        if (endpoint === "robots/list") return { ok: true, value: nativeRobots() };
        if (++watchCount === 1) return new Promise((_resolve, reject) => { failWatch = reject; });
        return new Promise(() => {});
      }) };
      const store = new RobotDirectoryStore(rpc as never);
      const stop = store.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(robotConnected(store.getSnapshot(), "g1-sim")).toBe(true);
      failWatch(new Error("connection closed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getSnapshot().nativeSessions?.[0]?.sessionId).toBe("native-main");
      expect(robotConnected(store.getSnapshot(), "g1-sim")).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(robotConnected(store.getSnapshot(), "g1-sim")).toBe(true);
      expect(rpc.call.mock.calls.every(([, endpoint]) => String(endpoint).startsWith("robots/"))).toBe(true);
      stop();
      expect(store.getSnapshot().robots).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});
