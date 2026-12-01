import { describe, expect, it, vi } from "vitest";
import { PrincipalAclGuard, SafetyStateMachine, ToolExecutionService, type Invocation, type ToolHandler } from "@clawspine/core";
import { stableAgentSessionId, type TrustedToolInvocation } from "@clawspine/dsh-runtime";
import type { ManipulationExecutionReceipt, ManipulationPolicyProvenance } from "@clawspine/hr-manipulation";
import { ARENA_DRAIN_PROTOCOL, ARENA_RESOURCES, ArenaCoreReceiptFinalizer, ArenaFinalizationLatch,
  createArenaAdmission, drainJson, type ArenaAdmission, type ArenaGoal, type ArenaPhysicalDrain } from "../src/index.js";

// All measurements, identities and policy provenance in this file are TEST fixtures.
const goal: ArenaGoal = { taskId: "test-box-transfer", objectId: "test-box", sourceId: "test-source", destinationId: "test-destination" };
const policy: ManipulationPolicyProvenance = { provider: "test-offline", model: "test-vla", checkpointSha256: "a".repeat(64),
  controller: "test-controller", embodiment: "test-g1-43dof", executionMode: "test" };
const principal = { id: "test-hr-manipulation", kind: "agent" as const, roles: ["test-manipulation"] };
function scope(overrides: Partial<Invocation> = {}): TrustedToolInvocation {
  return { robotId: "test-robot", pluginId: "hr-manipulation", sessionId: stableAgentSessionId("test-robot", "hr-manipulation"),
    invocation: { robotId: "test-robot", runId: "test-parent-run", commandId: "test-parent-command", principal,
      toolName: "manipulation_goal", args: { goal: { ...goal } }, deadlineMs: Date.now() + 30_000,
      sourceAgentId: "test-mission", sourceSessionId: "test-mission-session", priorityTier: "high-reflex", ...overrides } };
}
function admission(): ArenaAdmission {
  return createArenaAdmission(scope(), { physicalCallId: "test-physical-call", ownerId: "test-host",
    approvedGoal: goal, policy, newEpisodeId: () => "test-episode" });
}
function drain(value: ArenaAdmission): ArenaPhysicalDrain {
  return { protocol: ARENA_DRAIN_PROTOCOL, identity: value.identity, outcome: "completed", controllerQuiescent: true, capturedAtMs: Date.now() };
}
function receipt(value: ArenaAdmission): ManipulationExecutionReceipt {
  return { protocol: "clawspine.manipulation-execution-receipt.v1", runId: value.identity.runId,
    robotId: value.identity.robotId, sourceSessionId: value.identity.sourceSessionId,
    status: "completed", objectId: goal.objectId, sourceId: goal.sourceId, destinationId: goal.destinationId,
    state: { objectPose: { frame: "test-world", position: { x: 1, y: 0, z: 1 }, orientation: { x: 0, y: 0, z: 0, w: 1 } },
      grasp: "released", placement: "at_destination", robotMotion: "stopped" }, policy,
    evidenceRef: "test-evidence-only", episodeId: value.identity.episodeId, physicalInvocationId: value.identity.physicalInvocationId,
    completedAtMs: Date.now(), verification: { graspObserved: true, placementObserved: true, releaseObserved: true,
      robotStopped: true, resourcesReleased: true } };
}
function setup(options: { body?: ToolHandler["execute"]; changeReceipt?: (value: ManipulationExecutionReceipt) => ManipulationExecutionReceipt;
  onAck?: () => Promise<void>; safetyActive?: boolean } = {}) {
  const latch = new ArenaFinalizationLatch();
  const acl = new PrincipalAclGuard({ trustedPrincipals: [principal], grants: [{ principalIds: [principal.id],
    robotIds: ["test-robot"], toolNames: ["execute_manipulation"], classifications: ["actuate"] }] });
  const execution = new ToolExecutionService({ safety: new SafetyStateMachine({ initialState: options.safetyActive === false ? "BOOTING" : "ACTIVE" }),
    guards: [acl, latch] });
  const consumed = new Set<string>();
  const value = admission();
  const acknowledgeCoreRelease = vi.fn(async () => {
    expect(execution.arbitrator.snapshot()).toEqual([]);
    expect(execution.activeCount).toBe(0);
    await options.onAck?.();
    return options.changeReceipt?.(receipt(value)) ?? receipt(value);
  });
  const finalizer = new ArenaCoreReceiptFinalizer({ execution, latch, principal, backend: { acknowledgeCoreRelease },
    claims: { async claim(identity) { if (consumed.has(identity.runId)) return false; consumed.add(identity.runId); return true; } } });
  const body = vi.fn<ToolHandler["execute"]>(async (args, ctx) => {
    const admitted = finalizer.getAdmission(ctx.invocation);
    expect(admitted.identity.runId).toBe("test-parent-run");
    expect(admitted.identity.physicalInvocationId).toBe("test-physical-call");
    // Core additionally owns its implicit non-concurrent-tool lock.
    expect(execution.arbitrator.snapshot()[0]?.resources).toEqual(expect.arrayContaining(["arms", "chassis", "hands"]));
    return options.body?.(args, ctx) ?? drainJson(drain(admitted));
  });
  execution.register({ descriptor: { name: "execute_manipulation", inputSchema: { type: "object" }, outputSchema: { type: "object" },
    classification: "actuate", exclusiveResources: ARENA_RESOURCES, preemptible: true, deadlineMs: 30_000, isConcurrencySafe: false }, execute: body });
  return { execution, finalizer, latch, acknowledgeCoreRelease, body, value };
}

describe("trusted Arena admission", () => {
  it("uses the parent HR identity and accepts immutable Core null-prototype goal maps", () => {
    const trusted = scope();
    trusted.invocation.args.goal = Object.assign(Object.create(null), { destinationId: goal.destinationId,
      sourceId: goal.sourceId, objectId: goal.objectId, taskId: goal.taskId });
    const admitted = createArenaAdmission(trusted, { physicalCallId: "physical", ownerId: "test-host", approvedGoal: goal, policy });
    expect(admitted.identity.runId).toBe("test-parent-run");
    expect(admitted.identity.physicalInvocationId).toBe("physical");
    expect(Object.isFrozen(admitted.goal)).toBe(true);
    expect(admitted.policy.executionMode).toBe("test");
  });
  it("rejects unbound goal/session/robot/entry and already elapsed deadlines", () => {
    for (const override of [ { toolName: "read_pose" }, { robotId: "foreign" },
      { args: { goal: { ...goal, objectId: "model-replacement" } } }, { args: {} }, { deadlineMs: Date.now() - 1 } ]) {
      expect(() => createArenaAdmission(scope(override), { physicalCallId: "physical", ownerId: "test-host", approvedGoal: goal, policy })).toThrow();
    }
    expect(() => createArenaAdmission({ ...scope(), sessionId: stableAgentSessionId("foreign", "hr-manipulation") },
      { physicalCallId: "physical", ownerId: "test-host", approvedGoal: goal, policy })).toThrow(/PARENT_GOAL/);
  });
});

describe("real Core two-phase finalization with test-only backend evidence", () => {
  it("preserves physical failure while releasing the latch only after measured drain and Core acknowledgement", async () => {
    const fixture = setup({ body: async () => drainJson({ ...drain(fixture.value), outcome: "failed" }),
      changeReceipt: (value) => ({ ...value, status: "failed", state: { objectPose: value.state.objectPose,
        grasp: "unknown", placement: "unknown", robotMotion: "stopped" },
        verification: { graspObserved: false, placementObserved: false, releaseObserved: false,
          robotStopped: true, resourcesReleased: true } }) });
    const result = await fixture.finalizer.execute(fixture.value, new AbortController().signal);
    expect(result.status).toBe("failed");
    expect(result.verification.graspObserved).toBe(false);
    expect(fixture.acknowledgeCoreRelease).toHaveBeenCalledOnce();
    expect(fixture.execution.arbitrator.snapshot()).toEqual([]);
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/ALREADY_CONSUMED/);
    fixture.execution.dispose();
  });
  it("cannot upgrade a failed physical drain into a successful backend receipt", async () => {
    const fixture = setup({ body: async () => drainJson({ ...drain(fixture.value), outcome: "failed" }) });
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/RECEIPT_BINDING_MISMATCH/);
    expect(fixture.finalizer.get(fixture.value.identity.runId)).toBeUndefined();
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/BUSY_OR_UNDRAINED/);
    fixture.execution.dispose();
  });
  it("holds chassis/arms/hands inside the handler and only acknowledges after Core release", async () => {
    const fixture = setup();
    const result = await fixture.finalizer.execute(fixture.value, new AbortController().signal);
    expect(result).toMatchObject({ runId: "test-parent-run", physicalInvocationId: "test-physical-call", policy: { executionMode: "test" } });
    expect(fixture.body).toHaveBeenCalledTimes(1);
    expect(fixture.acknowledgeCoreRelease).toHaveBeenCalledTimes(1);
    expect(fixture.finalizer.get("test-parent-run")).toBe(result);
    expect(Object.isFrozen(result.verification)).toBe(true);
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/ALREADY_CONSUMED/);
    expect(fixture.body).toHaveBeenCalledTimes(1);
    fixture.execution.dispose();
  });
  it("does not bypass Core BOOTING safety even with a typed admission", async () => {
    const fixture = setup({ safetyActive: false });
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/CORE_REJECTED/);
    expect(fixture.body).not.toHaveBeenCalled();
    expect(fixture.acknowledgeCoreRelease).not.toHaveBeenCalled();
    fixture.execution.dispose();
  });
  it("refuses model-shaped physical arguments without a host pending admission", async () => {
    const fixture = setup();
    const result = await fixture.execution.execute({ ...scope().invocation, commandId: "forged-physical",
      principal, toolName: "execute_manipulation", args: { goal: { ...goal }, runId: "test-parent-run" } });
    expect(result).toMatchObject({ status: "failed", reason: "ARENA_CORE_ADMISSION_UNBOUND" });
    expect(fixture.acknowledgeCoreRelease).not.toHaveBeenCalled();
    expect(fixture.finalizer.get("test-parent-run")).toBeUndefined();
    fixture.execution.dispose();
  });
  it("atomically refuses the whole episode when even one required resource is already owned", async () => {
    const fixture = setup();
    const owner = await fixture.execution.arbitrator.acquire({ commandId: "test-existing-hand-owner",
      priorityTier: "safety", resources: ["hands"], preemptible: false });
    expect(owner.status).toBe("granted");
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/CORE_REJECTED/);
    expect(fixture.execution.arbitrator.holder("chassis")).toBeUndefined();
    expect(fixture.execution.arbitrator.holder("arms")).toBeUndefined();
    expect(fixture.body).not.toHaveBeenCalled();
    expect(fixture.acknowledgeCoreRelease).not.toHaveBeenCalled();
    if (owner.status === "granted") owner.lease.release();
    fixture.execution.dispose();
  });
  it("retains leases on cancel until the cooperative physical handler really drains, never publishes success", async () => {
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const began = new Promise<void>((resolve) => { started = resolve; });
    const fixture = setup({ body: async () => { started(); await waiting; return drainJson(drain(fixture.value)); } });
    const controller = new AbortController();
    const operation = fixture.finalizer.execute(fixture.value, controller.signal);
    await began;
    controller.abort(new Error("test native Web Stop"));
    expect(fixture.execution.arbitrator.activeCount).toBe(1);
    expect(fixture.acknowledgeCoreRelease).not.toHaveBeenCalled();
    release();
    await expect(operation).rejects.toThrow(/CORE_ABORTED/);
    expect(fixture.execution.arbitrator.activeCount).toBe(0);
    expect(fixture.finalizer.get("test-parent-run")).toBeUndefined();
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/BUSY_OR_UNDRAINED/);
    fixture.execution.dispose();
  });
  it("keeps the finalization latch across the post-Core acknowledgement gap", async () => {
    let resolveAck!: () => void, announceAck!: () => void;
    const ackStarted = new Promise<void>((resolve) => { announceAck = resolve; });
    const ackPending = new Promise<void>((resolve) => { resolveAck = resolve; });
    const fixture = setup({ onAck: async () => { announceAck(); await ackPending; } });
    const operation = fixture.finalizer.execute(fixture.value, new AbortController().signal);
    await ackStarted;
    const foreign = await fixture.execution.execute({ ...scope().invocation, runId: "test-other", commandId: "test-other",
      principal, toolName: "execute_manipulation" });
    expect(foreign).toMatchObject({ status: "rejected", errorCode: "POLICY_REJECTED" });
    resolveAck();
    await operation;
    fixture.execution.dispose();
  });
  it.each(["wrong-identity", "stale", "not-stopped"])("rejects %s physical drain before receipt acknowledgement", async (failure) => {
    const fixture = setup({ body: async () => {
      const value = drain(fixture.value);
      return drainJson({ ...value, ...(failure === "wrong-identity" ? { identity: { ...value.identity, runId: "foreign" } }
        : failure === "stale" ? { capturedAtMs: Date.now() - 1_001 } : { controllerQuiescent: false }) });
    } });
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow(/PHYSICAL_DRAIN_UNVERIFIED/);
    expect(fixture.acknowledgeCoreRelease).not.toHaveBeenCalled();
    fixture.execution.dispose();
  });
  it.each(["wrong-run", "wrong-policy", "missing-grasp", "wrong-pose"])("rejects backend receipt %s", async (failure) => {
    const fixture = setup({ changeReceipt: (value) => failure === "wrong-run" ? { ...value, runId: "foreign" }
      : failure === "wrong-policy" ? { ...value, policy: { ...policy, executionMode: "live" } }
        : failure === "missing-grasp" ? { ...value, verification: { ...value.verification, graspObserved: false } }
          : { ...value, state: { ...value.state, objectPose: null } } });
    await expect(fixture.finalizer.execute(fixture.value, new AbortController().signal)).rejects.toThrow();
    expect(fixture.acknowledgeCoreRelease).toHaveBeenCalledTimes(1);
    expect(fixture.finalizer.get("test-parent-run")).toBeUndefined();
    fixture.execution.dispose();
  });
});
