import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@clawspine/core";
import { createUserMessage, SessionId, ToolCallId } from "../src/compat/index.js";
import {
  AgentLoop,
  AgentRegistry,
  Context,
  LlmRuntime,
  NativeToolExecutor,
  SessionProjectionRegistry,
  SessionStore,
  SystemPrompt,
  ToolRuntime,
} from "../src/compat/agent-loop.js";
import NativeRobotRuntime from "../src/native.js";
import { mountBodyPlugin } from "../src/body-plugin.js";
import {
  createMobileBodyClient,
  type MobileBodyBackend,
  type MobileGoalExecutionContext,
  type MobileTelemetrySample,
} from "../src/mobile-body-adapter.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

async function setupMobileHarness() {
  const workspace = await mkdtemp(join(tmpdir(), "clawspine-v2-mobile-"));
  cleanups.push(() => rm(workspace, { recursive: true, force: true }));

  let telemetry: MobileTelemetrySample = {
    pose: { x: 0, y: 0, yaw: 0, z: 0.78 },
    velocity: { vx: 0, vy: 0, wz: 0 },
    batteryPct: 88,
    obstacleClearanceM: 2.5,
    tiltDeg: 1.2,
    localizationQuality: 0.98,
    pelvisHeightM: 0.78,
    fault: null,
  };
  const telemetryListeners = new Set<(s: MobileTelemetrySample) => void>();
  const pushTelemetry = (patch: Partial<MobileTelemetrySample>) => {
    telemetry = { ...telemetry, ...patch };
    for (const fn of telemetryListeners) fn(telemetry);
  };

  const activeExecutions = new Map<
    string,
    { ctx: MobileGoalExecutionContext; resolve: (res: JsonObject) => void; reject: (err: Error) => void }
  >();
  const holdCalls: string[] = [];
  const estopCalls: string[] = [];

  const backend: MobileBodyBackend = {
    robotId: "g1-mobile-test",
    embodiment: "unitree-g1-whole-body",
    hasArms: true,
    hasPosture: true,
    cameras: ["rgb", "depth", "third_person"],
    envelope: {
      maxLinearVelMps: 0.9,
      maxAngularVelRadps: 1.2,
      geofenceRadiusM: 12.0,
      minObstacleClearanceM: 0.35,
      maxTiltDeg: 15.0,
      pelvisHeightRangeM: [0.58, 0.84],
    },
    readTelemetry: () => telemetry,
    subscribeTelemetry: fn => {
      telemetryListeners.add(fn);
      return () => telemetryListeners.delete(fn);
    },
    executeGoal: ctx =>
      new Promise<JsonObject>((resolve, reject) => {
        const doneResolve = (res: JsonObject) => {
          activeExecutions.delete(ctx.id);
          resolve(res);
        };
        const doneReject = (err: Error) => {
          activeExecutions.delete(ctx.id);
          reject(err);
        };
        activeExecutions.set(ctx.id, { ctx, resolve: doneResolve, reject: doneReject });
        ctx.signal.addEventListener(
          "abort",
          () => {
            doneReject(new Error(String(ctx.signal.reason ?? "aborted")));
          },
          { once: true },
        );
      }),
    holdMotion: reason => {
      holdCalls.push(reason);
    },
    emergencyStop: reason => {
      estopCalls.push(reason);
    },
    clearFault: () => {
      pushTelemetry({ fault: null });
    },
  };

  const ctx = new Context();
  cleanups.push(() => ctx.fiber.dispose());
  new SessionStore(ctx);
  new SessionProjectionRegistry(ctx);
  await ctx.plugin(AgentRegistry).await();
  new LlmRuntime(ctx);
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await ctx.plugin(AgentLoop, { agents: [] }).await();

  const nativeFiber = ctx.plugin(NativeRobotRuntime, {
    robotId: "g1-mobile-test",
    workspace,
    defaultSessionId: "mobile-v2",
    environment: "real",
    profile: "operate",
    bodyProtocol: true,
  });
  await nativeFiber.await();
  const robot = ctx.clawspineRobot;
  await robot.ready;

  const client = createMobileBodyClient(backend);
  cleanups.push(async () => {
    await client.dispose?.();
  });

  const mounted = await mountBodyPlugin({ ctx, robot, client });
  cleanups.push(() => mounted.dispose());

  const handle = await ctx.agents.create({
    sessionId: SessionId("mobile-v2"),
    meta: { cwd: workspace },
  });
  handle.agent.model.select({ provider: "mock", model: "mock-model" });
  mounted.bridge.attachAgent(handle.agent, true);
  cleanups.push(() => handle.dispose());

  let callSeq = 0;
  const invoke = (name: string, args: JsonObject = {}, signal = new AbortController().signal) =>
    ctx.tools
      .execute({
        calls: [
          {
            type: "tool-call",
            id: ToolCallId(`mob-${++callSeq}`),
            name,
            arguments: JSON.stringify(args),
          },
        ],
        agent: handle.agent,
        signal,
      })
      .then(batch => batch.results[0]!.result);

  return {
    ctx,
    robot,
    client,
    mounted,
    handle,
    invoke,
    pushTelemetry,
    activeExecutions,
    holdCalls,
    estopCalls,
  };
}

describe("ClawSpine v2 Mobile / Whole-Body BodyClient mounted via universal mountBodyPlugin", () => {
  it("registers clean operate mobile + whole-body tool surface without legacy governance clutter", async () => {
    const { invoke } = await setupMobileHarness();

    // Legacy RSI / governance tools remain hidden in operate mode.
    expect((await invoke("load_robot_module", { path: "x.mjs" })).isError).toBe(true);
    expect((await invoke("recover_robot", { reason: "x" })).isError).toBe(true);
    expect((await invoke("emergency_stop", { reason: "x" })).isError).toBe(true);

    // Deterministic L1 geofence check rejects target beyond 12m radius without moving.
    const bad = await invoke("check", { skill: "navigate", params: { x: 20, y: 0 } });
    expect(bad.isError).toBe(false);
    expect((bad.value as { reachable: boolean; violations: string[] }).reachable).toBe(false);
    expect((bad.value as { violations: string[] }).violations.some(v => v.includes("geofence"))).toBe(true);

    const good = await invoke("check", { skill: "navigate", params: { x: 3, y: 4 } });
    expect(good.isError).toBe(false);
    expect((good.value as { reachable: boolean; estimatedDurationS: number }).reachable).toBe(true);
    expect(typeof (good.value as { estimatedDurationS: number }).estimatedDurationS).toBe("number");

    // Out-of-geofence navigate is deterministically blocked by L1 envelope.
    const rejected = await invoke("navigate", { x: 20, y: 0 });
    expect(rejected.isError).toBe(true);
  });

  it("supports concurrent base + right_arm goals, selective preemption, and onAttention slow-down without freezing", async () => {
    const { invoke, activeExecutions, handle } = await setupMobileHarness();

    // Start long navigation (base) with 5s bounded wait.
    const navPromise = invoke("navigate", { x: 5, y: 0, waitMs: 5000 });
    await new Promise(r => setTimeout(r, 30));
    const [navGoalId, navExec] = [...activeExecutions.entries()][0]!;
    expect(navExec.ctx.resources).toEqual(["base"]);
    expect(navExec.ctx.speedScale()).toBe(1.0);

    // User speaks casually via DSH inbox while robot is navigating ->
    // wait unblocks, base slows to 0.35x (onAttention: "slow"), goal stays RUNNING!
    handle.agent.inbox.append(
      "next-step",
      createUserMessage({ content: [{ type: "text", text: "顺便帮我看看桌子" }], source: { kind: "user" } }),
    );
    const navResult = await navPromise;
    expect(navResult.isError).toBe(false);
    expect(navResult.value).toMatchObject({
      goalId: navGoalId,
      status: "running",
      waitEndedBy: "attention",
      attentionPolicyApplied: "slow",
    });
    expect(navExec.ctx.speedScale()).toBeCloseTo(0.35, 2);

    // Concurrently run right_arm manipulation while base is STILL navigating!
    const armPromise = invoke("manipulate", {
      intent: "raise_right_hand",
      arm: "right_arm",
      waitMs: 5000,
    });
    await new Promise(r => setTimeout(r, 30));
    expect(activeExecutions.size).toBe(2);
    const armEntry = [...activeExecutions.entries()].find(([id]) => id !== navGoalId)!;
    expect(armEntry[1].ctx.resources).toEqual(["right_arm"]);
    expect(activeExecutions.has(navGoalId)).toBe(true);

    // Complete arm manipulation cleanly.
    armEntry[1].resolve({ grasped: true });
    const armResult = await armPromise;
    expect(armResult.isError).toBe(false);
    expect(armResult.value).toMatchObject({ status: "succeeded" });

    // Preempt base navigation with a newer navigate goal -> old base goal is preempted!
    const nav2Promise = invoke("navigate", { x: 2, y: 1, waitMs: 5000 });
    await new Promise(r => setTimeout(r, 30));
    expect(activeExecutions.has(navGoalId)).toBe(false);
    const [nav2Id, nav2Exec] = [...activeExecutions.entries()][0]!;
    expect(nav2Id).not.toBe(navGoalId);
    nav2Exec.resolve({ reached: true });
    const nav2Result = await nav2Promise;
    expect(nav2Result.isError).toBe(false);
    expect(nav2Result.value).toMatchObject({ status: "succeeded" });
  });

  it("enforces local watch hold reflex, auto-recovers HOLD, and requires human-minted resume() after fast-stop", async () => {
    const { invoke, pushTelemetry, activeExecutions, handle, holdCalls, estopCalls } =
      await setupMobileHarness();

    // Register local obstacle watch with hold reflex.
    const w = await invoke("watch", {
      id: "front_obstacle",
      when: "obstacleClearanceM < 0.5",
      once: true,
      do: "hold",
    });
    expect(w.isError).toBe(false);

    const navPromise = invoke("navigate", { x: 4, y: 0, waitMs: 5000 });
    await new Promise(r => setTimeout(r, 30));
    expect(activeExecutions.size).toBe(1);

    // Obstacle approaches -> watch fires local hold reflex (HOLD, never hard E-stop!).
    pushTelemetry({ obstacleClearanceM: 0.42 });
    const navRes = await navPromise;
    expect(navRes.isError).toBe(false);
    expect(navRes.value).toMatchObject({ status: "held", state: { mode: "HOLD" } });
    expect(holdCalls.length).toBeGreaterThanOrEqual(1);
    expect(estopCalls.length).toBe(0);

    // Obstacle clears -> HOLD auto-recovers on next motion command WITHOUT human resume()!
    pushTelemetry({ obstacleClearanceM: 1.8 });
    const turnPromise = invoke("turn", { deltaYawRad: 0.5, waitMs: 5000 });
    await new Promise(r => setTimeout(r, 30));
    const [, turnExec] = [...activeExecutions.entries()][0]!;
    turnExec.resolve({ yaw: 0.5 });
    const turnRes = await turnPromise;
    expect(turnRes.isError).toBe(false);
    expect(turnRes.value).toMatchObject({ status: "succeeded" });

    // Human fast-stop via native DSH inbox ("停一下") -> immediate hard stop + PAUSED latch.
    handle.agent.inbox.append(
      "next-step",
      createUserMessage({ content: [{ type: "text", text: "停一下" }], source: { kind: "user" } }),
    );
    await new Promise(r => setTimeout(r, 30));
    expect(estopCalls.length).toBe(1);

    // Agent cannot move or call resume() without human continuation intent.
    expect((await invoke("turn", { deltaYawRad: 0.2 })).isError).toBe(true);
    expect((await invoke("resume")).isError).toBe(true);

    // Human says "继续吧" -> channel mints one-shot resume authority -> resume() clears PAUSED!
    handle.agent.inbox.append(
      "next-turn",
      createUserMessage({ content: [{ type: "text", text: "继续吧" }], source: { kind: "user" } }),
    );
    await new Promise(r => setTimeout(r, 30));
    const resumed = await invoke("resume");
    expect(resumed.isError).toBe(false);
    expect(resumed.value).toMatchObject({ resumed: true, state: { mode: "READY" } });
  });
});
