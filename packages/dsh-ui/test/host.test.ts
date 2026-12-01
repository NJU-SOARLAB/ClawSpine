import { describe, expect, it, vi } from "vitest";
import { createRobotViewRpcHandler, RobotViewHost } from "../src/host.js";
import type {
  ClawSpineTelemetryPort,
  RobotTelemetryPortSnapshot,
} from "../src/telemetry-port.js";

function snapshot(revision: number): RobotTelemetryPortSnapshot {
  return {
    robotId: "g1",
    revision,
    state: { safety_state: "ACTIVE" },
    capturedAtMs: 100 + revision,
    observedAtMs: 110 + revision,
    synchronized: true,
  };
}

function fakePort(initial: RobotTelemetryPortSnapshot[] = []) {
  const values = new Map(initial.map((value) => [value.robotId, value]));
  const listeners = new Set<(value: RobotTelemetryPortSnapshot) => void>();
  const unsubscribe = vi.fn();
  const port: ClawSpineTelemetryPort = {
    listRobotIds: () => [...values.keys()],
    getSnapshot: (robotId) => values.get(robotId),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    },
  };
  return {
    port,
    unsubscribe,
    listenerCount: () => listeners.size,
    emit(value: RobotTelemetryPortSnapshot) {
      values.set(value.robotId, value);
      for (const listener of listeners) listener(value);
    },
  };
}

describe("RobotViewHost", () => {
  it("publishes a native Session binding alongside real telemetry without an HR runtime", async () => {
    const telemetry = fakePort([snapshot(1)]);
    const host = new RobotViewHost();
    host.attach(telemetry.port);
    const detach = host.attachNativeSession({ getSessionBinding: () => ({ robotId: "g1", sessionId: "native-main" }) });
    const handler = createRobotViewRpcHandler(host);
    const signal = new AbortController().signal;
    await expect(handler("robots/list", {}, signal)).resolves.toMatchObject({ ok: true, value: {
      telemetryAvailable: true, robots: [{ robotId: "g1", synchronized: true }],
      nativeSessions: [{ robotId: "g1", sessionId: "native-main" }],
    } });
    await expect(handler("agents/list", {}, signal)).resolves.toMatchObject({ ok: true, value: { runtimeAvailable: false, agents: [] } });
    const pending = host.waitForChange(host.cursor);
    detach();
    await expect(pending).resolves.not.toHaveProperty("nativeSessions");
    host.dispose();
  });
  it("subscribes once, long-polls changes, ignores stale revisions, and detaches cleanly", async () => {
    const telemetry = fakePort([snapshot(1)]);
    const host = new RobotViewHost({ now: () => 500 });
    const detach = host.attach(telemetry.port);
    expect(host.directory()).toMatchObject({ cursor: 1, telemetryAvailable: true, generatedAtMs: 500 });
    expect(telemetry.listenerCount()).toBe(1);

    const pending = host.waitForChange(host.cursor, undefined, 1_000);
    telemetry.emit(snapshot(2));
    await expect(pending).resolves.toMatchObject({ cursor: 2 });
    telemetry.emit(snapshot(1));
    expect(host.cursor).toBe(2);

    detach();
    expect(host.telemetryAvailable).toBe(false);
    expect(telemetry.listenerCount()).toBe(0);
    expect(telemetry.unsubscribe).toHaveBeenCalledOnce();
    host.dispose();
  });

  it("validates JSON RPC payloads and cancels watches without leaking waiters", async () => {
    const host = new RobotViewHost();
    const handler = createRobotViewRpcHandler(host);
    const liveSignal = new AbortController().signal;
    await expect(handler("robots/watch", { cursor: -1 }, liveSignal)).resolves.toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });
    await expect(handler("missing", {}, liveSignal)).resolves.toMatchObject({
      ok: false,
      error: { code: "bad-request" },
    });

    const controller = new AbortController();
    const pending = handler("robots/watch", { cursor: 0, timeoutMs: 1_000 }, controller.signal);
    controller.abort(new Error("closed"));
    await expect(pending).resolves.toMatchObject({ ok: false, error: { code: "cancelled" } });
    host.dispose();
  });
});
