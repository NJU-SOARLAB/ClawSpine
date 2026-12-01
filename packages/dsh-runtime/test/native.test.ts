import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import NativeRobotRuntime, { HUMAN_RULES, type Config } from "../src/native.js";
import { type ToolRunContext, ToolCallId, SessionId } from "../src/compat/index.js";
import { AgentLoop, AgentRegistry, Context, LlmRuntime, SessionProjectionRegistry, SessionStore, SystemPrompt, PtcExecutor, NativeToolExecutor, ToolRuntime } from "../src/compat/agent-loop.js";
async function setup(defaultSessionId?: string, config: Partial<Config> = {}) {
  const workspace = await mkdtemp(join(tmpdir(), "clawspine-native-runtime-test-"));
  const ctx = new Context();
  new SessionStore(ctx); new SessionProjectionRegistry(ctx); await ctx.plugin(AgentRegistry).await(); new LlmRuntime(ctx);
  new SystemPrompt(ctx, {}); new ToolRuntime(ctx); const releaseExecutor = ctx.tools.setExecutor(new NativeToolExecutor(ctx)); await ctx.plugin(AgentLoop, { agents: [] }).await();
  // Only the code execution substrate is a test fixture; actual DSH run_code dispatch/registry/logging is used.
  ctx.provide("workingDirectory", { ensure: async () => workspace });
  ctx.provide("ptcRuntime", { resolve: (request: object) => ({ timeoutMs: 60000, ...request }), programFormat: "function-body", language: "typescript", isolation: "test-only", run: async (request: {
    program: string; bindings: Array<{ global: string; functions: Record<string, (args: unknown) => Promise<unknown>> }>;
  }) => {
    const tools = request.bindings.find(binding => binding.global === "tools")!.functions;
    const run = new Function("tools", `return (async () => { ${request.program} })()`);
    return { value: await run(tools), logs: [] };
  } });
  const nativeFiber = ctx.plugin(NativeRobotRuntime, { robotId: "g1-test", workspace, ...(defaultSessionId ? { defaultSessionId } : {}), ...config });
  await nativeFiber.await();
  const service = ctx.clawspineRobot;
  await service.ready;
  const handle = await ctx.agents.create({ sessionId: SessionId("ordinary-native-session"), meta: { cwd: workspace } });
  let call = 0;
  const invoke = (name: string, args: unknown = {}, signal = new AbortController().signal) => ctx.tools.execute({
    calls: [{ type: "tool-call", id: ToolCallId(`native-${++call}`), name, arguments: JSON.stringify(args) }], agent: handle.agent, signal,
  }).then(batch => batch.results[0]!.result);
  return { ctx, service, handle, workspace, invoke, releaseExecutor, async close() { await handle.dispose(); await ctx.fiber.dispose(); await rm(workspace, { recursive: true, force: true }); } };
}

describe("thin native DSH robot service (offline, no robot or LLM)", () => {
  it("lets a platform replace embodiment-specific guidance while preserving human rules in benchmark profile and native authority", async () => {
    const test = await setup("ordinary-native-session", { robotId: "dual-x5-test", profile: "benchmark", platformGuidance: "Read measured dual X5 joints and robot cameras. Execute published joint trajectories." });
    try {
      const instructions = test.service.instructions();
      expect(instructions).toContain("Read measured dual X5 joints");
      expect(instructions).toContain(HUMAN_RULES);
      expect(instructions).not.toContain("execute_whole_body");
      expect(instructions).not.toContain("bodyPosture");
      expect(instructions).not.toContain("pelvis height");
      expect(test.service.getSessionBinding()).toEqual({ robotId: "dual-x5-test", sessionId: "ordinary-native-session" });
      await test.service.stop("Human Stop");
      expect((await test.invoke("robot_runtime_info"))).toMatchObject({ value: { stopped: true, stopSource: "human" } });
    } finally { await test.close(); }
  });
  it("persists live human settings changes for the simulator", async () => {
    const test = await setup(undefined, { environment: "simulation", simulationLifecycle: { baseURL: "http://127.0.0.1:1", tokenFile: "unused" } });
    try {
      await test.service.updateSettings({ observations: { depth: false }, allowSimulationRestart: false });
      await expect.poll(() => test.service.getSettings().observations.depth).toBe(false);
      expect(JSON.parse(await readFile(join(test.workspace, ".clawspine-settings.json"), "utf8"))).toMatchObject({ observations: { depth: false }, allowSimulationRestart: false });
      test.service.registerRecovery(async () => ({ ready: true }));
      const restart = await test.invoke("restart_simulation", { reason: "Explicit user request", humanRequested: true });
      expect(restart).toMatchObject({ isError: true, error: { message: "SIMULATION_RESTART_DISABLED_BY_HUMAN_SETTINGS" } });
      await test.service.updateSettings({ observations: { depth: true }, privilegedInfo: true });
      await expect.poll(() => test.service.getSettings().privilegedInfo).toBe(true);
    } finally { await test.close(); }
  });
  it("honors an explicit human natural-language resume without letting autonomous recovery override human Stop", async () => {
    const test = await setup(undefined, { environment: "simulation" });
    try {
      test.service.registerRecovery(async () => ({ safetyState: "BOOTING", sceneReset: false }));
      await test.service.stop("Human Stop");
      expect((await test.invoke("recover_robot", { reason: "autonomous retry" })).isError).toBe(true);
      expect((await test.invoke("recover_robot", { reason: "User explicitly asked to resume", humanRequested: true })))
        .toMatchObject({ isError: false, value: { stopped: false, automaticMotionReplay: false } });
    } finally { await test.close(); }
  });
  it("routes a requested real recovery through the platform check and preserves human stops", async () => {
    const test = await setup(undefined, { environment: "real" });
    try {
      const check = vi.fn(async () => ({ resourceReleased: true }));
      check.mockRejectedValueOnce(new Error("not in standby"));
      test.service.registerRecovery(check);
      await test.service.stop("controller timeout", "agent");
      const args = { reason: "operator requested recovery", humanRequested: true };
      expect((await test.invoke("recover_robot", args)).isError).toBe(true);
      expect(test.service.stoppedReason).toBe("controller timeout");
      expect(await test.invoke("recover_robot", args)).toMatchObject({ value: { stopped: false, automaticMotionReplay: false } });
      await test.service.stop("operator stop", "human");
      expect((await test.invoke("recover_robot", args)).isError).toBe(true);
      expect(check).toHaveBeenCalledTimes(2);
    } finally { await test.close(); }
  });
  it("declares simulation/real explicitly; agent-origin stops can self-recover after health check while restart stays simulation-only", async () => {
    for (const environment of ["real", "unknown", "simulation"] as const) {
      const test = await setup(undefined, { environment });
      try {
        expect(test.service.instructions()).toContain(`Environment: ${environment}`);
        expect((await test.invoke("robot_runtime_info"))).toMatchObject({ value: { environment, profile: "operate", simulationRestartAvailable: false } });
        expect((await test.invoke("restart_simulation", { reason: "test" })).isError).toBe(true);
        test.service.registerRecovery(async () => ({ safetyState: "READY" }));
        expect((await test.invoke("recover_robot", { reason: "test" })).isError).toBe(false);
      } finally { await test.close(); }
    }
  });
  it("recovers agent simulation stops without resetting the scene or overriding human Stop", async () => {
    const test = await setup(undefined, { environment: "simulation" });
    const recovery = vi.fn(async () => ({ safetyState: "BOOTING", healthValidationPending: true, sceneReset: false }));
    test.service.registerRecovery(recovery);
    try {
      expect((await test.invoke("emergency_stop", { reason: "Agent found invalid control" }))).toMatchObject({ value: { stopped: true, stopSource: "agent" } });
      expect((await test.invoke("recover_robot", { reason: "Control repaired; verify health" }))).toMatchObject({ value: { stopped: false, safetyState: "BOOTING", automaticMotionReplay: false } });
      await test.service.stop("Actual human pressed Stop");
      await test.invoke("emergency_stop", { reason: "Agent relabel attempt" });
      expect(test.service.stopSource).toBe("human");
      expect(test.service.stoppedReason).toBe("Actual human pressed Stop");
      expect((await test.invoke("recover_robot", { reason: "Agent resume attempt" })).isError).toBe(true);
      expect(recovery).toHaveBeenCalledOnce();
      expect(await test.service.recover("Human Resume button", "human")).toMatchObject({ stopped: false });
    } finally { await test.close(); }
  });
  it("never clears a stop arriving during recovery or a failed recovery", async () => {
    const test = await setup(undefined, { environment: "simulation" });
    try {
      let complete!: () => void;
      const unregister = test.service.registerRecovery(async () => {
        await new Promise<void>(resolve => { complete = resolve; }); return { safetyState: "BOOTING" };
      });
      await test.service.stop("Agent stop", "agent");
      const recovering = test.service.recover("retry", "agent");
      await test.service.stop("Human stop while recovering"); complete();
      await expect(recovering).rejects.toThrow("STOP_DURING_RECOVERY");
      expect(test.service.stopSource).toBe("human");
      unregister();
      test.service.registerRecovery(async () => { throw new Error("Measured drain unavailable"); });
      await expect(test.service.recover("human retry", "human")).rejects.toThrow("Measured drain unavailable");
      expect(test.service.stoppedReason).toBe("Human stop while recovering");
      expect(test.service.status().recovering).toBe(false);
    } finally { await test.close(); }
  });
  it("exposes a configured native Session binding without inventing an HR or claiming robot connectivity", async () => {
    const configured = await setup("ordinary-native-session");
    try {
      expect(configured.service.getSessionBinding()).toEqual({ robotId: "g1-test", sessionId: "ordinary-native-session" });
      expect(Object.isFrozen(configured.service.getSessionBinding())).toBe(true);
      expect(configured.ctx.get("clawspineDsh")).toBeUndefined();
      expect(configured.ctx.get("clawspineTelemetry")).toBeUndefined();
    } finally { await configured.close(); }
    const unconfigured = await setup();
    try { expect(unconfigured.service.getSessionBinding()).toBeUndefined(); }
    finally { await unconfigured.close(); }
  });
  it("serves an ordinary native agent and Code Mode with the same genuine registry context", async () => {
    const test = await setup();
    try {
      const scopes: ReturnType<NativeRobotRuntime["invocation"]>[] = [];
      const contexts: ToolRunContext[] = [];
      test.ctx.tools.register({ name: "robot_probe", description: "Offline probe", parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
        execute: async (_args, exec) => { contexts.push(exec); const invocation = test.service.invocation(exec, "robot_probe", {}, 1000); scopes.push(invocation); return { sessionId: invocation.sourceSessionId }; } });
      expect((await test.invoke("robot_probe")).isError).toBe(false);
      test.releaseExecutor();
      test.ctx.tools.setExecutor(new PtcExecutor(test.ctx));
      const nested = await test.invoke("run_code", { code: "return await tools.robot_probe({})", description: "Test real native nested dispatch" });
      expect(nested.isError, JSON.stringify(nested.content)).toBe(false);
      expect(scopes).toHaveLength(2);
      expect(scopes.every(scope => scope.sourceAgentId === "ordinary-native-session" && scope.priorityTier === "mission")).toBe(true);
      expect(contexts[0]!.parent).toBeUndefined(); expect(contexts[1]!.parent).toBeTypeOf("symbol");
      expect(contexts[1]!.agent).toBe(test.handle.agent);
      expect(test.ctx.get("clawspineDsh")).toBeUndefined();
      expect(test.handle.agent.session.snapshotEvents().filter(event => event.type === "tool/ptc-dispatch")).toHaveLength(1);
      expect(test.service.instructions()).toContain("Profile: operate");
    } finally { await test.close(); }
  });

  it("loads actual file plugins, routes their nested calls through DSH, replaces and unloads them", async () => {
    const test = await setup();
    try {
      let leafCalls = 0;
      test.ctx.tools.register({ name: "robot_leaf", description: "Offline leaf", parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
        execute: async (_args, exec) => { test.service.requireCaller(exec); leafCalls++; return { leafCalls }; } });
      const source = (version: number) => `export const inject=['clawspineRobot']; export function apply(ctx) {
        ctx.tools.register({name:'model_written',description:'A file plugin probe',parameters:{type:'object',properties:{},additionalProperties:false},
          output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
          execute:async(args,exec)=>({version:${version},leaf:await ctx.clawspineRobot.callTool('robot_leaf',args,exec)})});
      }`;
      await writeFile(join(test.workspace, "module.mjs"), source(1));
      const loaded = await test.invoke("load_robot_module", { path: "module.mjs" });
      expect(loaded.isError).toBe(false); expect(test.service.listModules()).toHaveLength(1);
      expect(await test.invoke("model_written")).toMatchObject({ isError: false, value: { version: 1, leaf: { leafCalls: 1 } } });
      await writeFile(join(test.workspace, "module.mjs"), source(2));
      const updated = await test.invoke("load_robot_module", { path: "module.mjs" });
      expect(updated.isError).toBe(false); expect(updated).not.toEqual(loaded);
      expect(await test.invoke("model_written")).toMatchObject({ isError: false, value: { version: 2, leaf: { leafCalls: 2 } } });
      const events = test.handle.agent.session.snapshotEvents();
      expect(events.filter(event => event.type === "tool/ptc-dispatch-start")).toHaveLength(2);
      expect(events.filter(event => event.type === "tool/ptc-dispatch")).toHaveLength(2);
      expect((await test.invoke("unload_robot_module", { path: "module.mjs" })).isError).toBe(false);
      expect((await test.invoke("model_written")).isError).toBe(true);
    } finally { await test.close(); }
  });

  it("loads the shipped example through the real native registry and executes its read-only bridge", async () => {
    const test = await setup();
    try {
      test.ctx.tools.register({ name: "read_whole_body_state", description: "CPU-only measured-state fixture",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
        execute: async () => ({ joints: { shoulder: .2 }, fixture: true }) });
      const example = await readFile(new URL("../../../scripts/rsi/context/module-example.mjs", import.meta.url), "utf8");
      await writeFile(join(test.workspace, "example.mjs"), example);
      expect((await test.invoke("load_robot_module", { path: "example.mjs" })).isError).toBe(false);
      expect(await test.invoke("example_robot_observation")).toMatchObject({ isError: false, value: { joints: { shoulder: .2 }, fixture: true } });
      expect((await test.invoke("unload_robot_module", { path: "example.mjs" })).isError).toBe(false);
    } finally { await test.close(); }
  });

  it("does not announce an unresolved plugin as loaded, and keeps cancellation/human stop independent of skills", async () => {
    const test = await setup();
    try {
      await writeFile(join(test.workspace, "pending.mjs"), "export const inject=['missing_service']; export function apply(){};");
      expect((await test.invoke("load_robot_module", { path: "pending.mjs" })).isError).toBe(true);
      expect(test.service.listModules()).toEqual([]);
      const stop = vi.fn(async () => undefined); test.service.registerStop(stop);
      test.ctx.tools.register({ name: "robot_probe", description: "Offline probe", parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: { type: "object", additionalProperties: true }, render: (_args, value) => [{ type: "text", text: JSON.stringify(value) }] },
        execute: async (_args, exec) => test.service.invocation(exec, "robot_probe", {}, 1000) });
      expect((await test.invoke("robot_probe", {}, AbortSignal.abort("user cancel"))).isError).toBe(true);
      await test.service.stop("Human stop outside model loop");
      expect(stop).toHaveBeenCalledWith("Human stop outside model loop");
      expect((await test.invoke("robot_probe")).isError).toBe(true);
      expect(test.service.stoppedReason).toBe("Human stop outside model loop");
    } finally { await test.close(); }
  });

  it("accepts dynamic-plugin realm JSON but never silently turns NaN into a null command", async () => {
    const test = await setup();
    try {
      const calls = vi.fn(async () => ({ measured: true }));
      const output = { schema: { type: "object" as const, additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }] };
      test.ctx.tools.register({ name: "robot_leaf", description: "Offline leaf", parameters: { type: "object", properties: {}, additionalProperties: true }, output, execute: calls });
      test.ctx.tools.register({ name: "realm_bridge", description: "Offline VM bridge", parameters: { type: "object", properties: {}, additionalProperties: true }, output,
        execute: async (_args, exec) => test.service.callTool("robot_leaf", runInNewContext("({ value: 1 })"), exec) });
      test.ctx.tools.register({ name: "invalid_bridge", description: "Offline invalid input bridge", parameters: { type: "object", properties: {}, additionalProperties: true }, output,
        execute: async (_args, exec) => test.service.callTool("robot_leaf", { value: Number.NaN }, exec) });
      expect((await test.invoke("realm_bridge")).isError).toBe(false);
      expect((await test.invoke("invalid_bridge")).isError).toBe(true);
      expect(calls).toHaveBeenCalledOnce();
    } finally { await test.close(); }
  });
});
