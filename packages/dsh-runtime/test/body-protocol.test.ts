import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import NativeRobotRuntime, { HUMAN_RULES } from "../src/native.js";
import { mountBodyPlugin } from "../src/body-plugin.js";
import type { BodyClient, BodyEvent, BodyGoal, BodyManifest, BodyState, GoalWaitResult } from "../src/body-protocol.js";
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

function createFakeBodyClient(overrides: Partial<BodyManifest> = {}) {
  const listeners = new Set<(event: BodyEvent) => void>();
  let currentState: BodyState = {
    mode: "READY",
    activeGoals: [],
    digest: { pose: [0, 0, 0] },
  };
  let epoch = 0;
  let seq = 0;
  let pendingResolve: ((res: GoalWaitResult) => void) | undefined;
  const attentionCalls: Array<{ goalId: string; policy: string }> = [];
  const stopCalls: Array<unknown> = [];
  const resumeCalls: Array<unknown> = [];

  const manifest: BodyManifest = {
    robotId: "v2-test-bot",
    embodiment: "mobile-bimanual",
    frames: ["base_link", "camera_optical"],
    cameras: ["rgb", "depth"],
    signals: [{ name: "left.gripper.load", unit: "Nm", hz: 50 }],
    resources: ["base", "left_arm", "right_arm"],
    skills: [
      {
        name: "navigate",
        description: "Navigate mobile base to target pose.",
        params: { type: "object", properties: { x: { type: "number" } }, required: ["x"], additionalProperties: false },
        resources: ["base"],
        defaultWaitMs: 3_000,
        onAttention: "slow",
        preemptible: "anytime",
        stage: "stable",
      },
      {
        name: "move_to",
        description: "Move arm end-effector to Cartesian target.",
        params: { type: "object", properties: { arm: { type: "string" } }, required: ["arm"], additionalProperties: false },
        resources: ["left_arm"],
        defaultWaitMs: 15_000,
        onAttention: "continue",
        preemptible: "at_safe_point",
        stage: "stable",
      },
    ],
    envelope: { maxLinearSpeedMps: 0.6, minArmClearanceM: 0.04 },
    supervision: "attended",
    ...overrides,
  };

  const client: BodyClient = {
    async manifest() { return manifest; },
    async state() { return currentState; },
    async look() { return { state: currentState, details: { ok: true } }; },
    async check() { return { reachable: true, minClearanceM: 0.12, estimatedDurationS: 2.5, violations: [] }; },
    async startGoal(skill, params) {
      epoch += 1;
      const goal: BodyGoal = { id: `goal-${epoch}`, skill, params, resources: [skill === "navigate" ? "base" : "left_arm"], epoch, status: "running" };
      currentState = { mode: "READY", activeGoals: [{ id: goal.id, skill, resources: goal.resources, epoch, status: "running" }], digest: currentState.digest };
      return goal;
    },
    async awaitGoal(goalId, waitMs, signal) {
      return await new Promise<GoalWaitResult>(resolve => {
        pendingResolve = resolve;
        const timer = setTimeout(() => {
          pendingResolve = undefined;
          resolve({
            goal: { id: goalId, skill: "navigate", params: {}, resources: ["base"], epoch, status: "running" },
            state: currentState,
            waitEndedBy: "timeout",
          });
        }, waitMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          pendingResolve = undefined;
          resolve({
            goal: { id: goalId, skill: "navigate", params: {}, resources: ["base"], epoch, status: "running" },
            state: currentState,
            waitEndedBy: "attention",
          });
        }, { once: true });
      });
    },
    async cancelGoal() {
      currentState = { mode: "HOLD", activeGoals: [], digest: currentState.digest };
      return currentState;
    },
    async attention(goalId, policy) {
      attentionCalls.push({ goalId, policy });
      return currentState;
    },
    async stop(options) {
      stopCalls.push(options);
      currentState = { mode: options?.hard ? "PAUSED" : "HOLD", activeGoals: [], digest: currentState.digest };
      return currentState;
    },
    async resume(options) {
      resumeCalls.push(options);
      currentState = { mode: "READY", activeGoals: [], digest: currentState.digest };
      return currentState;
    },
    async watch(spec) { return { id: spec.id }; },
    async unwatch() { return { removed: true }; },
    subscribe(onEvent) {
      listeners.add(onEvent);
      return () => { listeners.delete(onEvent); };
    },
  };

  return {
    client,
    manifest,
    attentionCalls,
    stopCalls,
    resumeCalls,
    setState(next: BodyState) { currentState = next; },
    finishGoal(goalId: string) {
      currentState = { mode: "READY", activeGoals: [], digest: { arrived: true } };
      pendingResolve?.({
        goal: { id: goalId, skill: "navigate", params: {}, resources: ["base"], epoch, status: "succeeded" },
        state: currentState,
        waitEndedBy: "completed",
      });
    },
    emitEvent(partial: Omit<BodyEvent, "seq" | "t" | "state"> & { state?: BodyState }) {
      const event: BodyEvent = {
        seq: ++seq,
        t: Date.now(),
        state: partial.state ?? currentState,
        ...partial,
      };
      currentState = event.state;
      for (const fn of listeners) fn(event);
    },
  };
}

async function setupV2() {
  const workspace = await mkdtemp(join(tmpdir(), "clawspine-v2-body-"));
  const ctx = new Context();
  new SessionStore(ctx);
  new SessionProjectionRegistry(ctx);
  await ctx.plugin(AgentRegistry).await();
  new LlmRuntime(ctx);
  new SystemPrompt(ctx, {});
  new ToolRuntime(ctx);
  ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await ctx.plugin(AgentLoop, { agents: [] }).await();

  const nativeFiber = ctx.plugin(NativeRobotRuntime, {
    robotId: "v2-test-bot",
    workspace,
    environment: "real",
    profile: "operate",
    bodyProtocol: true,
  });
  await nativeFiber.await();
  const robot = ctx.clawspineRobot;
  await robot.ready;

  const fake = createFakeBodyClient();
  const mounted = await mountBodyPlugin({ ctx, robot, client: fake.client });
  const handle = await ctx.agents.create({
    sessionId: SessionId("v2-session"),
    meta: { cwd: workspace },
  });
  handle.agent.model.select({ provider: "mock", model: "mock-model" });
  mounted.bridge.attachAgent(handle.agent, true);

  let call = 0;
  const invoke = (name: string, args: unknown = {}, signal = new AbortController().signal) =>
    ctx.tools.execute({
      calls: [{ type: "tool-call", id: ToolCallId(`v2-${++call}`), name, arguments: JSON.stringify(args) }],
      agent: handle.agent,
      signal,
    }).then(batch => batch.results[0]!.result);

  return {
    ctx,
    robot,
    fake,
    mounted,
    handle,
    invoke,
    async close() {
      await mounted.dispose();
      await handle.dispose();
      await ctx.fiber.dispose();
      await rm(workspace, { recursive: true, force: true });
    },
  };
}

describe("ClawSpine v2 BodyProtocol + EventBridge + Channel Authority", () => {
  it("runs operate profile with a concise <=200-word fact card and minimal manifest-generated tool surface", async () => {
    const t = await setupV2();
    try {
      const prompt = t.robot.instructions();
      expect(prompt).toContain("v2-test-bot");
      expect(prompt).toContain("Deterministic L1 safety envelope");
      expect(prompt).not.toContain(HUMAN_RULES);
      expect(prompt.split(/\s+/).length).toBeLessThan(200);

      // Legacy governance/module tools are hidden in operate+bodyProtocol mode.
      expect((await t.invoke("load_robot_module", { path: "x.mjs" })).isError).toBe(true);
      expect((await t.invoke("recover_robot", { reason: "x" })).isError).toBe(true);
      expect((await t.invoke("emergency_stop", { reason: "x" })).isError).toBe(true);

      // Clean v2 tools work out of the box and auto-attach state digest.
      expect(await t.invoke("check", { skill: "navigate", params: { x: 1.2 } })).toMatchObject({
        isError: false,
        value: { reachable: true, minClearanceM: 0.12 },
      });
      expect(await t.invoke("look", {})).toMatchObject({
        isError: false,
        value: { state: { mode: "READY" } },
      });
    } finally {
      await t.close();
    }
  });

  it("allows real-hardware HOLD auto-recovery and enforces one-shot channel-minted resume() authority", async () => {
    const t = await setupV2();
    try {
      // Agent soft stop enters HOLD without latching.
      const held = await t.invoke("stop", { reason: "replan" });
      expect(held).toMatchObject({ isError: false, value: { status: "held", state: { mode: "HOLD" } } });
      expect(t.robot.isHumanLatched()).toBe(false);
      // HOLD auto-clears via resume() without needing a human message.
      expect(await t.invoke("resume")).toMatchObject({ isError: false, value: { resumed: true, state: { mode: "READY" } } });

      // Human fast-stop utterance via inbox immediately pauses the robot.
      const stopMsg = createUserMessage({ content: [{ type: "text", text: "停一下" }], source: { kind: "user" } });
      t.handle.agent.inbox.append("next-step", stopMsg);
      await vi.waitFor(() => expect(t.robot.isHumanLatched()).toBe(true));
      expect(t.fake.stopCalls.at(-1)).toMatchObject({ hard: true, source: "human" });

      // Calling resume() without a fresh human message is rejected.
      expect((await t.invoke("resume")).isError).toBe(true);

      // Real human message mints one-shot resume authority.
      const continueMsg = createUserMessage({ content: [{ type: "text", text: "继续吧" }], source: { kind: "user" } });
      t.handle.agent.inbox.append("next-turn", continueMsg);
      expect(await t.invoke("resume")).toMatchObject({ isError: false, value: { resumed: true, state: { mode: "READY" } } });
      expect(t.robot.isHumanLatched()).toBe(false);

      // Hard FAULT (clearable: false) cannot be cleared by resume() even after a user message.
      t.fake.setState({ mode: "FAULT", fault: { clearable: false, reason: "Hardware E-stop button pressed" }, digest: {} });
      t.handle.agent.inbox.append("next-turn", createUserMessage({ content: [{ type: "text", text: "继续" }], source: { kind: "user" } }));
      expect((await t.invoke("resume")).isError).toBe(true);
    } finally {
      await t.close();
    }
  });

  it("unblocks bounded-wait tools immediately on user attention without cancelling the physical goal", async () => {
    const t = await setupV2();
    try {
      const navPromise = t.invoke("navigate", { x: 4.0, waitMs: 10_000 });
      await new Promise(r => setTimeout(r, 25));

      // Ambient events must NOT unblock the waiting tool.
      t.fake.emitEvent({
        type: "goal.progress",
        goalId: "goal-1",
        epoch: 1,
        level: "ambient",
        supersededBy: "goal_end",
        coalesceKey: "progress:goal-1",
        facts: { pct: 25 },
      });
      await new Promise(r => setTimeout(r, 25));

      // Real user message immediately unblocks wait and applies onAttention: "slow" (NOT hold/cancel).
      t.handle.agent.inbox.append("next-step", createUserMessage({ content: [{ type: "text", text: "改去左边的桌子" }], source: { kind: "user" } }));
      const result = await navPromise;
      expect(result).toMatchObject({
        isError: false,
        value: {
          goalId: "goal-1",
          status: "running",
          waitEndedBy: "attention",
          attentionPolicyApplied: "slow",
        },
      });
      expect(t.fake.attentionCalls).toEqual([{ goalId: "goal-1", policy: "slow" }]);
    } finally {
      await t.close();
    }
  });

  it("coalesces ambient events, wakes on wake events, and prunes stale goal_end events while keeping never-superseded facts", async () => {
    const t = await setupV2();
    try {
      // Two ambient progress events with same coalesceKey collapse into ONE pending message.
      await t.mounted.bridge.publish({
        type: "goal.progress",
        goalId: "goal-99",
        epoch: 1,
        seq: 1,
        t: Date.now(),
        level: "ambient",
        supersededBy: "goal_end",
        coalesceKey: "prog:99",
        facts: { pct: 20 },
        state: { mode: "READY", digest: {} },
      });
      await t.mounted.bridge.publish({
        type: "goal.progress",
        goalId: "goal-99",
        epoch: 1,
        seq: 2,
        t: Date.now(),
        level: "ambient",
        supersededBy: "goal_end",
        coalesceKey: "prog:99",
        facts: { pct: 60 },
        state: { mode: "READY", digest: {} },
      });
      expect(t.handle.agent.inbox.nextStep).toHaveLength(1);
      const firstText = (t.handle.agent.inbox.nextStep[0]!.content as Array<{ type: string; text?: string }>)[0]!.text ?? "";
      expect(firstText).toContain('"pct":60');

      // Ending goal-99 eagerly prunes the stale ambient progress event from nextStep.
      t.mounted.bridge.markGoalTransition("goal-99", 1, true);
      expect(t.handle.agent.inbox.nextStep).toHaveLength(0);

      // A critical semantic fact with supersededBy: "never" wakes the agent and survives pre-step even after goal-99 ended.
      const admittedTexts: string[] = [];
      t.ctx.on("agent/pre-step", async ({ messages }, next) => {
        const decision = await next();
        if (decision.kind === "enter") {
          for (const msg of decision.messages) {
            const txt = (msg.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
            admittedTexts.push(txt);
          }
        }
        return { kind: "reject" }; // stop before real LLM call in offline test
      });
      await t.mounted.bridge.publish({
        type: "object.dropped",
        goalId: "goal-99",
        epoch: 1,
        seq: 3,
        t: Date.now(),
        level: "interrupt",
        supersededBy: "never",
        facts: { arm: "left" },
        state: { mode: "HOLD", digest: {} },
      });
      await vi.waitFor(() => expect(admittedTexts.some(txt => txt.includes("object.dropped"))).toBe(true));
    } finally {
      await t.close();
    }
  });
});
