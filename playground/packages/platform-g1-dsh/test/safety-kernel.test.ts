import type { Invocation, ToolDescriptor } from "@clawspine/core";
import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "../src/config.js";
import { SafetyHrLivenessGuard } from "../src/safety-hr-liveness.js";
import {
  SafetyIntentKernelGuard,
  UnimplementedSafetyIntentKernel,
  type SafetyExecutionIntent,
  type SafetyIntentKernelPort,
} from "../src/safety-intent-kernel.js";

const invocation: Invocation = {
  commandId: "command-1",
  runId: "run-1",
  robotId: "g1-unit-01",
  principal: { id: "agent:navigation", kind: "agent", roles: ["navigation"] },
  toolName: "walk_to",
  args: { x: 5, y: 0 },
  deadlineMs: 10_000,
  sourceAgentId: "agent:navigation",
  sourceSessionId: "session:navigation",
  priorityTier: "high-reflex",
};

const actuator: ToolDescriptor = {
  name: "walk_to",
  inputSchema: {},
  outputSchema: {},
  classification: "actuate",
  exclusiveResources: ["base"],
  preemptible: true,
  deadlineMs: 10_000,
  isConcurrencySafe: false,
};

describe("local Safety Intent Kernel placeholder", () => {
  it("is explicitly unimplemented and adds no synthetic safety claim", async () => {
    const kernel = new UnimplementedSafetyIntentKernel();
    expect(kernel.status).toBe("unimplemented");
    await expect(kernel.evaluate({} as SafetyExecutionIntent)).resolves.toEqual({ allowed: true });
  });

  it("audits one bounded Low Reflex intent, not its individual control samples", async () => {
    const failStop = vi.fn(async () => {});
    const seen: SafetyExecutionIntent[] = [];
    const rejected: SafetyIntentKernelPort = {
      status: "ready",
      async evaluate(intent) {
        seen.push(intent);
        return { allowed: false, reason: "learned collision risk" };
      },
    };
    await expect(new SafetyIntentKernelGuard(rejected, { failStop }).evaluate(invocation, actuator))
      .resolves.toEqual({ allowed: false, reason: "learned collision risk" });
    expect(seen).toEqual([expect.objectContaining({
      intentId: "command-1",
      runId: "run-1",
      targetKind: "low-reflex",
      toolName: "walk_to",
      args: { x: 5, y: 0 },
      exclusiveResources: ["base"],
    })]);
    expect(failStop).not.toHaveBeenCalled();

    const broken: SafetyIntentKernelPort = {
      status: "ready",
      async evaluate() { throw new Error("kernel unavailable"); },
    };
    await expect(new SafetyIntentKernelGuard(broken, { failStop }).evaluate(invocation, actuator))
      .resolves.toMatchObject({ allowed: false, reason: expect.stringContaining("kernel unavailable") });
    expect(failStop).toHaveBeenCalledOnce();
  });
});

describe("asynchronous Safeguard HR liveness gate", () => {
  it("defaults to a one-second lightweight HR heartbeat deadline", () => {
    const config = resolveConfig();
    expect(config.safetyHrLivenessTimeoutMs).toBe(1_000);
    expect(config.safetyReviewTimeoutMs).toBe(1_000);
    expect(resolveConfig({ safetyReviewTimeoutMs: 10_000 })).toMatchObject({
      safetyReviewTimeoutMs: 10_000,
      safetyHrLivenessTimeoutMs: 1_000,
      activeHealthCheckIntervalMs: 100,
    });
    expect(() => resolveConfig({
      safetyHrLivenessTimeoutMs: 1_000,
      activeHealthCheckIntervalMs: 1_000,
    })).toThrow(/activeHealthCheckIntervalMs must be below/u);
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid configured semantic budget %s",
    (timeout) => {
      expect(() => resolveConfig({ safetyReviewTimeoutMs: timeout })).toThrow(/safetyReviewTimeoutMs/u);
    },
  );

  it("keeps the one-second stale-heartbeat gate with a ten-second semantic budget and no LLM call", async () => {
    const config = resolveConfig({ safetyReviewTimeoutMs: 10_000 });
    let now = 1_500;
    let evidenceAt: number | undefined = 1_000;
    let probeStartedAt: number | undefined;
    const failStop = vi.fn(async () => {});
    const guard = new SafetyHrLivenessGuard(
      () => evidenceAt,
      () => probeStartedAt,
      config.safetyHrLivenessTimeoutMs,
      { failStop },
      () => now,
    );
    await expect(guard.evaluate(invocation, actuator)).resolves.toEqual({ allowed: true });
    now = 2_000;
    await expect(guard.evaluate(invocation, actuator)).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining("stale"),
    });
    expect(failStop).toHaveBeenCalledOnce();

    evidenceAt = undefined;
    now = 2_001;
    probeStartedAt = 1_500;
    await expect(guard.evaluate(invocation, actuator)).resolves.toEqual({ allowed: true });
    now = 2_500;
    await expect(guard.evaluate(invocation, actuator)).resolves.toMatchObject({
      allowed: false,
      reason: expect.stringContaining("has not produced"),
    });
  });
});
