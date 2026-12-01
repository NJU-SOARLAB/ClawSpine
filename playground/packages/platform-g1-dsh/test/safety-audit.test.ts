import type { Invocation, ToolDescriptor } from "@clawspine/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AsyncSafetyIntentAuditGuard,
  DshSupervisorSafetyAuditPort,
  type DshSafetySupervisorPort,
} from "../src/safety-audit.js";

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("DshSupervisorSafetyAuditPort queue", () => {
  it("rejects a cancelled waiter without dispatching it or letting a later audit jump the queue", async () => {
    const fake = new BlockingSupervisor();
    const port = new DshSupervisorSafetyAuditPort(fake, "g1-unit-01", "hr-safeguard");
    const first = port.audit(actuationRequest("first"));
    await flushMicrotasks();
    expect(fake.calls).toEqual(["first"]);

    const controller = new AbortController();
    const second = port.audit(actuationRequest("second"), controller.signal);
    await flushMicrotasks();
    expect(fake.calls).toEqual(["first"]);
    controller.abort(new Error("caller cancelled"));
    await expect(second).rejects.toMatchObject({ code: "TIMEOUT" });

    fake.release("first");
    await expect(first).resolves.toMatchObject({ auditId: "first", verdict: "allow" });
    await flushMicrotasks();
    expect(fake.calls).toEqual(["first"]);
  });

  it("counts FIFO wait inside the default 1000ms semantic deadline and never dispatches a late waiter", async () => {
    const fake = new BlockingSupervisor();
    const port = new DshSupervisorSafetyAuditPort(fake, "g1-unit-01", "hr-safeguard");
    const first = port.audit(request("first-timeout"));
    const firstOutcome = first.then(
      () => undefined,
      (error: unknown) => error,
    );
    await flushMicrotasks();
    expect(fake.calls).toEqual(["first-timeout"]);

    const second = port.audit(actuationRequest("queued-timeout"));
    const secondOutcome = second.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(await firstOutcome).toMatchObject({ code: "DEFERRED" });
    expect(fake.calls).toEqual(["first-timeout"]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(await secondOutcome).toMatchObject({
      code: "TIMEOUT",
      message: expect.stringContaining("including queue wait"),
    });
    expect(fake.calls).toEqual(["first-timeout"]);

    // The fake deliberately ignores cancellation. Settling it later releases
    // the internal barrier, but the expired waiter must still be skipped.
    fake.release("first-timeout");
    await flushMicrotasks();
    expect(fake.calls).toEqual(["first-timeout"]);
  });

  it.each(["health_probe", "actuation"] as const)(
    "accepts a %s model response after one second under an explicit ten-second review budget",
    async (kind) => {
      const fake = new BlockingSupervisor();
      const port = new DshSupervisorSafetyAuditPort(fake, "g1-unit-01", "hr-safeguard", Date.now, 10_000);
      const input = kind === "health_probe" ? request(kind) : actuationRequest(kind);
      const result = port.audit(input);
      const settled = vi.fn();
      void result.then(settled, settled);
      await vi.advanceTimersByTimeAsync(1_600);
      expect(settled).not.toHaveBeenCalled();
      expect(fake.invocations[0]?.deadlineMs).toBe(10_000);
      fake.release(kind);
      await expect(result).resolves.toMatchObject({ auditId: kind, verdict: "allow" });
    },
  );

  it("caps a longer semantic budget by the physical invocation deadline", async () => {
    const fake = new BlockingSupervisor();
    const port = new DshSupervisorSafetyAuditPort(fake, "g1-unit-01", "hr-safeguard", Date.now, 10_000);
    const input = actuationRequest("short-invocation");
    const result = port.audit({ ...input, invocation: { ...input.invocation, deadlineMs: 750 } });
    const outcome = result.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(750);
    expect(fake.invocations[0]?.deadlineMs).toBe(750);
    expect(await outcome).toMatchObject({ code: "TIMEOUT" });
    fake.release(input.auditId);
    await flushMicrotasks();
  });

  it("does not reset the ten-second semantic budget after FIFO wait", async () => {
    const fake = new BlockingSupervisor();
    const port = new DshSupervisorSafetyAuditPort(fake, "g1-unit-01", "hr-safeguard", Date.now, 10_000);
    const first = port.audit(actuationRequest("first-slow"));
    await vi.advanceTimersByTimeAsync(1_500);
    const second = port.audit(actuationRequest("second-slow"));
    const outcome = second.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(7_500);
    fake.release("first-slow");
    await expect(first).resolves.toMatchObject({ verdict: "allow" });
    await flushMicrotasks();
    expect(fake.invocations[1]?.deadlineMs).toBe(11_500);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(await outcome).toMatchObject({ code: "TIMEOUT" });
    fake.release("second-slow");
    await flushMicrotasks();
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects invalid semantic budget %s",
    (timeout) => {
      expect(() => new DshSupervisorSafetyAuditPort(
        new BlockingSupervisor(), "g1-unit-01", "hr-safeguard", Date.now, timeout,
      )).toThrow(/semantic review timeout/u);
    },
  );
});

describe("asynchronous semantic review guard", () => {
  it.each([750, 20_000])("propagates the smaller semantic/invocation deadline for %s ms", async (deadlineMs) => {
    const fake = new BlockingSupervisor();
    const port = new DshSupervisorSafetyAuditPort(fake, "g1-unit-01", "hr-safeguard", Date.now, 10_000);
    const failStop = vi.fn(async () => {});
    const onAllow = vi.fn();
    const guard = new AsyncSafetyIntentAuditGuard(
      port, { failStop, latchEmergency: vi.fn(async () => {}) }, () => ({}),
      Date.now, undefined, onAllow, 10_000,
    );
    const input = actuationRequest("guard-budget");
    await expect(guard.evaluate({ ...input.invocation, deadlineMs }, input.tool))
      .resolves.toEqual({ allowed: true });
    await flushMicrotasks();
    expect(fake.invocations[0]?.deadlineMs).toBe(Math.min(deadlineMs, 10_000));
    await vi.advanceTimersByTimeAsync(Math.min(deadlineMs, 10_000) - 1);
    expect(failStop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(failStop).toHaveBeenCalledOnce();
    expect(failStop).toHaveBeenCalledWith(expect.stringContaining("Asynchronous Safeguard review failed"));
    expect(onAllow).not.toHaveBeenCalled();
    fake.release(fake.calls[0]!);
    await flushMicrotasks();
    expect(onAllow).not.toHaveBeenCalled();
  });
});

function request(auditId: string) {
  return {
    auditId,
    kind: "health_probe" as const,
    robotId: "g1-unit-01",
    deadlineMs: Date.now() + 10_000,
  };
}

function actuationRequest(auditId: string) {
  const invocation: Invocation = {
    commandId: `command:${auditId}`,
    runId: auditId,
    robotId: "g1-unit-01",
    principal: { id: "agent:test", kind: "agent", roles: ["navigation"] },
    toolName: "turn",
    args: {},
    deadlineMs: Date.now() + 10_000,
    sourceAgentId: "agent:test",
    sourceSessionId: "session:test",
    priorityTier: "high-reflex",
  };
  const tool: ToolDescriptor = {
    name: "turn",
    inputSchema: {},
    outputSchema: {},
    classification: "actuate",
    exclusiveResources: ["base"],
    preemptible: true,
    deadlineMs: 1_000,
    isConcurrencySafe: false,
  };
  return {
    auditId,
    kind: "actuation" as const,
    robotId: "g1-unit-01",
    deadlineMs: Date.now() + 10_000,
    invocation,
    tool,
  };
}

class BlockingSupervisor implements DshSafetySupervisorPort {
  readonly calls: string[] = [];
  readonly invocations: Invocation[] = [];
  readonly #pending = new Map<string, (value: Awaited<ReturnType<DshSafetySupervisorPort["dispatch"]>>) => void>();

  get() {
    return { status: "idle" };
  }

  dispatch(
    _robotId: string,
    _pluginId: string,
    invocation: Invocation,
  ): ReturnType<DshSafetySupervisorPort["dispatch"]> {
    this.calls.push(invocation.runId);
    this.invocations.push(invocation);
    return new Promise((resolve) => {
      this.#pending.set(invocation.runId, resolve);
    });
  }

  release(auditId: string): void {
    const resolve = this.#pending.get(auditId);
    if (resolve === undefined) throw new Error(`no pending audit ${auditId}`);
    this.#pending.delete(auditId);
    resolve({
      status: "succeeded",
      canonicalJson: {
        auditId,
        verdict: "allow",
        reason: "controlled queue test",
        risk: "low",
      },
    });
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}
