import {
  InMemoryMissionDomainStore,
  type ExecutionResult,
  type JsonValue,
  type JsonObject,
  type MissionDomainStore,
} from "@clawspine/core";
import {
  stableAgentSessionId,
  type ActiveAgentView,
  type DispatchInvocation,
  type DispatchOptions,
  type DshAgentPluginSpec,
  type DshToolCapabilityDescriptor,
} from "@clawspine/dsh-runtime";
import {
  Context,
  type ToolDefinition,
  type ToolRunContext,
} from "@clawspine/dsh-runtime/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import ClawSpineDomainTools from "../src/index.js";
import { assertManipulationProxyArguments, manipulationProxyParameters, type DomainDshRuntimePort } from "../src/tools.js";
import { validateJsonSchemaValue } from "@clawspine/dsh-runtime/compat";

const ROBOT_ID = "g1-test";

const SPECS: Readonly<Record<string, DshAgentPluginSpec>> = Object.freeze({
  "mission-agent": spec("mission-agent", "mission", [
    "read_mission_state",
    "update_mission_state",
    "invoke_hr_safeguard",
    "invoke_hr_maintenance",
    "invoke_hr_navigation",
    "invoke_vision_observer",
  ], "mission-commit"),
  "hr-safeguard": spec("hr-safeguard", "safety", [
    "safety_review",
  ], "safety-verdict"),
  "hr-maintenance": spec("hr-maintenance", "high-reflex", [
    "read_health_metrics",
    "run_diagnostics",
    "schedule_maintenance",
    "idle_robot",
  ], "hr-result"),
  "hr-navigation": spec("hr-navigation", "high-reflex", [
    "read_camera",
    "read_depth",
    "read_pose",
    "walk",
    "turn",
    "idle_robot",
  ], "navigation-complete", ["text", "image"]),
  "vision-observer": spec("vision-observer", "high-reflex", [
    "read_camera",
    "read_depth",
    "read_pose",
  ], "vision-observation", ["text", "image"]),
  "hr-manipulation": spec("hr-manipulation", "high-reflex", [
    "read_camera", "read_depth", "read_pose", "read_manipulation_state", "execute_manipulation",
  ], "manipulation-complete", ["text", "image"]),
  "hr-whole-body": spec("hr-whole-body", "high-reflex", ["read_whole_body_state", "execute_whole_body"], "whole-body-report", ["text", "image"]),
});

type DispatchHandler = (
  robotId: string,
  pluginId: string,
  input: DispatchInvocation,
  options?: DispatchOptions,
) => Promise<ExecutionResult>;

class FakeRuntime implements DomainDshRuntimePort {
  manipulationEnabled = false;
  wholeBodyEnabled = false;
  readonly dispatches: Array<{
    readonly robotId: string;
    readonly pluginId: string;
    readonly input: DispatchInvocation;
    readonly options?: DispatchOptions;
  }> = [];
  readonly #views = new Map<string, ActiveAgentView>();
  dispatchHandler: DispatchHandler = async (robotId, _pluginId, input) =>
    succeeded(robotId, input, { ok: true });
  readonly capabilities = new Map<string, DshToolCapabilityDescriptor>();
  #tools: FakeTools | undefined;

  registerTool = (
    definition: ToolDefinition,
    descriptor: DshToolCapabilityDescriptor,
  ): (() => void) => {
    if (this.#tools === undefined) throw new Error("fake DSH tool runtime is not attached");
    const dispose = this.#tools.register(definition);
    this.capabilities.set(definition.name, descriptor);
    return () => {
      this.capabilities.delete(definition.name);
      dispose();
    };
  };

  attachTools(tools: FakeTools): void { this.#tools = tools; }

  readonly agentPlugins = {
    require: (pluginId: string): Readonly<DshAgentPluginSpec> => {
      const candidate = SPECS[pluginId];
      if (candidate === undefined) throw new Error(`unknown fake Agent plugin ${pluginId}`);
      if (pluginId === "mission-agent" && this.manipulationEnabled) {
        return { ...candidate, toolAllowlist: [...candidate.toolAllowlist, "invoke_hr_manipulation"] };
      }
      if (pluginId === "mission-agent" && this.wholeBodyEnabled) return { ...candidate, toolAllowlist: [...candidate.toolAllowlist, "invoke_hr_whole_body"] };
      return candidate;
    },
  };

  readonly supervisor = {
    list: (): readonly ActiveAgentView[] => [...this.#views.values()],
    get: (robotId: string, pluginId: string): ActiveAgentView | undefined =>
      this.#views.get(key(robotId, pluginId)),
    dispatch: async (
      robotId: string,
      pluginId: string,
      input: DispatchInvocation,
      options?: DispatchOptions,
    ): Promise<ExecutionResult> => {
      this.dispatches.push({ robotId, pluginId, input, ...(options === undefined ? {} : { options }) });
      return this.dispatchHandler(robotId, pluginId, input, options);
    },
  };

  activate(...pluginIds: readonly string[]): this {
    for (const pluginId of pluginIds) {
      this.#views.set(key(ROBOT_ID, pluginId), {
        robotId: ROBOT_ID,
        pluginId,
        sessionId: stableAgentSessionId(ROBOT_ID, pluginId),
        status: "idle",
      });
    }
    return this;
  }
}

class FakeTools {
  readonly definitions = new Map<string, ToolDefinition>();

  register = (definition: ToolDefinition): (() => void) => {
    if (this.definitions.has(definition.name)) throw new Error(`duplicate fake tool ${definition.name}`);
    this.definitions.set(definition.name, definition);
    return () => {
      if (this.definitions.get(definition.name) === definition) this.definitions.delete(definition.name);
    };
  };

  require(name: string): ToolDefinition {
    const definition = this.definitions.get(name);
    if (definition === undefined) throw new Error(`missing fake tool ${name}`);
    return definition;
  }
}

interface Harness {
  readonly ctx: Context;
  readonly runtime: FakeRuntime;
  readonly tools: FakeTools;
  readonly service: ClawSpineDomainTools;
  readonly dispose: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function createHarness(options: Readonly<{
  store?: MissionDomainStore;
  telemetry?: unknown;
  runtime?: FakeRuntime;
  enableManipulation?: boolean;
  enableWholeBody?: boolean;
}> = {}): Promise<Harness> {
  const ctx = new Context();
  const tools = new FakeTools();
  const runtime = options.runtime ?? new FakeRuntime();
  runtime.attachTools(tools);
  const providers: Array<() => void | Promise<void>> = [
    ctx.provide("clawspineDsh", runtime as never),
    ctx.provide("tools", tools as never),
  ];
  if (options.store !== undefined) {
    providers.push(ctx.provide("clawspineMissionStore", options.store));
  }
  if (options.telemetry !== undefined) {
    providers.push(ctx.provide("clawspineTelemetry", options.telemetry as never));
  }
  const fiber = ctx.plugin(ClawSpineDomainTools, {
    proxyTimeoutMs: 2_000, enableManipulation: options.enableManipulation ?? false,
    enableWholeBody: options.enableWholeBody ?? false, unifiedSkills: options.enableWholeBody ?? false,
  });
  await fiber;
  const service = ctx.get("clawspineDomainTools") as ClawSpineDomainTools;
  let disposed = false;
  const dispose = async (): Promise<void> => {
    if (disposed) return;
    disposed = true;
    await fiber.dispose();
    while (providers.length > 0) await providers.pop()?.();
  };
  cleanups.push(dispose);
  return { ctx, runtime, tools, service, dispose };
}

describe("in-process DSH domain tools", () => {
  it("whole-body opt-in uses the same native scoped/cancellable HR dispatch and does not install VLA", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-whole-body");
    const harness = await createHarness({ runtime, enableWholeBody: true });
    const tool = harness.service.get("invoke_hr_whole_body");
    expect(harness.service.listRegisteredNames()).not.toContain("invoke_hr_manipulation");
    await expect(tool.execute({ intent: "Wave" }, toolExecution("mission-agent"))).rejects.toThrow(/SCOPE/);
    runtime.wholeBodyEnabled = true;
    const args = { intent: "Wave while taking a small step" };
    await tool.execute(args, toolExecution("mission-agent", undefined, "whole-body-proxy"));
    expect(runtime.dispatches[0]).toMatchObject({ pluginId: "hr-whole-body", input: {
      toolName: "whole_body_goal", commandId: "whole-body-proxy", runId: "whole-body-proxy:hr-whole-body",
      args, sourceAgentId: "mission-agent", sourceSessionId: stableAgentSessionId(ROBOT_ID, "mission-agent"),
    } });
    await expect(tool.execute({ ...args, upperJointPositions: { left_elbow_joint: 1 } }, toolExecution("mission-agent"))).rejects.toThrow(/WHOLE_BODY_INTENT/);
    expect(runtime.dispatches).toHaveLength(1);
    const controller = new AbortController();
    runtime.dispatchHandler = async (_robot, _plugin, _input, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener("abort", () => reject(new Error("test-cancelled")), { once: true });
    });
    const pending = tool.execute(args, toolExecution("mission-agent", controller.signal));
    controller.abort(); await expect(pending).rejects.toThrow("test-cancelled");
  });
  it("registers no manipulation proxy by default", async () => {
    const harness = await createHarness();
    expect(harness.service.listRegisteredNames()).toHaveLength(8);
    expect(harness.service.listRegisteredNames()).not.toContain("invoke_hr_manipulation");
    expect(harness.service.listRegisteredNames()).not.toContain("invoke_hr_whole_body");
    expect(() => harness.service.get("invoke_hr_manipulation")).toThrow(/Unknown in-process/u);
    expect(harness.runtime.capabilities.has("invoke_hr_manipulation")).toBe(false);
  });

  it("opt-in manipulation proxy keeps host identity, virtual entry, deadlines and caller cancellation", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-manipulation");
    const harness = await createHarness({ runtime, enableManipulation: true });
    const tool = harness.service.get("invoke_hr_manipulation");
    expect(harness.service.listRegisteredNames()).toHaveLength(9);
    expect(tool.description).toContain("one complete Safeguard-approved bounded mobile-manipulation objective");
    await expect(tool.execute({ objective: "place apple" }, toolExecution("mission-agent")))
      .rejects.toThrow(/TOOL_SCOPE_VIOLATION/u);
    runtime.manipulationEnabled = true;
    const args = { goal: { taskId: "test-transfer", objectId: "apple", sourceId: "shelf", destinationId: "tray" },
      request: "approach, pick apple, carry and place", context: "test-only measured scene" };
    await tool.execute(args, toolExecution("mission-agent", undefined, "manipulation-proxy"));
    expect(runtime.dispatches).toHaveLength(1);
    expect(runtime.dispatches[0]).toMatchObject({
      pluginId: "hr-manipulation", input: {
        robotId: ROBOT_ID, runId: "manipulation-proxy:hr-manipulation", commandId: "manipulation-proxy",
        toolName: "manipulation_goal", args, sourceAgentId: "mission-agent",
        sourceSessionId: stableAgentSessionId(ROBOT_ID, "mission-agent"), priorityTier: "high-reflex",
      },
    });
    expect(runtime.dispatches[0]!.input.deadlineMs).toBeGreaterThan(Date.now());
    expect(runtime.capabilities.get("invoke_hr_manipulation")).toMatchObject({ classification: "actuate" });
    expect(harness.service.listRegisteredNames()).not.toContain("execute_manipulation");
    const controller = new AbortController();
    let dispatchedSignal: AbortSignal | undefined;
    runtime.dispatchHandler = async (_robot, _plugin, _input, options) => {
      dispatchedSignal = options?.signal;
      return new Promise((_resolve, reject) => options?.signal?.addEventListener("abort", () => reject(options.signal?.reason), { once: true }));
    };
    const pending = tool.execute(args, toolExecution("mission-agent", controller.signal, "cancel-manipulation"));
    const reason = new Error("operator stopped complete VLA episode");
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(dispatchedSignal?.aborted).toBe(true);
  });
  it("requires the goal as structured fields in the actual native tool schema and rejects buried prose before HR dispatch", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-manipulation");
    runtime.manipulationEnabled = true;
    const harness = await createHarness({ runtime, enableManipulation: true });
    const tool = harness.service.get("invoke_hr_manipulation");
    expect(tool.parameters).toEqual(manipulationProxyParameters);
    expect(tool.parameters.required).toEqual(["goal"]);
    expect(tool.parameters.additionalProperties).toBe(false);
    const goal = { taskId: "test-transfer", objectId: "brown_box", sourceId: "shelf", destinationId: "blue_sorting_bin" };
    const invalid = [
      { request: `Transfer using goal:${JSON.stringify(goal)}` },
      { goal: JSON.stringify(goal) }, { goal: { ...goal, sourceId: "" } },
      { goal: { ...goal, taskId: "   " } }, { goal: { ...goal, robotId: "forged" } },
      { goal, runId: "forged" }, { goal, deadlineMs: Date.now() + 1000 }, { goal, policy: { model: "forged" } },
      { goal, context: { goal } }, { goal, request: "" },
    ];
    for (const args of invalid) {
      await expect(tool.execute(args, toolExecution("mission-agent"))).rejects.toThrow(/MANIPULATION_/);
    }
    expect(runtime.dispatches).toHaveLength(0);
    expect(validateJsonSchemaValue(tool.parameters, { request: JSON.stringify(goal) })).not.toEqual([]);
    // The upstream validator currently validates structural shape, not every
    // JSON-Schema string keyword. The host guard above enforces non-empty and
    // bounded identifiers even when that structural validator accepts them.
    expect(() => assertManipulationProxyArguments({ goal: { ...goal, objectId: "" } })).toThrow(/STRUCTURED_GOAL_REQUIRED/);
    expect(validateJsonSchemaValue(tool.parameters, { goal, principal: "forged" })).not.toEqual([]);
    const valid = { goal, request: "Transfer once", context: "Aliases refer to the same authored scene assets" };
    expect(validateJsonSchemaValue(tool.parameters, valid)).toEqual([]);
    expect(() => assertManipulationProxyArguments(valid)).not.toThrow();
    await tool.execute(valid, toolExecution("mission-agent", undefined, "typed-goal-probe"));
    expect(runtime.dispatches[0]?.input.args).toEqual(valid);
    expect(runtime.dispatches[0]?.input.args.goal).toEqual(goal);
  });
  it("exposes a narrow Mission ingress that still uses the durable dispatcher", async () => {
    const store = new InMemoryMissionDomainStore({ now: monotonicClock() });
    const runtime = new FakeRuntime().activate("mission-agent");
    runtime.dispatchHandler = async (robotId, _pluginId, input) => succeeded(robotId, input, {
      missionRunId: input.runId!,
      state: "completed",
      summary: "submitted through the domain authority",
    });
    const harness = await createHarness({ store, runtime });

    const result = await harness.service.submitMission({
      robotId: ROBOT_ID,
      commandId: "operator-submit-1",
      runId: "operator-mission-1",
      args: { objective: "dock" },
      deadlineMs: Date.now() + 10_000,
      principal: { id: "mission-operator", kind: "agent", roles: ["operator-ingress"] },
      sourceAgentId: "mission-operator",
      sourceSessionId: "mission-operator-session",
      expectedRevision: 0,
    });

    expect(runtime.dispatches).toHaveLength(1);
    expect(runtime.dispatches[0]).toMatchObject({
      pluginId: "mission-agent",
      input: {
        runId: "operator-mission-1",
        sourceAgentId: "mission-operator",
        sourceSessionId: "mission-operator-session",
      },
    });
    expect(result.mission).toMatchObject({
      missionRunId: "operator-mission-1",
      state: "completed",
    });
  });

  it("runs Mission -> Navigation through the explicit HR proxy and commits the terminal with CAS", async () => {
    const store = new InMemoryMissionDomainStore({ now: monotonicClock() });
    const runtime = new FakeRuntime().activate("mission-agent", "hr-navigation");
    const harness = await createHarness({ store, runtime });
    const missionRunId = "mission-run-1";
    const description = harness.tools.require("invoke_hr_navigation").description;
    expect(description).toContain("complete Safeguard-approved bounded navigation objective");
    expect(description).toContain("its own baseline pose and fresh camera/depth/pose before each motion");
    expect(description).toContain("returns navigation_complete");
    expect(description).toContain("not a pose getter or read-only preflight query");

    runtime.dispatchHandler = async (robotId, pluginId, input, options) => {
      if (pluginId === "hr-navigation") {
        expect(input).toMatchObject({
          robotId,
          toolName: "navigation_goal",
          sourceAgentId: "mission-agent",
          sourceSessionId: String(stableAgentSessionId(ROBOT_ID, "mission-agent")),
        });
        expect(options?.signal?.aborted).toBe(false);
        return succeeded(robotId, input, {
          runId: input.runId!,
          status: "arrived",
          finalPose: { frame: "map", x: 1, y: 2, yaw: 0.25 },
          reason: "goal reached",
        });
      }
      expect(pluginId).toBe("mission-agent");
      const navigation = await harness.tools.require("invoke_hr_navigation").execute(
        { goal: "dock" },
        toolExecution("mission-agent", options?.signal, "mission-to-navigation"),
      ) as { canonical: JsonValue };
      expect(navigation.canonical).toMatchObject({ status: "arrived", reason: "goal reached" });
      await harness.tools.require("update_mission_state").execute({
        missionRunId,
        expectedRevision: 1,
        state: "running",
        summary: "Navigation HR finished",
        payload: { checkpoint: "dock" },
      }, toolExecution("mission-agent"));
      return succeeded(robotId, input, {
        missionRunId,
        state: "completed",
        summary: "Navigation HR reached the dock",
      });
    };

    const result = await harness.service.dispatch({
      kind: "mission",
      robotId: ROBOT_ID,
      commandId: "mission-command-1",
      runId: missionRunId,
      args: { objective: "dock" },
      deadlineMs: Date.now() + 10_000,
      principal: { id: "operator", kind: "user", roles: ["operator"] },
      sourceAgentId: "g1-domain-ingress",
      sourceSessionId: "event:mission-1",
      expectedRevision: 0,
    });

    expect(runtime.dispatches.map(({ pluginId }) => pluginId)).toEqual([
      "mission-agent",
      "hr-navigation",
    ]);
    expect(result.mission).toMatchObject({
      missionRunId,
      state: "completed",
      summary: "Navigation HR reached the dock",
      revision: 3,
    });
    expect(store.read(ROBOT_ID, missionRunId)).toEqual(result.mission);
    const dispatchCount = runtime.dispatches.length;
    const replay = await harness.service.dispatch({
      kind: "mission",
      robotId: ROBOT_ID,
      commandId: "mission-command-replay",
      runId: missionRunId,
      args: { objective: "dock" },
      deadlineMs: Date.now() + 10_000,
      principal: { id: "operator", kind: "user", roles: ["operator"] },
      sourceAgentId: "g1-domain-ingress",
      sourceSessionId: "event:mission-replay",
      expectedRevision: 0,
    });
    expect(replay).toMatchObject({ replayed: true, mission: { revision: 3, state: "completed" } });
    expect(runtime.dispatches).toHaveLength(dispatchCount);
    expect(() => store.update({
      robotId: ROBOT_ID,
      missionRunId,
      expectedRevision: 1,
      summary: "stale overwrite",
    })).toThrowError(expect.objectContaining({ code: "MISSION_REVISION_CONFLICT" }));
  });

  it("injects synchronized compact host evidence into Safeguard proxy requests", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-safeguard");
    runtime.dispatchHandler = async (robotId, pluginId, input) => {
      expect(pluginId).toBe("hr-safeguard");
      expect(input).toMatchObject({
        toolName: "safety_review",
        args: {
          objective: "walk forward",
          sensorEvidence: {
            imu: { roll: 0.01 },
            battery: { percentage: 80 },
            pose: { x: 1, y: 2 },
            jointSummary: { numJoints: 1, nonFiniteValues: 0 },
            topicHealth: { healthy: true },
          },
        },
      });
      return succeeded(robotId, input, {
        auditId: input.runId!, verdict: "allow", reason: "nominal", risk: "low",
      });
    };
    const harness = await createHarness({
      runtime,
      telemetry: {
        getSnapshot(robotId: string) {
          return {
            robotId,
            revision: 1,
            state: {
              blackboard: { imu: { roll: 0.01 }, battery: { percentage: 80 } },
              pose: { x: 1, y: 2 },
              joints: { knee: { position: 0.4, velocity: 0.1, effort: 2 } },
              topicHealth: [{ name: "/g1/imu", status: "healthy", ageMs: 5 }],
            },
            capturedAtMs: 100,
            observedAtMs: 101,
            synchronized: true,
          };
        },
        listRobotIds: () => [ROBOT_ID],
        subscribe: () => () => undefined,
      },
    });
    await expect(harness.tools.require("invoke_hr_safeguard").execute(
      { objective: "walk forward" },
      toolExecution("mission-agent"),
    )).resolves.toMatchObject({ canonical: { verdict: "allow" } });
  });
  it("reports absent optional torque measurements without fabricating 43 invalid joints or zero torque", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-safeguard");
    let summary: JsonValue | undefined;
    runtime.dispatchHandler = async (robotId, _pluginId, input) => {
      const evidence = input.args.sensorEvidence as JsonObject;
      summary = evidence.jointSummary;
      expect(evidence.topicHealth).toMatchObject({ healthy: true, topics: [{ name: "rgb", status: "healthy" }] });
      return succeeded(robotId, input, { auditId: input.runId!, verdict: "allow", reason: "test only", risk: "low" });
    };
    const harness = await createHarness({ runtime, telemetry: {
      getSnapshot(robotId: string) { return { robotId, revision: 1, capturedAtMs: 100, observedAtMs: 101, synchronized: true,
        state: { blackboard: { arena: { simulation: true } },
          joints: Object.fromEntries(Array.from({ length: 43 }, (_, index) => [String(index), { position: 0.1, velocity: 0 }])),
          simulatorStreams: [{ name: "rgb", status: "healthy" }],
        } }; }, listRobotIds: () => [ROBOT_ID], subscribe: () => () => undefined,
    } });
    await harness.tools.require("invoke_hr_safeguard").execute({ objective: "test transfer" }, toolExecution("mission-agent"));
    expect(summary).toMatchObject({ numJoints: 43, nonFiniteValues: 0, maxAbsTorqueNm: null,
      missingEffortValues: 43, measuredEffortValues: 0, maxAbsVelocityRadS: 0 });
  });

  it("reserves terminal mutation of the active Mission for mission_commit without weakening immutable records", async () => {
    const store = new InMemoryMissionDomainStore({ now: monotonicClock() });
    const runtime = new FakeRuntime().activate("mission-agent");
    const harness = await createHarness({ runtime, store });
    const missionRunId = "active-terminal-owner-test";
    Object.assign(runtime.supervisor.get(ROBOT_ID, "mission-agent")!, { activeRunId: missionRunId });
    runtime.dispatchHandler = async (robotId, _pluginId, input) => {
      for (const state of ["completed", "blocked", "failed"]) {
        await expect(harness.tools.require("update_mission_state").execute({ missionRunId, expectedRevision: 1,
          state, summary: "premature terminal mutation" }, toolExecution("mission-agent"))).rejects.toThrow(/MISSION_TERMINAL_COMMIT_REQUIRED/);
      }
      expect(store.read(ROBOT_ID, missionRunId)?.state).toBe("running");
      return succeeded(robotId, input, { missionRunId, state: "blocked", summary: "Trusted terminal blocked outcome" });
    };
    const outcome = await harness.service.dispatch({ kind: "mission", robotId: ROBOT_ID, commandId: "terminal-owner-command",
      runId: missionRunId, args: { objective: "test only" }, deadlineMs: Date.now() + 10_000,
      principal: { id: "operator", kind: "user", roles: ["operator"] }, sourceAgentId: "test-ingress",
      sourceSessionId: "test-session", expectedRevision: 0 });
    expect(outcome.execution.status).toBe("succeeded");
    expect(outcome.mission).toMatchObject({ state: "blocked", summary: "Trusted terminal blocked outcome", revision: 2 });
  });

  it("rechecks Agent scope and fails closed when durable state or synchronized telemetry is absent", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-maintenance");
    const harness = await createHarness({ runtime });

    expect([...harness.tools.definitions.keys()].sort()).toEqual([
      "invoke_hr_maintenance",
      "invoke_hr_navigation",
      "invoke_hr_safeguard",
      "invoke_vision_observer",
      "read_mission_state",
      "run_diagnostics",
      "schedule_maintenance",
      "update_mission_state",
    ]);
    await expect(harness.tools.require("run_diagnostics").execute(
      {}, toolExecution("mission-agent"),
    )).rejects.toThrow(/TOOL_SCOPE_VIOLATION/);
    await expect(harness.tools.require("read_mission_state").execute(
      {}, toolExecution("hr-maintenance"),
    )).rejects.toThrow(/TOOL_SCOPE_VIOLATION/);
    await expect(harness.tools.require("read_mission_state").execute(
      {}, toolExecution("mission-agent"),
    )).rejects.toThrow(/MISSION_STORE_UNAVAILABLE/);
    await expect(harness.tools.require("run_diagnostics").execute(
      {}, toolExecution("hr-maintenance"),
    )).rejects.toThrow(/TELEMETRY_UNAVAILABLE/);
    await expect(harness.tools.require("read_mission_state").execute(
      {}, unboundToolExecution(),
    )).rejects.toThrow(/AGENT_SCOPE_UNBOUND/);
  });

  it("grounds diagnostics in synchronized telemetry and CAS-updates maintenance schedules", async () => {
    const store = new InMemoryMissionDomainStore({ now: monotonicClock() });
    const runtime = new FakeRuntime().activate("hr-maintenance");
    const harness = await createHarness({
      store,
      runtime,
      telemetry: {
        getSnapshot(robotId: string) {
          return {
            robotId,
            revision: 4,
            state: { battery: { percent: 48 }, joints: { knee: "nominal" } },
            capturedAtMs: 100,
            observedAtMs: 101,
            synchronized: true,
          };
        },
        listRobotIds: () => [ROBOT_ID],
        subscribe: () => () => undefined,
      },
    });

    await expect(harness.tools.require("run_diagnostics").execute(
      { checks: ["battery", "joints"] }, toolExecution("hr-maintenance"),
    )).resolves.toMatchObject({
      canonical: {
        robotId: ROBOT_ID,
        checks: ["battery", "joints"],
        synchronized: true,
        state: { battery: { percent: 48 } },
      },
    });
    await expect(harness.tools.require("schedule_maintenance").execute(
      { scheduleId: "oil", expectedRevision: "0" }, toolExecution("hr-maintenance"),
    )).rejects.toThrow(/expectedRevision/);

    const created = await harness.tools.require("schedule_maintenance").execute({
      scheduleId: "battery-cycle",
      expectedRevision: 0,
      scheduledForMs: 5_000,
      details: { bay: "A" },
    }, toolExecution("hr-maintenance")) as { canonical: any };
    expect(created.canonical.maintenance).toMatchObject({
      missionRunId: "maintenance:battery-cycle",
      state: "pending",
      revision: 1,
    });
    await expect(harness.tools.require("schedule_maintenance").execute({
      scheduleId: "battery-cycle",
      expectedRevision: 1,
      state: "completed",
      summary: "battery cycled",
    }, toolExecution("hr-maintenance"))).resolves.toMatchObject({
      canonical: { maintenance: { state: "completed", revision: 2 } },
    });
    await expect(harness.tools.require("schedule_maintenance").execute({
      scheduleId: "battery-cycle",
      expectedRevision: 1,
      summary: "stale writer",
    }, toolExecution("hr-maintenance"))).rejects.toMatchObject({
      code: "MISSION_REVISION_CONFLICT",
    });
  });

  it("rejects a wrong mission terminal run and persists the failure instead of a false commit", async () => {
    const store = new InMemoryMissionDomainStore({ now: monotonicClock() });
    const runtime = new FakeRuntime().activate("mission-agent");
    const harness = await createHarness({ store, runtime });
    runtime.dispatchHandler = async (robotId, _pluginId, input) => succeeded(robotId, input, {
      missionRunId: "another-run",
      state: "completed",
      summary: "wrong correlation",
    });

    await expect(harness.service.dispatch({
      kind: "mission",
      robotId: ROBOT_ID,
      commandId: "mission-command-bad",
      runId: "mission-run-bad",
      args: {},
      deadlineMs: Date.now() + 10_000,
      principal: { id: "operator", kind: "user", roles: ["operator"] },
      sourceAgentId: "g1-domain-ingress",
      sourceSessionId: "event:bad",
      expectedRevision: 0,
    })).rejects.toThrow(/does not match/);
    expect(store.read(ROBOT_ID, "mission-run-bad")).toMatchObject({
      state: "failed",
      revision: 2,
      summary: expect.stringContaining("invalid mission terminal result"),
    });
  });

  it("aborts pending HR proxy work and unregisters every tool on unload", async () => {
    const runtime = new FakeRuntime().activate("mission-agent", "hr-navigation");
    const harness = await createHarness({ runtime });
    const entered = vi.fn();
    runtime.dispatchHandler = async (_robotId, _pluginId, _input, options) => {
      entered();
      const signal = options?.signal;
      return new Promise<ExecutionResult>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    };

    const pending = harness.tools.require("invoke_hr_navigation").execute(
      { goal: "dock" }, toolExecution("mission-agent"),
    );
    await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce());
    await harness.dispose();
    await expect(pending).rejects.toThrow(/unloaded/);
    expect(harness.tools.definitions.size).toBe(0);
  });

  it("turns malformed structural ingress into a correlated fail-closed RobotEvent", async () => {
    const runtime = new FakeRuntime().activate("mission-agent");
    const harness = await createHarness({ runtime });
    const response = await harness.service.dispatchRobotEvent(ROBOT_ID, {
      eventId: "event-invalid",
      runId: "mission-invalid",
      type: "mission.requested",
      severity: "info",
      source: { kind: "system", id: "g1-overlay" },
      timestampMs: Date.now(),
      payload: { args: {} },
    });
    expect(response).toMatchObject({
      runId: "mission-invalid",
      type: "mission.blocked",
      severity: "error",
      payload: {
        rejected: true,
        targetPluginId: "mission-agent",
        reason: expect.stringContaining("commandId"),
      },
    });
    expect(runtime.dispatches).toHaveLength(0);
  });
});

function spec(
  id: string,
  priorityTier: DshAgentPluginSpec["priorityTier"],
  toolAllowlist: readonly string[],
  terminalResult: string,
  requiredModalities: DshAgentPluginSpec["requiredModalities"] = ["text"],
): DshAgentPluginSpec {
  return {
    id,
    preset: `test-${id}`,
    subscriptions: [],
    toolAllowlist,
    ...(id === "hr-navigation" ? { dispatchAllowlist: ["navigation_goal"] } : {}),
    ...(id === "hr-manipulation" ? { dispatchAllowlist: ["manipulation_goal"] } : {}),
    requiredModalities,
    interactionMode: "request-response",
    priorityTier,
    publishes: [],
    modelRole: id === "hr-safeguard" ? "fast-safety"
      : id === "hr-maintenance" ? "maintenance"
        : requiredModalities.includes("image") ? "vision" : "reasoning",
    terminalResult,
  };
}

function key(robotId: string, pluginId: string): string {
  return `${robotId}/${pluginId}`;
}

function succeeded(
  robotId: string,
  input: DispatchInvocation,
  canonicalJson: JsonValue,
): ExecutionResult {
  if (input.runId === undefined) throw new Error("fake dispatch requires runId");
  return {
    status: "succeeded",
    canonicalJson,
    commandId: input.commandId,
    runId: input.runId,
    robotId,
    toolName: input.toolName,
    mediaRefs: [],
    startedAtMs: 1,
    completedAtMs: 2,
    durationMs: 1,
    finalResources: [],
  };
}

function toolExecution(
  pluginId: string,
  signal = new AbortController().signal,
  callId = `call-${pluginId}`,
): ToolRunContext {
  return {
    callId,
    rootCallId: `root-${callId}`,
    name: "test",
    arguments: {},
    token: Symbol("domain-tool") as ToolRunContext["token"],
    signal,
    agent: { id: stableAgentSessionId(ROBOT_ID, pluginId) } as ToolRunContext["agent"],
    deferContext() {},
    concludeTurn() {},
  } as unknown as ToolRunContext;
}

function unboundToolExecution(): ToolRunContext {
  const base = toolExecution("not-active");
  return { ...base, agent: { id: "unbound-session" } } as unknown as ToolRunContext;
}

function monotonicClock(): () => number {
  let value = 100;
  return () => value++;
}

it("pages large diagnostic output without reducing internal Safeguard or UI evidence", async () => {
  const objects = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`/World/item${i}`, { id: i, measured: "x".repeat(1000) }]));
  const arena = { simulation: true, objects }, state = { blackboard: { arena }, safety: { state: "ACTIVE" },
    pose: { x: 1, y: 2 }, joints: { knee: { position: 0.4, velocity: 0.1 } }, simulatorStreams: [{ name: "rgb", status: "healthy" }] };
  const before = JSON.stringify(state);
  const runtime = new FakeRuntime().activate("hr-maintenance", "mission-agent", "hr-safeguard");
  runtime.dispatchHandler = async (robotId, _pluginId, input) => {
    expect((input.args.sensorEvidence as JsonObject).arena).toEqual(arena);
    return succeeded(robotId, input, { auditId: input.runId!, verdict: "block", reason: "test only", risk: "high" });
  };
  const harness = await createHarness({ runtime, telemetry: {
    getSnapshot(robotId: string) { return { robotId, revision: 1, capturedAtMs: 100, observedAtMs: 101, synchronized: true, state }; },
    listRobotIds: () => [ROBOT_ID], subscribe: () => () => undefined,
  } });
  const tool = harness.tools.require("run_diagnostics");
  const root = await tool.execute({ checks: ["observed-health"] }, toolExecution("hr-maintenance")) as { canonical: JsonObject };
  expect(JSON.stringify(root.canonical).length).toBeLessThan(32000);
  expect(root.canonical.pagination).toBeDefined();
  const recovered: Record<string, unknown> = {}; let offset: number | null = 0;
  while (offset !== null) {
    const result = await tool.execute({ path: "/state/blackboard/arena/objects", offset, limit: 80 }, toolExecution("hr-maintenance")) as { canonical: any };
    expect(JSON.stringify(result.canonical).length).toBeLessThanOrEqual(32000);
    expect(result.canonical.sourceIdentity).toMatchObject({ capturedAtMs: 100, observedAtMs: 101 });
    Object.assign(recovered, result.canonical.observation); offset = result.canonical.pagination.nextOffset;
  }
  expect(recovered).toEqual(objects);
  await harness.tools.require("invoke_hr_safeguard").execute({ objective: "test only" }, toolExecution("mission-agent"));
  expect(JSON.stringify(state)).toBe(before);
});
