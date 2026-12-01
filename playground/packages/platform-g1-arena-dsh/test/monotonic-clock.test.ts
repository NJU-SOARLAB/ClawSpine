import { describe, expect, it } from "vitest";
import { monotonicCaptureAgeMs, validateCaptureClock, validateDescriptionClock } from "../src/monotonic-clock.js";
import { ArenaObservationHealth } from "../src/observation-health.js";
import type { ArenaSnapshot } from "../src/backend-port.js";

const identity = { kind: "linux-monotonic" as const, clockId: "test-producer-epoch" };
const description = { ...identity, nowMonotonicMs: 1_050 };
const snapshot = (wall: number, mono: number): ArenaSnapshot => ({
  robotId: "test-g1", sequence: 10, capturedAtMs: wall, clock: { ...identity, capturedMonotonicMs: mono }, simTimeS: 2,
  pose: { frame: "world", position: { x: 0, y: 0, z: 0 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
  joints: {}, objects: {}, streams: [{ name: "rgb", healthy: true, ageMs: 10, maxAgeMs: 2_000 }], episode: null,
});

describe("calibrated same-host acquisition clock", () => {
  it("anchors producer time inside the real request/response interval and pins producer identity", () => {
    expect(validateDescriptionClock(description, 1_000, 1_100)).toEqual(description);
    expect(validateDescriptionClock(description, 1_050, 1_050, identity.clockId)).toEqual(description);
    expect(() => validateDescriptionClock(description, 1_000, 1_100, "previous-producer")).toThrow(/EPOCH_CHANGED/);
  });
  it.each([undefined, { ...description, kind: "wall" }, { ...description, nowMonotonicMs: 999 },
    { ...description, nowMonotonicMs: 1_101 }, { ...description, nowMonotonicMs: NaN },
    { ...description, clockId: "" }, { ...description, nowMonotonicMs: 1_050.1 }])("rejects unsupported or uncalibrated producer clock %j", (clock) => {
    expect(() => validateDescriptionClock(clock, 1_000, 1_100)).toThrow(/CALIBRATION/);
  });
  it("rejects foreign epochs and partially populated capture clocks", () => {
    const clock = { ...identity, capturedMonotonicMs: 1_000 };
    expect(validateCaptureClock(clock, identity.clockId)).toEqual(clock);
    expect(() => validateCaptureClock(clock, "other")).toThrow(/EPOCH_MISMATCH/);
    expect(() => validateCaptureClock(identity, identity.clockId)).toThrow(/INVALID/);
    expect(() => validateCaptureClock({ ...clock, capturedMonotonicMs: Infinity }, identity.clockId)).toThrow(/INVALID/);
  });
  it("UTC rollback or forward adjustment cannot make fresh sensor data stale or future", () => {
    const acquired = snapshot(1_000_000, 1_000);
    expect(ArenaObservationHealth.fresh(acquired, 999_859, 1_010)).toBe(true);
    expect(ArenaObservationHealth.fresh(acquired, 2_000_000, 1_010)).toBe(true);
    expect(acquired.capturedAtMs).toBe(1_000_000); // Never rewrite the original UTC evidence.
  });
  it("a fresh-looking UTC timestamp cannot conceal stale, future or missing monotonic evidence", () => {
    expect(ArenaObservationHealth.fresh(snapshot(100, 1_000), 100, 3_000)).toBe(false);
    expect(ArenaObservationHealth.fresh(snapshot(100, 3_001), 100, 3_000)).toBe(false);
    expect(monotonicCaptureAgeMs(undefined, 3_000)).toBeUndefined();
    expect(monotonicCaptureAgeMs({ ...identity, capturedMonotonicMs: 1_000 }, 2_999)).toBe(1_999);
  });
  it("UTC discontinuity resolves transport only; stale producer measurements still leave the fault latched", () => {
    const health = new ArenaObservationHealth();
    health.failed(new Error("transport unavailable"), true, 1_000_000);
    expect(health.observed(snapshot(1_000_000, 1_000), 999_859, 3_001)).toBe(false);
    expect(health.currentError).toContain("transport unavailable");
    expect(health.observed(snapshot(1_000_000, 3_000), 999_859, 3_001)).toBe(true);
    expect(health.currentError).toBeUndefined();
    expect(health.snapshot().history[0]?.resolvedAtMs).toBe(999_859);
  });
});
