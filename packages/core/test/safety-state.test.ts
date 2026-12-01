import { describe, expect, it } from "vitest";

import {
  RECOVERY_HEALTHY_PROBE_COUNT,
  RECOVERY_IDLE_HOLD_MS,
  RECOVERY_PROBE_INTERVAL_MS,
  SafetyStateMachine,
} from "../src/index.js";
import { descriptor } from "./helpers.js";

const healthyProbe = {
  healthy: true,
  topicsFresh: true,
  resourcesUnlocked: true,
  previousInvocationsStopped: true,
} as const;

describe("SafetyStateMachine", () => {
  it("allows actuation only while ACTIVE but always permits safe classifications", () => {
    const safety = new SafetyStateMachine({ now: () => 10 });

    expect(safety.snapshot.state).toBe("BOOTING");
    expect(safety.evaluate(descriptor()).allowed).toBe(false);
    expect(safety.evaluate(descriptor({ classification: "read" })).allowed).toBe(true);
    expect(safety.evaluate(descriptor({ classification: "idle" })).allowed).toBe(true);
    expect(safety.evaluate(descriptor({ classification: "emergency" })).allowed).toBe(true);

    const active = new SafetyStateMachine({ initialState: "ACTIVE", now: () => 10 });
    expect(active.evaluate(descriptor()).allowed).toBe(true);
  });

  it("requires five one-second healthy probes and a two-second idle hold", () => {
    let now = 0;
    const safety = new SafetyStateMachine({ initialState: "ACTIVE", now: () => now });
    safety.transition({ type: "fail_stop", reason: "topic stale" });

    for (let count = 1; count <= RECOVERY_HEALTHY_PROBE_COUNT; count += 1) {
      const result = safety.recordHealthProbe(healthyProbe);
      expect(result.accepted).toBe(true);
      expect(result.current.consecutiveHealthyProbes).toBe(count);
      if (count < RECOVERY_HEALTHY_PROBE_COUNT) {
        expect(result.current.state).toBe("FAIL_STOP");
        const tooSoon = safety.recordHealthProbe(healthyProbe);
        expect(tooSoon.accepted).toBe(false);
        expect(tooSoon.nextProbeAtMs).toBe(now + RECOVERY_PROBE_INTERVAL_MS);
        now += RECOVERY_PROBE_INTERVAL_MS;
      }
    }

    expect(safety.snapshot.state).toBe("RECOVERING");
    now += RECOVERY_IDLE_HOLD_MS - 1;
    expect(safety.observeRecoveryIdle(true)).toMatchObject({
      accepted: true,
      changed: false,
      remainingIdleMs: 1,
    });
    now += 1;
    expect(safety.observeRecoveryIdle(true).current.state).toBe("ACTIVE");
  });

  it("keeps BOOTING fail-closed until five consecutive validation probes succeed", () => {
    let now = 0;
    const safety = new SafetyStateMachine({ now: () => now });

    for (let count = 1; count <= RECOVERY_HEALTHY_PROBE_COUNT; count += 1) {
      const result = safety.recordBootHealthProbe(healthyProbe);
      expect(result.accepted).toBe(true);
      if (count < RECOVERY_HEALTHY_PROBE_COUNT) {
        expect(result.current).toMatchObject({
          state: "BOOTING",
          consecutiveHealthyProbes: count,
        });
        expect(safety.evaluate(descriptor()).allowed).toBe(false);
        now += RECOVERY_PROBE_INTERVAL_MS;
      }
    }
    expect(safety.snapshot).toMatchObject({
      state: "ACTIVE",
      consecutiveHealthyProbes: 0,
    });
  });

  it("resets boot validation after any unhealthy dependency", () => {
    let now = 0;
    const safety = new SafetyStateMachine({ now: () => now });
    safety.recordBootHealthProbe(healthyProbe);
    now += RECOVERY_PROBE_INTERVAL_MS;
    safety.recordBootHealthProbe(healthyProbe);
    now += RECOVERY_PROBE_INTERVAL_MS;

    safety.recordBootHealthProbe({ ...healthyProbe, resourcesUnlocked: false });
    expect(safety.snapshot).toMatchObject({
      state: "BOOTING",
      consecutiveHealthyProbes: 0,
    });
  });

  it("resets only the healthy streak on a bad probe and never auto-latches ESTOP", () => {
    let now = 0;
    const safety = new SafetyStateMachine({ initialState: "FAIL_STOP", now: () => now });

    for (let count = 0; count < 3; count += 1) {
      safety.recordHealthProbe(healthyProbe);
      now += RECOVERY_PROBE_INTERVAL_MS;
    }
    expect(safety.snapshot.consecutiveHealthyProbes).toBe(3);

    for (let count = 0; count < 10; count += 1) {
      safety.recordHealthProbe({ ...healthyProbe, topicsFresh: false });
      expect(safety.snapshot.state).toBe("FAIL_STOP");
      expect(safety.snapshot.consecutiveHealthyProbes).toBe(0);
      now += RECOVERY_PROBE_INTERVAL_MS;
    }
  });

  it("requires an explicit emergency and a manual reset that returns to BOOTING", () => {
    const safety = new SafetyStateMachine({ initialState: "ACTIVE", now: () => 0 });
    safety.transition({ type: "emergency_stop", reason: "fall detected" });
    expect(safety.snapshot.state).toBe("ESTOP_LATCHED");

    safety.transition({ type: "fail_stop", reason: "software request" });
    expect(safety.snapshot.state).toBe("ESTOP_LATCHED");

    safety.transition({ type: "manual_reset", reason: "physical inspection complete" });
    expect(safety.snapshot.state).toBe("BOOTING");
    expect(safety.evaluate(descriptor()).allowed).toBe(false);
    expect(safety.recordHealthProbe(healthyProbe).accepted).toBe(false);
  });
});
