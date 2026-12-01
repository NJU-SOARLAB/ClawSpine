import { describe, expect, it } from "vitest";

import { Arbitrator, PRIORITY_TIER_RANK } from "../src/index.js";

describe("Arbitrator", () => {
  it("keeps the fixed trusted tier-to-rank mapping", () => {
    expect(PRIORITY_TIER_RANK).toEqual({
      emergency: 0,
      safety: 10,
      operator: 20,
      "low-reflex": 30,
      mission: 40,
      "high-reflex": 50,
      background: 60,
    });
  });

  it("atomically grants multiple resources and releases all of them", async () => {
    const arbitrator = new Arbitrator();
    const result = await arbitrator.acquire({
      commandId: "first",
      priorityTier: "mission",
      resources: ["arm", "base", "arm"],
      preemptible: true,
    });
    expect(result.status).toBe("granted");
    if (result.status !== "granted") return;

    expect(result.lease.resources).toEqual(["arm", "base"]);
    expect(arbitrator.holder("arm")).toBe("first");
    result.lease.release();
    expect(result.lease.released).toBe(true);
    expect(arbitrator.activeCount).toBe(0);
    expect(arbitrator.holder("base")).toBeUndefined();
  });

  it("uses smaller tier ranks for preemption and waits for the old holder to drain", async () => {
    const arbitrator = new Arbitrator();
    const low = await arbitrator.acquire({
      commandId: "mission",
      priorityTier: "mission",
      resources: ["base"],
      preemptible: true,
    });
    expect(low.status).toBe("granted");
    if (low.status !== "granted") return;

    let highSettled = false;
    const highPromise = arbitrator.acquire({
      commandId: "safety",
      priorityTier: "safety",
      resources: ["base"],
      preemptible: true,
    });
    void highPromise.then(() => {
      highSettled = true;
    });
    await Promise.resolve();
    expect(low.lease.signal.aborted).toBe(true);
    expect(low.lease.signal.reason).toEqual({
      code: "PREEMPTED",
      message: "Preempted by higher-priority command 'safety'",
      byCommandId: "safety",
    });
    expect(highSettled).toBe(false);
    expect(arbitrator.holder("base")).toBe("mission");

    low.lease.release();
    const high = await highPromise;
    expect(high.status).toBe("granted");
    expect(arbitrator.holder("base")).toBe("safety");
  });

  it("preserves first-come-first-served order for equal tiers", async () => {
    const arbitrator = new Arbitrator();
    await arbitrator.acquire({
      commandId: "first",
      priorityTier: "operator",
      resources: ["arm"],
      preemptible: true,
    });

    const second = await arbitrator.acquire({
      commandId: "second",
      priorityTier: "operator",
      resources: ["arm"],
      preemptible: true,
    });
    expect(second).toMatchObject({
      status: "rejected",
      code: "RESOURCE_LOCKED",
      holderCommandId: "first",
    });
    expect(arbitrator.holder("arm")).toBe("first");
  });

  it("never preempts a non-preemptible holder", async () => {
    const arbitrator = new Arbitrator();
    await arbitrator.acquire({
      commandId: "deterministic-reflex",
      priorityTier: "background",
      resources: ["base"],
      preemptible: false,
    });
    const emergency = await arbitrator.acquire({
      commandId: "emergency",
      priorityTier: "emergency",
      resources: ["base"],
      preemptible: true,
    });

    expect(emergency).toMatchObject({ status: "rejected", code: "RESOURCE_LOCKED" });
    expect(arbitrator.holder("base")).toBe("deterministic-reflex");
  });

  it("returns the same active lease for an idempotent request and rejects conflicts", async () => {
    const arbitrator = new Arbitrator();
    const request = {
      commandId: "same-id",
      priorityTier: "high-reflex" as const,
      resources: ["camera"],
      preemptible: true,
    };
    const first = await arbitrator.acquire(request);
    const duplicate = await arbitrator.acquire(request);
    expect(first.status).toBe("granted");
    expect(duplicate.status).toBe("granted");
    if (first.status === "granted" && duplicate.status === "granted") {
      expect(duplicate.lease).toBe(first.lease);
    }

    await expect(
      arbitrator.acquire({ ...request, resources: ["camera", "arm"] }),
    ).resolves.toMatchObject({ status: "rejected", code: "COMMAND_ID_CONFLICT" });
  });

  it("cancellation requests do not release a lease before holder drain", async () => {
    const arbitrator = new Arbitrator();
    const result = await arbitrator.acquire({
      commandId: "physical-action",
      priorityTier: "mission",
      resources: ["arm"],
      preemptible: true,
    });
    expect(result.status).toBe("granted");
    if (result.status !== "granted") return;

    arbitrator.cancel("physical-action");
    expect(result.lease.signal.aborted).toBe(true);
    expect(result.lease.released).toBe(false);
    expect(arbitrator.holder("arm")).toBe("physical-action");

    result.lease.release();
    expect(result.lease.released).toBe(true);
    expect(arbitrator.holder("arm")).toBeUndefined();
  });
});
