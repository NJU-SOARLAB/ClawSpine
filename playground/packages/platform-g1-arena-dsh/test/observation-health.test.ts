import { describe, expect, it, vi } from "vitest";
import { SafetyStateMachine } from "@clawspine/core";
import type { ArenaSnapshot } from "../src/backend-port.js";
import { ArenaHttpError } from "../src/http-backend.js";
import { ArenaObservationHealth, observeArenaTransport } from "../src/observation-health.js";

function observed(at: number, simTimeS = 0, healthy = true): ArenaSnapshot {
  return { robotId: "fixture", sequence: at, capturedAtMs: at, simTimeS,
    clock: { kind: "linux-monotonic", clockId: "test-clock", capturedMonotonicMs: at },
    pose: { frame: "world", position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
    joints: {}, objects: {}, episode: null,
    streams: [{ name: "rgb", ageMs: 10, maxAgeMs: 2_000, healthy }] };
}

describe("Arena current observation fault lifecycle", () => {
  it("completed old time -> unadmitted preparation 409 -> fresh new time zero resolves current transport only", () => {
    const health = new ArenaObservationHealth();
    expect(health.observed(observed(1_000, 20.5), 1_050, 1_050)).toBe(true);
    expect(health.failed(new ArenaHttpError(409, "/v1/observe"), false, 1_100))
      .toEqual({ failStop: false, expectedPreparation: true });
    expect(health.snapshot()).toMatchObject({ status: "preparing", currentFault: { kind: "preparing" } });
    expect(health.currentError).toBeUndefined();
    expect(health.ready).toBe(false);
    expect(health.observed(observed(1_200, 0), 1_250, 1_250)).toBe(true);
    expect(health.snapshot()).toMatchObject({ status: "healthy", currentFault: null,
      history: [{ kind: "preparing", resolvedAtMs: 1_250, resolution: "fresh-healthy-observation" }] });
    expect(health.currentError).toBeUndefined();
    expect(health.ready).toBe(true);
    expect(health.current()).not.toHaveProperty("history");
    expect(JSON.stringify(health.current())).not.toContain("409");
    expect(health.snapshot().history[0]?.kind).toBe("preparing");
  });

  it.each([400, 409, 500])("HTTP %i during real authority always requests fail-stop and healthy transport cannot clear Safety", async (status) => {
    const health = new ArenaObservationHealth();
    const safety = new SafetyStateMachine();
    const failStop = vi.fn(() => { safety.transition({ type: "fail_stop", reason: "actual active-authority fault" }); });
    await expect(observeArenaTransport({ health, hasAuthority: () => true, now: () => 2_000,
      read: async () => { throw new ArenaHttpError(status, "/v1/observe"); }, failStop }))
      .rejects.toThrow(`ARENA_HTTP_${status}`);
    expect(failStop).toHaveBeenCalledOnce();
    expect(health.current().currentFault?.kind).toBe("transport-error");
    expect(health.currentError).toContain(`ARENA_HTTP_${status}`);
    expect(safety.snapshot.state).toBe("FAIL_STOP");
    const safetyBefore = safety.snapshot;
    const llmFailure = { verdict: "block", reason: "independent semantic issue" };
    await observeArenaTransport({ health, hasAuthority: () => false, now: () => 2_150, monotonicNow: () => 2_150,
      read: async () => observed(2_100), failStop });
    expect(health.snapshot().currentFault).toBeNull();
    expect(health.snapshot().history[0]?.resolvedAtMs).toBe(2_150);
    expect(safety.snapshot).toEqual(safetyBefore);
    expect(llmFailure.verdict).toBe("block");
  });

  it("production read seam rethrows expected preparation without fail-stop, then clears only after fresh success", async () => {
    const health = new ArenaObservationHealth();
    const failStop = vi.fn();
    await expect(observeArenaTransport({ health, hasAuthority: () => false, now: () => 1_000,
      read: async () => { throw new ArenaHttpError(409, "/v1/observe"); }, failStop })).rejects.toThrow("409");
    expect(failStop).not.toHaveBeenCalled();
    expect(health.current().status).toBe("preparing");
    await observeArenaTransport({ health, hasAuthority: () => false, now: () => 1_050, monotonicNow: () => 1_050,
      read: async () => observed(1_025), failStop });
    expect(health.current()).toMatchObject({ status: "healthy", currentFault: null });
    expect(failStop).not.toHaveBeenCalled();
    expect(health.snapshot().history[0]?.resolvedAtMs).toBe(1_050);
  });

  it("unadmitted 400/500 are real current faults; preparing cannot conceal them", () => {
    const health = new ArenaObservationHealth();
    expect(health.failed(new ArenaHttpError(500, "/v1/observe"), false, 1_000).expectedPreparation).toBe(false);
    health.failed(new ArenaHttpError(409, "/v1/observe"), false, 1_010);
    expect(health.currentError).toContain("ARENA_HTTP_500");
    expect(health.ready).toBe(false);
    health.observed(observed(1_100), 1_120, 1_120);
    expect(health.currentError).toBeUndefined();
    expect(health.snapshot().history[0]?.resolvedAtMs).toBe(1_120);
  });

  it("stale, future or unhealthy observations cannot resolve faults", () => {
    const health = new ArenaObservationHealth();
    health.failed(new ArenaHttpError(500, "/v1/observe"), false, 1_000);
    for (const snapshot of [observed(1_000), observed(5_000), observed(3_000, 0, false),
      { ...observed(3_000), streams: [] }]) {
      expect(health.observed(snapshot, 3_100, 3_100)).toBe(false);
      expect(health.currentError).toContain("500");
    }
    expect(health.observed(observed(3_100), 3_110, 3_110)).toBe(true);
  });

  it("retains bounded resolved history and does not treat arbitrary 409 paths as preparation", () => {
    const health = new ArenaObservationHealth();
    for (let index = 0; index < 40; index += 1) {
      const at = 10_000 + index * 100;
      expect(health.failed(new ArenaHttpError(409, "/v1/admit"), false, at).expectedPreparation).toBe(false);
      health.observed(observed(at + 1), at + 2, at + 2);
    }
    expect(health.snapshot().history).toHaveLength(32);
    expect(health.snapshot().history.every((fault) => fault.resolvedAtMs !== undefined)).toBe(true);
    expect(health.snapshot().currentFault).toBeNull();
  });
});
