import { describe, expect, it, vi } from "vitest";
import { SafetyStateMachine, ToolExecutionService, type Principal, type ToolDescriptor } from "@clawspine/core";
import { stableAgentSessionId, type TrustedToolInvocation } from "@clawspine/dsh-runtime";
import { createNativeSimAdmission, createSimAdmission, SIM_DRAIN_FEEDBACK_MS, UnifiedSimExecution, type SimExecutionScope } from "../src/unified-execution.js";
import { parseSkillArguments, UNIFIED_DRAIN_PROTOCOL, type SimAdmission, type SimBackend, type SimDrain } from "../src/unified-contract.js";
import { ArenaHttpError } from "../src/http-backend.js";
import { createUnifiedSimAcl, wholeBodySkillParameters } from "../src/unified-platform.js";

// Fake body only. These tests never claim simulator, policy, or benchmark success.
function scope(pluginId = "hr-manipulation"): TrustedToolInvocation {
  return { robotId: "test-g1", pluginId, sessionId: stableAgentSessionId("test-g1", pluginId), invocation: {
    robotId: "test-g1", runId: "test-hr-turn", commandId: "test-parent", toolName: pluginId === "hr-navigation" ? "navigation_goal" : pluginId === "hr-whole-body" ? "whole_body_goal" : "manipulation_goal",
    args: { intent: "Tidy this work area" }, deadlineMs: Date.now() + 90_000, principal: { id: "test-mission", kind: "agent", roles: [] } as Principal,
    sourceAgentId: "mission-agent", sourceSessionId: "test-mission", priorityTier: "high-reflex" } };
}
function setup(options: { booting?: boolean; executeError?: Error; drainGate?: Promise<void>; outcome?: "stopped" | "failed" | "cancelled" } = {}) {
  const core = new ToolExecutionService({ safety: new SafetyStateMachine({ initialState: options.booting ? "BOOTING" : "ACTIVE" }) });
  let admitted: SimAdmission | undefined;
  const drain = (): SimDrain => ({ protocol: UNIFIED_DRAIN_PROTOCOL, identity: admitted!.identity, controllerQuiescent: true,
    outcome: options.outcome ?? "stopped", capturedAtMs: Date.now(), executionId: admitted!.identity.episodeId,
    evidenceRef: "test-only/observations.jsonl", measurements: { simulatedTestOnly: true, physicsSteps: 3 } });
  const backend = {
    execute: vi.fn(async (input: SimAdmission) => {
      expect(core.arbitrator.holder("chassis")).toBe(input.identity.physicalInvocationId);
      expect(core.arbitrator.holder("arms")).toBe(input.identity.physicalInvocationId);
      expect(core.arbitrator.holder("hands")).toBe(input.identity.physicalInvocationId);
      admitted = input;
      if (options.executeError) throw options.executeError;
      return { identity: input.identity, state: "active" };
    }),
    control: vi.fn(async () => ({ identity: admitted!.identity, state: "stopping" })),
    drain: vi.fn(async () => { await options.drainGate; return drain(); }),
    acknowledgeCoreRelease: vi.fn(async () => { expect(core.arbitrator.snapshot()).toEqual([]); expect(core.activeCount).toBe(0);
      return { ...drain(), resourcesReleased: true }; }),
  } as unknown as SimBackend;
  const claimed = new Set<string>();
  const runner = new UnifiedSimExecution(core, backend, { claim: async input => {
    if (claimed.has(input.identity.physicalInvocationId)) throw new Error("SIM_COMMAND_ALREADY_CONSUMED");
    claimed.add(input.identity.physicalInvocationId);
  } }, () => true);
  return { core, backend, runner, claimed };
}
describe("scene-independent public skill boundary", () => {
  const wholeBody = { upperJointPositions: { left_shoulder_pitch_joint: -0.2 }, velocity: { frame: "body", vx: 0.1, vy: 0, wz: 0 }, durationMs: 1000 };
  it("forwards optional native posture without guessed policy reachability bounds", () => {
    const request = { ...wholeBody, bodyPosture: { pelvisHeightM: .35, torsoOrientationRpy: { roll: 0, pitch: .2, yaw: 0 } } };
    expect(parseSkillArguments("whole_body", request).request).toEqual(request);
    expect(wholeBodySkillParameters.properties.bodyPosture.properties.pelvisHeightM).not.toHaveProperty("minimum");
    for (const bodyPosture of [{}, [], { pelvisHeightM: 0 }, { pelvisHeightM: true }, { pelvisHeightM: NaN },
      { torsoOrientationRpy: { roll: 0, pitch: 0 } }, { torsoOrientationRpy: { roll: 0, pitch: 0, yaw: Infinity } }, { rootPose: {} }]) {
      expect(() => parseSkillArguments("whole_body", { ...wholeBody, bodyPosture })).toThrow(/POSTURE/);
    }
  });
  it("checks transport shape while the controller owns actual joints and experiment limits", () => {
    expect(parseSkillArguments("whole_body", wholeBody).request).toEqual(wholeBody);
    const admission = createSimAdmission(scope("hr-whole-body"), "whole_body", wholeBody, "test-owner", "test-wb");
    expect(admission.maxPolicyQueries).toBe(0);
    expect(admission.identity.sourceSessionId).toBe(stableAgentSessionId("test-g1", "hr-whole-body"));
    const alternate = { upperJointPositions: { controller_defined_arm: 1.2 }, velocity: { frame: "body", vx: 0.35, vy: 0, wz: 0.6 }, durationMs: 3000 };
    expect(parseSkillArguments("whole_body", alternate).request).toEqual(alternate);
    expect(wholeBodySkillParameters.properties.upperJointPositions).not.toHaveProperty("maxProperties");
    expect(wholeBodySkillParameters.properties.velocity.properties.vx).not.toHaveProperty("maximum");
    for (const patch of [{ upperJointPositions: [] }, { upperJointPositions: { "": 0 } },
      { upperJointPositions: { left_elbow_joint: NaN } }, { velocity: { frame: "world", vx: 0, vy: 0, wz: 0 } },
      { velocity: { frame: "body", vx: Infinity, vy: 0, wz: 0 } },
      { durationMs: 0 }, { durationMs: -1 }, { durationMs: 20.5 }, { identity: {} }, { maxPolicyQueries: 1 }]) {
      expect(() => parseSkillArguments("whole_body", { ...wholeBody, ...patch })).toThrow();
    }
  });
  it("binds whole-body physical access to its exact HR entry, disallowing cross-mode substitution", () => {
    expect(() => createSimAdmission(scope("hr-manipulation"), "whole_body", wholeBody, "owner", "call")).toThrow(/SCOPE/);
    expect(() => createSimAdmission(scope("hr-navigation"), "whole_body", wholeBody, "owner", "call")).toThrow(/SCOPE/);
    expect(() => createSimAdmission(scope("hr-whole-body"), "manipulate", { intent: "Wave" }, "owner", "call")).toThrow(/SCOPE/);
    expect(() => createSimAdmission(scope("hr-whole-body"), "navigate", { target: { frame: "world", x: 0, y: 0, yaw: 0 } }, "owner", "call")).toThrow(/SCOPE/);
  });
  it("supports ordinary intents and observed refs without task/scene whitelist", () => {
    for (const intent of ["Close the fridge", "Make space on the worktop", "Return what you moved"]) {
      expect(parseSkillArguments("manipulate", { intent, objectId: "observed-fridge" }).request).toEqual({ intent, objectId: "observed-fridge" });
    }
    expect(parseSkillArguments("navigate", { target: { frame: "world", x: 3.2, y: -1.5, yaw: 1.1 } }).request).toHaveProperty("target.x", 3.2);
  });
  it("rejects private evaluator/authority/actuator injection and invalid budgets", () => {
    for (const patch of [{ goal: {} }, { taskId: "secret-goal" }, { identity: {} }, { joints: [] }, { policy: "other" }, { maxDurationMs: Infinity }, { maxDurationMs: 999 }]) {
      expect(() => parseSkillArguments("manipulate", { intent: "Close door", ...patch })).toThrow();
    }
    for (const target of [{ frame: "map", x: 0, y: 0, yaw: 0 }, { frame: "world", x: NaN, y: 0, yaw: 0 },
      { frame: "world", x: 0, y: 0, yaw: 9 }, { frame: "world", x: 0, y: 0, yaw: 0, teleport: true }]) expect(() => parseSkillArguments("navigate", { target })).toThrow();
  });
  it("binds actual HR parent/session and limits Navigation HR to navigation", () => {
    expect(() => createSimAdmission(scope("hr-navigation"), "manipulate", { intent: "Close" }, "owner", "call")).toThrow(/SCOPE/);
    expect(() => createSimAdmission({ ...scope(), sessionId: stableAgentSessionId("foreign", "hr-manipulation") }, "manipulate", { intent: "Close" }, "owner", "call")).toThrow(/SCOPE/);
    const parent = scope();
    expect(() => createSimAdmission({ ...parent, invocation: { ...parent.invocation, toolName: "read_pose" } }, "manipulate", { intent: "Close" }, "owner", "call")).toThrow();
  });
});
describe("real Core with test-only generic backend", () => {
  it("native sessions and self-chosen agents use the same Core without a fixed HR identity", async () => {
    const test = setup();
    for (const source of ["native-main-session", "model-chosen-helper"]) {
      const native: SimExecutionScope = { robotId: "test-g1", pluginId: source, sessionId: source, native: true,
        invocation: { ...scope().invocation, sourceAgentId: source, sourceSessionId: source, commandId: `native:${source}`,
          toolName: "execute_low_reflex", principal: { id: `dsh-session:${source}`, kind: "agent", roles: ["robot-session"] }, priorityTier: "mission" } };
      const admission = createNativeSimAdmission(native, "whole_body", { reflex: { name: "model_generated", version: "v1", parameters: { stage: 2 } }, durationMs: 1000 },
        "native-owner", `physical:${source}`);
      expect(admission.identity.sourceSessionId).toBe(source); expect(admission.maxPolicyQueries).toBe(0);
      expect(await test.runner.execute(admission, native, new AbortController().signal)).toMatchObject({
        skill: "whole_body", resourcesReleased: true, request: { reflex: { name: "model_generated", version: "v1" } }, core: { status: "succeeded" },
      });
    }
    expect(test.backend.execute).toHaveBeenCalledTimes(2); expect(test.core.arbitrator.snapshot()).toEqual([]); test.core.dispose();
  });
  it("requires an unambiguous direct-segment or registered-reflex wire request", () => {
    const valid = { reflex: { name: "reach", parameters: {} }, durationMs: 1000 };
    expect(parseSkillArguments("whole_body", valid).request).toEqual(valid);
    for (const patch of [{ reflex: { name: "", parameters: {} } }, { reflex: { name: "reach", parameters: [] } },
      { reflex: { name: "reach", parameters: {}, secret: true } }, { upperJointPositions: {} }, { durationMs: 0 }]) {
      expect(() => parseSkillArguments("whole_body", { ...valid, ...patch })).toThrow(/REFLEX/);
    }
  });
  it("constructs only enabled ACL principals in either mode, preserving cross-mode denial", () => {
    for (const wholeBody of [false, true]) {
      const acl = createUnifiedSimAcl("test-g1", wholeBody);
      for (const [plugin, toolName, allowed] of [
        ["hr-navigation", "execute_navigation", true],
        ["hr-manipulation", "execute_manipulation", !wholeBody],
        ["hr-whole-body", "execute_whole_body", wholeBody],
        ["hr-whole-body", "execute_manipulation", false],
      ] as const) {
        const parent = scope(plugin);
        const invocation = { ...parent.invocation, toolName, principal: { id: `unified:${plugin}`, kind: "agent" as const, roles: ["unified-sim-skill"] } };
        expect(acl.evaluate(invocation, { name: toolName, classification: "actuate" } as ToolDescriptor).allowed).toBe(allowed);
      }
    }
  });
  it("whole-body keeps all Core leases through measured stop and ACK, and never queries VLA", async () => {
    const test = setup(); const parent = scope("hr-whole-body");
    const admission = createSimAdmission(parent, "whole_body", {
      upperJointPositions: { left_elbow_joint: 0.3 }, velocity: { frame: "body", vx: 0.1, vy: 0, wz: 0 }, durationMs: 1000,
    }, "owner", "whole-body-call");
    expect(await test.runner.execute(admission, parent, new AbortController().signal)).toMatchObject({
      skill: "whole_body", resourcesReleased: true, controllerQuiescent: true, core: { status: "succeeded" },
    });
    expect(test.backend.execute).toHaveBeenCalledWith(expect.objectContaining({ maxPolicyQueries: 0 }), expect.anything());
    expect(test.backend.acknowledgeCoreRelease).toHaveBeenCalledOnce(); expect(test.core.arbitrator.snapshot()).toEqual([]);
    test.core.dispose();
  });
  it("holds physical resources and only acknowledges after Core release, without a semantic success field", async () => {
    const test = setup(); const parent = scope();
    const admission = createSimAdmission(parent, "manipulate", { intent: "Close fridge" }, "owner", "call-1");
    const result = await test.runner.execute(admission, parent, new AbortController().signal);
    expect(result).toMatchObject({ skill: "manipulate", controllerQuiescent: true, resourcesReleased: true, outcome: "stopped" });
    expect(result).not.toHaveProperty("taskSuccess"); expect(result).not.toHaveProperty("goal");
    expect(test.backend.acknowledgeCoreRelease).toHaveBeenCalledOnce(); expect(test.runner.busy).toBe(false);
    test.core.dispose();
  });
  it("permits multiple sequential skills within one HR invocation and forbids same physical call replay", async () => {
    const test = setup(); const parent = scope();
    const first = createSimAdmission(parent, "navigate", { target: { frame: "world", x: 2, y: 0, yaw: 0 } }, "owner", "call-a");
    const second = createSimAdmission(parent, "manipulate", { intent: "Close the observed cabinet" }, "owner", "call-b");
    await test.runner.execute(first, parent, new AbortController().signal);
    await test.runner.execute(second, parent, new AbortController().signal);
    expect(first.identity.runId).toBe(second.identity.runId); expect(test.backend.execute).toHaveBeenCalledTimes(2);
    await expect(test.runner.execute(second, parent, new AbortController().signal)).rejects.toThrow(/CONSUMED/);
    expect(test.backend.execute).toHaveBeenCalledTimes(2); expect(test.runner.busy).toBe(false); test.core.dispose();
  });
  it("does not bypass BOOTING and reports no fake execution", async () => {
    const test = setup({ booting: true }); const parent = scope();
    await expect(test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "Close" }, "owner", "call"), parent, new AbortController().signal)).rejects.toThrow(/CORE_REJECTED/);
    expect(test.backend.execute).not.toHaveBeenCalled(); expect(test.backend.drain).not.toHaveBeenCalled(); expect(test.runner.busy).toBe(false); test.core.dispose();
  });
  it("explicit admission rejection does not manufacture or wait for physical evidence", async () => {
    const test = setup({ executeError: new ArenaHttpError(422, "/v1/execute") }); const parent = scope();
    await expect(test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "Close" }, "owner", "call"), parent, new AbortController().signal)).rejects.toThrow(/CORE_FAILED/);
    expect(test.backend.drain).not.toHaveBeenCalled(); expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    expect(test.core.arbitrator.snapshot()).toEqual([]); test.core.dispose();
  });
  it("ambiguous POST failure retains Core leases until independently measured drain", async () => {
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const test = setup({ executeError: new Error("response lost after admission"), drainGate: gate, outcome: "failed" }); const parent = scope();
    const result = test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "Close" }, "owner", "call"), parent, new AbortController().signal);
    await vi.waitFor(() => expect(test.backend.drain).toHaveBeenCalled());
    expect(test.core.arbitrator.holder("chassis")).toBe("call"); expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    await expect(test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "Open" }, "owner", "other"), parent, new AbortController().signal)).rejects.toThrow(/BUSY/);
    release(); expect(await result).toMatchObject({ outcome: "failed", core: { status: "failed" }, resourcesReleased: true });
    expect(test.core.arbitrator.snapshot()).toEqual([]); test.core.dispose();
  });
  it("returns bounded pending-drain feedback while Core retains ownership, then releases only on real drain", async () => {
    vi.useFakeTimers();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const test = setup({ drainGate: gate }); const parent = scope();
    try {
      const admission = createSimAdmission(parent, "manipulate", { intent: "fixture", maxDurationMs: 1000 }, "owner", "slow-drain");
      const physical = test.runner.execute(admission, parent, new AbortController().signal);
      const onFinal = vi.fn(); void physical.then(onFinal);
      const feedback = test.runner.waitForFeedback(physical, admission.deadlineMs + SIM_DRAIN_FEEDBACK_MS);
      const onFeedback = vi.fn(); void feedback.then(onFeedback);
      await vi.advanceTimersByTimeAsync(5999);
      expect(onFeedback).not.toHaveBeenCalled(); expect(onFinal).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(await feedback).toMatchObject({ state: "pending-drain", resourcesReleased: false, controllerQuiescence: "unconfirmed",
        identity: admission.identity, lastBodyStatus: { state: "stopping" }, core: { activeCount: 1 } });
      expect(await feedback).not.toHaveProperty("controllerQuiescent");
      expect(test.core.arbitrator.holder("chassis")).toBe("slow-drain");
      expect(test.runner.busy).toBe(true); expect(onFinal).not.toHaveBeenCalled();
      expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
      await expect(test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "next" }, "owner", "next"), parent,
        new AbortController().signal)).rejects.toThrow("SIM_EXECUTION_BUSY_OR_UNDRAINED");
      release(); expect(await physical).toMatchObject({ resourcesReleased: true, controllerQuiescent: true, core: { status: "aborted" } });
      expect(onFinal).toHaveBeenCalledOnce(); expect(test.runner.busy).toBe(false);
      expect(test.backend.acknowledgeCoreRelease).toHaveBeenCalledOnce(); expect(test.core.arbitrator.snapshot()).toEqual([]);
    } finally { release(); test.core.dispose(); vi.useRealTimers(); }
  });
  it("bounds cancelled caller feedback and still observes later physical reset rejection without a fake ACK", async () => {
    vi.useFakeTimers();
    const test = setup(); const parent = scope(); const caller = new AbortController();
    vi.mocked(test.backend.drain).mockImplementation(() => new Promise(() => undefined));
    try {
      const admission = createSimAdmission(parent, "manipulate", { intent: "fixture" }, "owner", "cancelled-drain");
      const physical = test.runner.execute(admission, parent, caller.signal);
      const feedback = test.runner.waitForFeedback(physical, admission.deadlineMs + SIM_DRAIN_FEEDBACK_MS, caller.signal);
      await vi.advanceTimersByTimeAsync(0); caller.abort();
      await vi.advanceTimersByTimeAsync(SIM_DRAIN_FEEDBACK_MS);
      expect(await feedback).toMatchObject({ state: "pending-drain", resourcesReleased: false });
      expect(test.core.arbitrator.holder("arms")).toBe("cancelled-drain");
      await test.runner.terminateForSimulationReset("fixture independently destroyed old process");
      await expect(physical).rejects.toThrow("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
      expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
      expect(test.runner.busy).toBe(false); expect(test.core.arbitrator.snapshot()).toEqual([]);
    } finally { test.core.dispose(); vi.useRealTimers(); }
  });
  it.each(["execute", "control"] as const)("projects %s runtime status fields before exposing pending-drain feedback", async responseSource => {
    vi.useFakeTimers();
    const test = setup(); const parent = scope();
    const extras = { measurements: { wholeBody: { rawJointData: "private-measurements" }, navigation: { hiddenPose: [12, 13] } },
      request: { privateOriginalRequest: "private-request" }, rawScene: "private-scene", reason: "wall-budget-exhausted" };
    vi.mocked(test.backend.drain).mockImplementation(() => new Promise(() => undefined));
    if (responseSource === "execute") {
      const execute = vi.mocked(test.backend.execute).getMockImplementation()!;
      vi.mocked(test.backend.execute).mockImplementation(async (...args) => ({ ...await execute(...args), ...extras }));
      vi.mocked(test.backend.control).mockImplementation(() => new Promise(() => undefined));
    } else {
      const control = vi.mocked(test.backend.control).getMockImplementation()!;
      vi.mocked(test.backend.control).mockImplementation(async (...args) => ({ ...await control(...args), ...extras }));
    }
    try {
      const admission = createSimAdmission(parent, "manipulate", { intent: "fixture" }, "owner", `project-${responseSource}`);
      const physical = test.runner.execute(admission, parent, new AbortController().signal);
      const feedback = test.runner.waitForFeedback(physical, Date.now() + SIM_DRAIN_FEEDBACK_MS);
      await vi.advanceTimersByTimeAsync(SIM_DRAIN_FEEDBACK_MS);
      const value = await feedback;
      expect(value.lastBodyStatus).toEqual({ identity: admission.identity, state: responseSource === "execute" ? "active" : "stopping",
        reason: "wall-budget-exhausted" });
      expect(JSON.stringify(value)).not.toContain("private-");
      expect(test.core.arbitrator.holder("arms")).toBe(admission.identity.physicalInvocationId);
      await test.runner.terminateForSimulationReset("fixture independently destroyed old process");
      await expect(physical).rejects.toThrow("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
      expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    } finally { test.core.dispose(); vi.useRealTimers(); }
  });
  it("bounded idle feedback cannot claim controller idle while the drain request is hung", async () => {
    vi.useFakeTimers();
    let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const test = setup({ drainGate: gate }); const parent = scope();
    try {
      const physical = test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "fixture" }, "owner", "idle-drain"),
        parent, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(0);
      const stop = test.runner.stop("native agent requested idle").then(() => ({ controllerIdle: !test.runner.busy }));
      const feedback = test.runner.waitForFeedback(stop, Date.now() + SIM_DRAIN_FEEDBACK_MS);
      await vi.advanceTimersByTimeAsync(SIM_DRAIN_FEEDBACK_MS);
      expect(await feedback).toMatchObject({ state: "pending-drain", resourcesReleased: false });
      expect(await feedback).not.toHaveProperty("controllerIdle");
      expect(test.core.arbitrator.holder("hands")).toBe("idle-drain");
      expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
      release(); await physical; expect(await stop).toEqual({ controllerIdle: true });
    } finally { release(); test.core.dispose(); vi.useRealTimers(); }
  });
  it("simulation suspension holds Core leases until termination proof, without fake drain or ACK", async () => {
    const test = setup(); const parent = scope();
    vi.mocked(test.backend.drain).mockImplementation(async () => { throw new Error("old simulator unreachable"); });
    const result = test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "fixture" }, "owner", "reset-interrupted"), parent, new AbortController().signal);
    const rejection = expect(result).rejects.toThrow("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
    await vi.waitFor(() => expect(test.backend.drain).toHaveBeenCalled());
    test.runner.suspendForSimulationReset("explicit simulated process restart");
    const controls = vi.mocked(test.backend.control).mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(test.core.arbitrator.holder("chassis")).toBe("reset-interrupted");
    expect(test.runner.busy).toBe(true);
    expect(test.backend.control).toHaveBeenCalledTimes(controls);
    expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    await test.runner.terminateForSimulationReset("fixture launcher proved old process terminated");
    await rejection;
    expect(test.core.arbitrator.snapshot()).toEqual([]);
    expect(test.core.activeCount).toBe(0); expect(test.runner.busy).toBe(false);
    expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    test.core.dispose();
  });
  it("suspension unblocks queued controls without prematurely releasing Core", async () => {
    const test = setup(); const parent = scope();
    vi.mocked(test.backend.control).mockImplementation(() => new Promise(() => undefined));
    vi.mocked(test.backend.drain).mockImplementation(() => new Promise(() => undefined));
    const result = test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "fixture" }, "owner", "hung-control"), parent, new AbortController().signal);
    const rejection = expect(result).rejects.toThrow("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
    await vi.waitFor(() => expect(test.backend.control).toHaveBeenCalled());
    const stop = test.runner.requestStop("pre-reset cancellation");
    test.runner.suspendForSimulationReset("stop old epoch dispatch");
    await stop;
    expect(test.core.arbitrator.holder("arms")).toBe("hung-control");
    await test.runner.terminateForSimulationReset("fixture process termination proof");
    await rejection;
    expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    expect(test.runner.busy).toBe(false); test.core.dispose();
  });
  it("process termination proof interrupts an already pending drain request", async () => {
    const test = setup(); const parent = scope();
    vi.mocked(test.backend.drain).mockImplementation(() => new Promise(() => undefined));
    const result = test.runner.execute(createSimAdmission(parent, "manipulate", { intent: "fixture" }, "owner", "hung-drain"), parent, new AbortController().signal);
    const rejection = expect(result).rejects.toThrow("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
    await vi.waitFor(() => expect(test.backend.drain).toHaveBeenCalledOnce());
    test.runner.suspendForSimulationReset("fixture process restart");
    expect(test.core.arbitrator.holder("chassis")).toBe("hung-drain");
    await test.runner.terminateForSimulationReset("fixture process termination proof");
    await rejection;
    expect(test.backend.acknowledgeCoreRelease).not.toHaveBeenCalled();
    expect(test.core.arbitrator.snapshot()).toEqual([]); test.core.dispose();
  });
  it("an idle simulation reset clears suspension for new admissions, but a failed reset does not", async () => {
    const test = setup(); const parent = scope();
    test.runner.suspendForSimulationReset("fixture restart started");
    const admission = createSimAdmission(parent, "manipulate", { intent: "fixture new attempt" }, "owner", "after-reset");
    await expect(test.runner.execute(admission, parent, new AbortController().signal)).rejects.toThrow("SIM_RESET_PENDING_TERMINATION_PROOF");
    expect(test.backend.execute).not.toHaveBeenCalled();
    await test.runner.terminateForSimulationReset("fixture launcher proof");
    expect(await test.runner.execute(admission, parent, new AbortController().signal)).toMatchObject({ resourcesReleased: true });
    expect(test.backend.execute).toHaveBeenCalledOnce(); test.core.dispose();
  });
  it("late old-epoch control responses cannot dispatch another old command after reset", async () => {
    const test = setup(); const parent = scope();
    let release!: (value: Awaited<ReturnType<SimBackend["control"]>>) => void;
    vi.mocked(test.backend.control).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const before = createSimAdmission(parent, "manipulate", { intent: "fixture old attempt" }, "owner", "old-epoch");
    const result = test.runner.execute(before, parent, new AbortController().signal);
    const rejection = expect(result).rejects.toThrow("SIM_EXECUTION_TERMINATED_FOR_SIMULATION_RESET");
    await vi.waitFor(() => expect(test.backend.control).toHaveBeenCalledOnce());
    const cancel = test.runner.requestStop("old-epoch cancel queued");
    test.runner.suspendForSimulationReset("fixture process restart");
    await cancel;
    await test.runner.terminateForSimulationReset("fixture process termination proof");
    await rejection;
    const after = createSimAdmission(parent, "manipulate", { intent: "fixture new attempt" }, "owner", "new-epoch");
    await test.runner.execute(after, parent, new AbortController().signal);
    const calls = vi.mocked(test.backend.control).mock.calls.length;
    release({ identity: before.identity, state: "stopping" });
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(test.backend.control).toHaveBeenCalledTimes(calls);
    expect(vi.mocked(test.backend.control).mock.calls.slice(1).every(([request]) => request.identity.physicalInvocationId === "new-epoch")).toBe(true);
    expect(test.backend.acknowledgeCoreRelease).toHaveBeenCalledOnce();
    expect(vi.mocked(test.backend.acknowledgeCoreRelease).mock.calls[0]?.[0]).toEqual(after.identity);
    test.core.dispose();
  });
});
