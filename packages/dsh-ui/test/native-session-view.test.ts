import { sessionList } from "./session-list-fixture.js";
import { describe, expect, it, vi } from "vitest";
import { installNativeRobotAutoOpen, installNativeSessionAutoOpen, nativeSessionTargets, parseNativeSessionFragment } from "../src/client/native-session-view.js";
import type { RobotViewDirectory } from "../src/types.js";
import { normalizeTelemetrySnapshot } from "../src/normalize.js";

function rootFixture() {
  const snapshot: { phase: string; byId: Record<string, object>; current?: string } = { phase: "pending", byId: {} };
  let directory: RobotViewDirectory = { cursor: 0, generatedAtMs: 0, telemetryAvailable: false, robots: [] };
  const sessionListeners = new Set<() => void>(), robotListeners = new Set<() => void>();
  const emitSessions = () => { for (const cb of sessionListeners) cb(); };
  const open = vi.fn((id: string) => { snapshot.current = id; emitSessions(); });
  return {
    snapshot, open, emitSessions,
    ctx: { uiWorkspace: { openSession: open }, sessions: { open, list: { getSnapshot: () => sessionList(snapshot),
      subscribe: (cb: () => void) => { sessionListeners.add(cb); return () => sessionListeners.delete(cb); } } } },
    robots: { getSnapshot: () => directory,
      subscribe: (cb: () => void) => { robotListeners.add(cb); return () => robotListeners.delete(cb); } },
    setRobots(telemetryAvailable: boolean, synchronized = true) {
      directory = { cursor: directory.cursor + 1, generatedAtMs: 100, telemetryAvailable,
        nativeSessions: [{ robotId: "g1-sim", sessionId: "native-main" }],
        robots: [normalizeTelemetrySnapshot({ robotId: "g1-sim", revision: 1, capturedAtMs: 100,
          observedAtMs: 100, synchronized, state: { safety_state: "ACTIVE" } })] };
      for (const cb of robotListeners) cb();
    },
  };
}

describe("ordinary native Session robot presentation", () => {
  it("opens from a fragment-free root after telemetry and the real Session have independently synchronized", () => {
    const f = rootFixture();
    const stop = installNativeRobotAutoOpen(f.ctx as never, f.robots);
    f.setRobots(true);
    f.snapshot.phase = "ready"; f.emitSessions();
    expect(f.open).not.toHaveBeenCalled();
    f.snapshot.byId["native-main"] = {}; f.emitSessions();
    expect(f.open).toHaveBeenCalledExactlyOnceWith("native-main");
    f.setRobots(false); f.setRobots(true);
    expect(f.open).toHaveBeenCalledTimes(1);
    stop();
  });

  it("waits for actual synchronized telemetry, not Safety ACTIVE or just a known binding", () => {
    const f = rootFixture();
    f.snapshot.phase = "ready"; f.snapshot.byId["native-main"] = {};
    const stop = installNativeRobotAutoOpen(f.ctx as never, f.robots);
    f.setRobots(false); f.setRobots(true, false);
    expect(f.open).not.toHaveBeenCalled();
    f.setRobots(true);
    expect(f.open).toHaveBeenCalledOnce();
    stop();
  });

  it("never redirects a manual coding/new selection on late discovery or reconnection", () => {
    for (const selectedBeforeDiscovery of [true, false]) {
      const f = rootFixture();
      f.snapshot.phase = "ready"; f.snapshot.byId["native-main"] = {};
      const stop = installNativeRobotAutoOpen(f.ctx as never, f.robots);
      if (!selectedBeforeDiscovery) f.setRobots(true);
      f.snapshot.current = "coding"; f.emitSessions();
      delete f.snapshot.current; f.emitSessions();
      f.setRobots(false); f.setRobots(true);
      expect(f.open).toHaveBeenCalledTimes(selectedBeforeDiscovery ? 0 : 1);
      expect(f.snapshot.current).toBeUndefined();
      stop();
    }
  });

  it("gives explicit links priority and invalid links never select a different Host default", () => {
    const f = rootFixture(); f.setRobots(true);
    expect(nativeSessionTargets(f.robots.getSnapshot(), { robotId: "other", sessionId: "recording" }))
      .toEqual([{ robotId: "other", sessionId: "recording" }]);
    f.snapshot.phase = "ready"; f.snapshot.byId["native-main"] = {};
    installNativeRobotAutoOpen(f.ctx as never, f.robots, null)();
    expect(f.open).not.toHaveBeenCalled();
  });

  it("keeps intentional New Session empty on refresh after the one-time native bootstrap", () => {
    let saved: string | undefined;
    const memory = { read: () => saved, write: (id: string) => { saved = id; } };
    const initial = rootFixture(); initial.snapshot.phase = "ready";
    initial.snapshot.byId["native-main"] = {}; initial.setRobots(true);
    installNativeRobotAutoOpen(initial.ctx as never, initial.robots, undefined, memory)();
    expect(initial.open).toHaveBeenCalledOnce();
    const refresh = rootFixture(); refresh.snapshot.phase = "ready";
    refresh.snapshot.byId["native-main"] = {}; refresh.setRobots(true);
    installNativeRobotAutoOpen(refresh.ctx as never, refresh.robots, undefined, memory)();
    expect(refresh.open).not.toHaveBeenCalled();
    expect(refresh.snapshot.current).toBeUndefined();
  });
  it("parses an explicit Session/robot without adding an HR identity", () => {
    expect(parseNativeSessionFragment("#clawspine-session=real-uuid&clawspine-robot=g1-sim"))
      .toEqual({ sessionId: "real-uuid", robotId: "g1-sim" });
    expect(parseNativeSessionFragment("#clawspine-agent=mission-operator&clawspine-robot=g1")).toBeUndefined();
    for (const value of ["#clawspine-session=real-uuid", "#clawspine-session=one&clawspine-session=two&clawspine-robot=g1",
      "#clawspine-session=one&clawspine-robot=g1&clawspine-agent=hr", "#clawspine-session=%2Fother&clawspine-robot=g1"]) {
      expect(parseNativeSessionFragment(value)).toBeNull();
    }
  });

  it("waits for the real native Session, opens once, and has no roster or command service", () => {
    const snapshot: { phase: string; byId: Record<string, object>; current?: string } = { phase: "pending", byId: {} };
    const listeners = new Set<() => void>();
    const open = vi.fn((id: string) => { snapshot.current = id; for (const cb of listeners) cb(); });
    const ctx = { uiWorkspace: { openSession: open }, sessions: { open, list: { getSnapshot: () => sessionList(snapshot),
      subscribe: (callback: () => void) => { listeners.add(callback); return () => { listeners.delete(callback); }; } } } };
    const dispose = installNativeSessionAutoOpen(ctx as never, { sessionId: "native-main", robotId: "g1-sim" });
    snapshot.phase = "ready"; for (const cb of listeners) cb();
    expect(open).not.toHaveBeenCalled();
    snapshot.byId["native-main"] = {}; for (const cb of listeners) cb();
    expect(open).toHaveBeenCalledExactlyOnceWith("native-main");
    for (const cb of listeners) cb(); expect(open).toHaveBeenCalledTimes(1);
    dispose(); expect(listeners.size).toBe(0);
  });

  it("does not override an existing human session selection", () => {
    const open = vi.fn();
    const ctx = { uiWorkspace: { openSession: open }, sessions: { open, list: { getSnapshot: () => sessionList({ phase: "ready", current: "other", byId: { target: {} } }),
      subscribe: () => () => {} } } };
    installNativeSessionAutoOpen(ctx as never, { sessionId: "target", robotId: "g1" })();
    expect(open).not.toHaveBeenCalled();
  });
});
