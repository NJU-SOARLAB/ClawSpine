import { describe, expect, it } from "vitest";
import { ARENA_DRAIN_PROTOCOL, type ArenaEpisodeIdentity, type ArenaPhysicalDrain } from "../src/backend-port.js";
import { ArenaLifecycleFaults, awaitMeasuredArenaDrain } from "../src/lifecycle-faults.js";

const identity: ArenaEpisodeIdentity = { robotId: "g1", ownerId: "host", runId: "run", sourceSessionId: "session",
  episodeId: "episode", physicalInvocationId: "physical" };
const drain = (): ArenaPhysicalDrain => ({ protocol: ARENA_DRAIN_PROTOCOL, identity,
  outcome: "failed", controllerQuiescent: true, capturedAtMs: 100 });
const recovered = { state: "ACTIVE", canary: true, observationReady: true, resourcesUnlocked: true, controllerIdle: true };

describe("identity-scoped current lifecycle faults", () => {
  it("resolves a real pending-drain failure only after matching measured drain; keeps Safety failure", async () => {
    const faults = new ArenaLifecycleFaults(() => 100);
    faults.set("safety", "Actual asynchronous risk block");
    const states: ReturnType<ArenaLifecycleFaults["current"]>[] = [];
    let calls = 0;
    const result = await awaitMeasuredArenaDrain(identity, { faults,
      read: async () => { if (++calls === 1) throw new Error("ARENA_PHYSICAL_DRAIN_TIMEOUT"); return drain(); },
      retry: async () => undefined, changed: () => { states.push(faults.current()); } });
    expect(calls).toBe(2); expect(result.outcome).toBe("failed");
    expect(states[0]?.drain?.reason).toContain("ARENA_DRAIN_PENDING");
    expect(faults.current().drain).toBeUndefined();
    expect(faults.safetyMessage()).toBe("Actual asynchronous risk block");
    expect(faults.diagnostics().history.some(x => x.channel === "drain" && x.closedAs === "resolved")).toBe(true);
  });
  it("never accepts a foreign or nonquiescent drain", async () => {
    const faults = new ArenaLifecycleFaults(); let calls = 0;
    const result = await awaitMeasuredArenaDrain(identity, { faults, retry: async () => undefined,
      read: async () => ++calls === 1 ? { ...drain(), identity: { ...identity, episodeId: "foreign" } }
        : calls === 2 ? { ...drain(), controllerQuiescent: false } : drain() });
    expect(calls).toBe(3); expect(result.identity).toEqual(identity); expect(faults.currentMessage()).toBeUndefined();
  });
  it("does not let another episode clear a drain fault", () => {
    const faults = new ArenaLifecycleFaults(); faults.set("drain", "pending", "episode:physical");
    expect(faults.resolve("drain", "other:physical")).toBe(false);
    expect(faults.current().drain).toBeDefined();
  });
  it("requires real recovery conditions and the exact Safety fault generation", () => {
    const faults = new ArenaLifecycleFaults(); const id = faults.set("safety", "risk");
    for (const key of ["canary", "observationReady", "resourcesUnlocked", "controllerIdle"] as const) {
      expect(faults.resolveSafetyAfterRecovery(id, { ...recovered, [key]: false })).toBe(false);
    }
    for (const state of ["FAIL_STOP", "RECOVERING", "ESTOP", "BOOTING"]) {
      expect(faults.resolveSafetyAfterRecovery(id, { ...recovered, state })).toBe(false);
    }
    const newer = faults.set("safety", "risk");
    expect(newer).not.toBe(id);
    expect(faults.resolveSafetyAfterRecovery(id, recovered)).toBe(false);
    expect(faults.resolveSafetyAfterRecovery(newer, recovered)).toBe(true);
    expect(faults.currentMessage()).toBeUndefined();
  });
  it("keeps resolved history outside current semantic evidence and bounds it", () => {
    const faults = new ArenaLifecycleFaults();
    for (let i = 0; i < 50; i++) { faults.set("processing", `temporary ${i}`); faults.resolve("processing"); }
    expect(faults.diagnostics().history).toHaveLength(32);
    expect(faults.current()).toEqual({});
    faults.noteDiagnostic("late notification");
    expect(faults.currentMessage()).toBeUndefined();
  });
  it("a telemetry callback error cannot relabel a measured drain as unverified", async () => {
    const faults = new ArenaLifecycleFaults();
    const result = await awaitMeasuredArenaDrain(identity, { faults, read: async () => drain(),
      changed: () => { throw new Error("display failure"); } });
    expect(result.controllerQuiescent).toBe(true);
    expect(faults.currentMessage()).toBeUndefined();
    expect(faults.diagnostics().history[0]?.reason).toContain("display failure");
  });
});
