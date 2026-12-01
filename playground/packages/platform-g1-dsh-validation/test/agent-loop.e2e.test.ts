import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryMissionDomainStore, type JsonObject } from "@clawspine/core";
import ClawSpineDshRuntime, {
  stableAgentSessionId,
  type ClawSpineMediaHost,
  type PublishRobotMediaInput,
  type PublishedRobotMedia,
  type RobotMediaProvider,
} from "@clawspine/dsh-runtime";
import {
  createUserMessage,
  AttachmentStore,
  type ImageAttachmentRef,
  type SaveImageAttachment,
} from "@clawspine/dsh-runtime/compat";
import {
  AgentLoop,
  AgentRegistry,
  Context,
  JsonlSessionPersistence,
  LlmRuntime,
  SessionStore,
  SessionProjectionRegistry,
  SystemPrompt,
  ToolRuntime,
} from "@clawspine/dsh-runtime/compat/agent-loop";
import G1DshPlugin from "@clawspine/platform-g1-dsh";
import ClawSpineDomainTools from "../../../../packages/dsh-domain-tools/dist/index.js";
import { apply as applyNavigation } from "../../../../packages/hr-navigation/dist/index.js";
import { apply as applySafeguard } from "../../../../packages/hr-safeguard/dist/index.js";
import { apply as applyMission } from "../../../../packages/mission-agent/dist/index.js";
import {
  apply as applyMissionOperator,
} from "../../../../packages/mission-operator/dist/index.js";
import { afterEach, describe, expect, it } from "vitest";
import ClawSpineNavigationValidation, {
  VALIDATION_OPERATOR_PLUGIN_ID,
  VALIDATION_OPERATOR_PRESET,
  VALIDATION_PROVIDER,
  VALIDATION_MODEL,
  validationOperatorAgent,
} from "../src/index.js";

const temporaryRoots: string[] = [];

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("real supported DSH validation Agent loops", () => {
  it("publishes a friendly Web workspace identity for the operator", () => {
    expect(validationOperatorAgent).toMatchObject({
      id: VALIDATION_OPERATOR_PLUGIN_ID,
      displayName: "Validation Operator",
      webInteraction: "operator",
    });
  });

  it("persists the Web-visible operator and commits correlated Safeguard + Navigation terminals", async () => {
    const root = mkdtempSync(join(tmpdir(), "clawspine-g1-validation-"));
    temporaryRoots.push(root);
    const resultPath = join(root, "result.json");
    const ctx = new Context();
    new SessionStore(ctx);
    new SessionProjectionRegistry(ctx);
    new AgentRegistry(ctx);
    new LlmRuntime(ctx);
    new SystemPrompt(ctx, { personaPrefix: "Working directory: {{cwd}}" });
    new ToolRuntime(ctx, { mode: "native" });
    new JsonlSessionPersistence(ctx, {
      root: join(root, "sessions"),
      compression: "none",
    });
    new AgentLoop(ctx, { agents: [] });
    new MemoryAttachments(ctx);
    const disposeMedia = ctx.provide("clawspineMedia", new MemoryMediaHost());

    const runtime = new ClawSpineDshRuntime(ctx);
    const disposeSafeguard = applySafeguard({ clawspineDsh: runtime });
    const disposeNavigation = await applyNavigation({ clawspineDsh: runtime });
    const disposeMission = applyMission({ clawspineDsh: runtime });
    const missionStore = new InMemoryMissionDomainStore();
    const disposeMissionStore = ctx.provide("clawspineMissionStore", missionStore);
    new ClawSpineDomainTools(ctx);
    // Exercise the real Cordis Context/Service proxy boundary used by the
    // profile, including tools/result lifecycle hooks.
    const disposeMissionOperator = applyMissionOperator(
      ctx as unknown as Parameters<typeof applyMissionOperator>[0],
      { maxMissionDurationMs: 10_000 },
    );
    const validation = new ClawSpineNavigationValidation(ctx, {
      autorun: false,
      useFakePlatform: true,
      resultPath,
      deadlineMs: 10_000,
      startupTimeoutMs: 10_000,
      sensorRefreshMs: 25,
    });

    let now = Date.now();
    const g1 = new G1DshPlugin(ctx, {
      mode: "watchdog",
      agents: [
        { pluginId: "mission-agent", mode: "restore-or-create" },
        { pluginId: "hr-safeguard", mode: "restore-or-create" },
        { pluginId: "hr-navigation", mode: "restore-or-create" },
      ],
      safetyAgentPluginId: "hr-safeguard",
      principals: [
        {
          pluginId: "hr-navigation",
          principalId: "agent:g1-navigation",
          kind: "agent",
          roles: ["navigation"],
          toolAllowlist: ["read_camera", "read_depth", "read_pose", "walk", "turn", "idle_robot"],
          classifications: ["read", "actuate", "emergency"],
          priorityTier: "high-reflex",
        },
      ],
      retainRawMedia: false,
    }, {
      now: () => now,
      autoScheduleSafety: false,
      activeHealthMonitor: false,
    });
    await g1.start();

    for (let index = 0; index < 5; index += 1) {
      await g1.safetySupervisor.runBootValidationProbe();
      if (index < 4) now += 1_000;
    }
    expect(g1.safetyState.snapshot).toMatchObject({ state: "ACTIVE" });

    // A transport entry is not a model tool. Reject the former pose-getter
    // label even when its arguments contain a complete motion objective.
    const navigationSpec = runtime.agentPlugins.require("hr-navigation");
    expect(navigationSpec.dispatchAllowlist).toEqual(["navigation_goal"]);
    expect(navigationSpec.toolAllowlist).toContain("read_pose");
    expect(navigationSpec.toolAllowlist).not.toContain("navigation_goal");
    const oldEntry = await runtime.supervisor.dispatch("g1-unit-01", "hr-navigation", {
      commandId: "reject-legacy-navigation-entry",
      runId: "reject-legacy-navigation-entry",
      robotId: "g1-unit-01",
      principal: { id: "test-navigation-ingress", kind: "service", roles: ["navigation"] },
      toolName: "read_pose",
      args: { objective: "walk then turn", x: 0.25, y: 0, turn: 15 },
      deadlineMs: Date.now() + 10_000,
      sourceAgentId: "test-navigation-ingress",
      sourceSessionId: "test-navigation-ingress",
      priorityTier: "mission",
    });
    expect(oldEntry).toMatchObject({ status: "rejected", errorCode: "POLICY_REJECTED" });

    const result = await validation.runNavigationValidation({ x: 0.25, y: 0, turn: 15 });
    expect(result.ok, JSON.stringify({
      navigation: result.navigation,
      toolFailures: ctx.agents.get(stableAgentSessionId("g1-unit-01", "hr-navigation"))?.session.snapshotEvents()
        .filter((event) => event.type === "tool/result" && event.data.error !== undefined),
    })).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      status: "arrived",
      operator: {
        pluginId: VALIDATION_OPERATOR_PLUGIN_ID,
        preset: VALIDATION_OPERATOR_PRESET,
        sessionId: validation.operatorSessionId,
      },
      navigation: {
        eventType: "navigation.completed",
        executionStatus: "succeeded",
        canonical: { status: "arrived" },
      },
      telemetry: {
        synchronized: true,
        state: {
          safety: { state: "ACTIVE" },
          resourceLocks: [],
        },
      },
      mediaUrls: {
        rgb: expect.stringMatching(/^\/clawspine-validation-media\//),
        depth: expect.stringMatching(/^\/clawspine-validation-media\//),
      },
    });
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual(result);

    const operatorId = stableAgentSessionId("g1-unit-01", VALIDATION_OPERATOR_PLUGIN_ID);
    const operator = ctx.agents.get(operatorId);
    expect(operator?.session.header.agentPreset).toBe(VALIDATION_OPERATOR_PRESET);
    expect(operator?.session.snapshotEvents().some(({ type }) => type === "tool/call")).toBe(true);

    const navigationId = stableAgentSessionId("g1-unit-01", "hr-navigation");
    const navigationEvents = ctx.agents.get(navigationId)!.session.snapshotEvents();
    const navigationInvocations = navigationEvents.filter((event) => event.type === "user/message")
      .flatMap((event) => event.data.content.flatMap((block) => {
        if (block.type !== "text") return [];
        try {
          const envelope = JSON.parse(block.text);
          return envelope.protocol === "clawspine.invocation.v1" ? [envelope.invocation] : [];
        } catch { return []; }
      }));
    expect(navigationInvocations).toHaveLength(1);
    expect(navigationInvocations[0]).toMatchObject({ toolName: "navigation_goal" });
    const nativeNavigationToolNames = navigationEvents.filter((event) => event.type === "request/header")
      .flatMap((event) => event.data.header.tools.map((tool) => tool.name));
    expect(nativeNavigationToolNames).toContain("read_pose");
    expect(nativeNavigationToolNames).not.toContain("navigation_goal");
    const navigationCalls = ctx.agents.get(navigationId)?.session.snapshotEvents()
      .filter(({ type }) => type === "tool/call")
      .map(({ data }) => (data as { name: string }).name) ?? [];
    expect(navigationCalls.slice(-9)).toEqual([
      "read_camera",
      "read_depth",
      "read_pose",
      "walk",
      "turn",
      "read_pose",
      "read_camera",
      "read_depth",
      "navigation_complete",
    ]);

    const safeguardId = stableAgentSessionId("g1-unit-01", "hr-safeguard");
    const safeguardCalls = ctx.agents.get(safeguardId)?.session.snapshotEvents()
      .filter(({ type }) => type === "tool/call")
      .map(({ data }) => (data as { name: string }).name) ?? [];
    expect(safeguardCalls).not.toContain("read_safety_sensors");
    expect(safeguardCalls).toContain("safety_verdict");

    const missionOperatorView = await runtime.supervisor.open({
      robotId: "g1-unit-01",
      pluginId: "mission-operator",
      mode: "restore-or-create",
    });
    const missionOperator = ctx.agents.get(missionOperatorView.sessionId);
    expect(missionOperator).toBeDefined();
    missionOperator!.followup(createUserMessage({
      content: [{ type: "text", text: "执行任务：导航到 x=0.1 y=0 turn=5" }],
      source: { kind: "user" },
    }));
    await runtime.supervisor.whenIdle("g1-unit-01", "mission-operator");
    await runtime.supervisor.whenIdle("g1-unit-01", "mission-agent");
    await runtime.supervisor.whenIdle("g1-unit-01", "hr-safeguard");
    await runtime.supervisor.whenIdle("g1-unit-01", "hr-navigation");

    const mission = missionStore.list({ robotId: "g1-unit-01" })
      .find(({ payload }) => payload.objective === "导航到 x=0.1 y=0 turn=5");
    expect(mission).toMatchObject({
      state: "completed",
      summary: "Navigation HR arrived: offline scripted body-relative walk, relative turn, and terminal perception refresh completed",
    });
    const missionRunId = String(mission?.missionRunId);

    const missionOperatorCalls = toolCallEvents(ctx.agents.get(missionOperatorView.sessionId)?.session.snapshotEvents());
    expect(missionOperatorCalls.map(({ name }) => name)).toEqual(["submit_mission"]);
    expect(missionOperatorCalls[0]?.arguments).toEqual({
      objective: "导航到 x=0.1 y=0 turn=5",
    });
    const operatorEvents = missionOperator!.session.snapshotEvents();
    const operatorResult = operatorEvents.find((event) => event.type === "tool/result")!;
    const operatorReport = operatorEvents.find((event) => event.type === "assistant/message"
      && event.data.message.content.some((block) => block.type === "text" && block.text.includes(missionRunId)))!;
    const operatorEnd = operatorEvents.find((event) => event.type === "turn/end" && event.data.turn === 1)!;
    expect(operatorReport.type === "assistant/message" && operatorReport.data.turn).toBe(1);
    expect(operatorReport.seq).toBeGreaterThan(operatorResult.seq);
    expect(operatorReport.seq).toBeLessThan(operatorEnd.seq);
    if (operatorReport.type === "assistant/message") expect(operatorReport.data.message.source)
      .toMatchObject({ kind: "model", provider: VALIDATION_PROVIDER, model: VALIDATION_MODEL });

    const missionId = stableAgentSessionId("g1-unit-01", "mission-agent");
    const missionEvents = ctx.agents.get(missionId)?.session.snapshotEvents();
    const missionCalls = toolCallEvents(missionEvents);
    expect(missionCalls.map(({ name }) => name)).toEqual([
      "read_mission_state",
      "invoke_hr_safeguard",
      "invoke_hr_navigation",
      "mission_commit",
    ]);
    expect(missionCalls[0]?.arguments).toEqual({ missionRunId });
    expect(missionCalls[1]?.arguments).toMatchObject({ missionRunId, parentRunId: missionRunId });
    expect(missionCalls[2]?.arguments).toMatchObject({
      missionRunId,
      parentRunId: missionRunId,
      x: 0.1,
      y: 0,
      turn: 5,
    });
    expect(missionCalls[3]?.arguments).toMatchObject({
      missionRunId,
      state: "completed",
    });
    expect(invocationEnvelopes(missionEvents)).toContainEqual(expect.objectContaining({
      runId: missionRunId,
      args: { objective: "导航到 x=0.1 y=0 turn=5" },
    }));

    const missionSafetyInvocation = invocationEnvelopes(
      ctx.agents.get(safeguardId)?.session.snapshotEvents(),
    ).find(({ args }) => args.parentRunId === missionRunId);
    expect(missionSafetyInvocation).toMatchObject({
      runId: expect.stringMatching(/:hr-safeguard$/u),
      args: { missionRunId, parentRunId: missionRunId },
    });
    expect(toolCallEvents(ctx.agents.get(safeguardId)?.session.snapshotEvents())
      .filter(({ name }) => name === "safety_verdict")
      .some(({ arguments: args }) => args.auditId === missionSafetyInvocation?.runId)).toBe(true);

    const missionNavigationInvocation = invocationEnvelopes(
      ctx.agents.get(navigationId)?.session.snapshotEvents(),
    ).find(({ args }) => args.parentRunId === missionRunId);
    expect(missionNavigationInvocation).toMatchObject({
      runId: expect.stringMatching(/:hr-navigation$/u),
      args: {
        missionRunId,
        parentRunId: missionRunId,
        x: 0.1,
        y: 0,
        turn: 5,
      },
    });
    expect(toolCallEvents(ctx.agents.get(navigationId)?.session.snapshotEvents())
      .filter(({ name }) => name === "navigation_complete")
      .some(({ arguments: args }) => args.runId === missionNavigationInvocation?.runId)).toBe(true);

    // The production tool no longer forcibly concludes the native turn. Its
    // validation-only adapter must report the actual previous result before a
    // new user request, never loop submit_mission or defer the old report.
    missionOperator!.followup(createUserMessage({
      content: [{ type: "text", text: "执行任务：检查电池健康" }], source: { kind: "user" },
    }));
    await runtime.supervisor.whenIdle("g1-unit-01", "mission-operator");
    const secondMission = missionStore.list({ robotId: "g1-unit-01" })
      .find(({ payload }) => payload.objective === "检查电池健康");
    expect(secondMission?.state).toBe("completed");
    expect(secondMission?.missionRunId).not.toBe(missionRunId);
    const finalOperatorEvents = missionOperator!.session.snapshotEvents();
    expect(toolCallEvents(finalOperatorEvents).map(({ name }) => name)).toEqual(["submit_mission", "submit_mission"]);
    const secondReport = finalOperatorEvents.find((event) => event.type === "assistant/message" && event.data.turn === 2
      && event.data.message.content.some((block) => block.type === "text" && block.text.includes(String(secondMission?.missionRunId))))!;
    const secondEnd = finalOperatorEvents.find((event) => event.type === "turn/end" && event.data.turn === 2)!;
    expect(secondReport.seq).toBeLessThan(secondEnd.seq);

    await ctx.fiber.dispose();
    await disposeMissionOperator();
    disposeMissionStore();
    await disposeMission();
    await disposeNavigation();
    await disposeSafeguard();
    await disposeMedia();
  }, 20_000);
});

type SessionEventLike = Readonly<{
  type: string;
  data: unknown;
}>;

function toolCallEvents(events: readonly SessionEventLike[] | undefined): Array<{
  name: string;
  arguments: Record<string, unknown>;
}> {
  return (events ?? []).flatMap(({ type, data }) => {
    if (type !== "tool/call" || typeof data !== "object" || data === null) return [];
    const call = data as { name?: unknown; arguments?: unknown };
    if (typeof call.name !== "string" || typeof call.arguments !== "string") return [];
    return [{ name: call.name, arguments: JSON.parse(call.arguments) as Record<string, unknown> }];
  });
}

function invocationEnvelopes(events: readonly SessionEventLike[] | undefined): Array<{
  runId: string;
  args: Record<string, unknown>;
}> {
  return (events ?? []).flatMap(({ type, data }) => {
    if (type !== "user/message" || typeof data !== "object" || data === null) return [];
    const message = data as { content?: readonly Array<{ type?: unknown; text?: unknown }> };
    for (const block of message.content ?? []) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      try {
        const parsed = JSON.parse(block.text) as {
          protocol?: unknown;
          invocation?: { runId?: unknown; args?: unknown };
        };
        if (parsed.protocol !== "clawspine.invocation.v1"
          || typeof parsed.invocation?.runId !== "string"
          || typeof parsed.invocation.args !== "object"
          || parsed.invocation.args === null
          || Array.isArray(parsed.invocation.args)) continue;
        return [{
          runId: parsed.invocation.runId,
          args: parsed.invocation.args as Record<string, unknown>,
        }];
      } catch {
        continue;
      }
    }
    return [];
  });
}

class MemoryAttachments extends AttachmentStore {
  readonly imageLimits = {
    maxImageBytes: 8 * 1024 * 1024,
    maxImagesPerMessage: 20,
    maxMessageImageBytes: 16 * 1024 * 1024,
    maxImagePixels: 40_000_000,
    maxImageDimension: 40_000,
    mediaTypes: ["image/png"] as const,
  };
  #count = 0;

  async validateImage(_input: SaveImageAttachment): Promise<void> {}

  readonly saveImage = async (input: SaveImageAttachment): Promise<ImageAttachmentRef> => {
    this.#count += 1;
    return {
      attachmentId: `validation-attachment-${this.#count}` as ImageAttachmentRef["attachmentId"],
      mediaType: "image/png",
      bytes: input.data.byteLength,
      width: 2,
      height: 2,
      ...(input.name === undefined ? {} : { name: input.name }),
    };
  };

  async readImage(): Promise<never> {
    throw new Error("offline adapter never dereferences attachment bytes");
  }
}

class MemoryMediaHost implements ClawSpineMediaHost {
  #sequence = 0;

  registerProvider(providerId: string): RobotMediaProvider {
    let active = true;
    return {
      publish: (input: PublishRobotMediaInput): PublishedRobotMedia => {
        if (!active) throw new Error("media provider disposed");
        const bytes = "data" in input ? input.data.byteLength : input.bytes;
        return {
          url: `/clawspine-validation-media/${encodeURIComponent(providerId)}/${++this.#sequence}`,
          mediaType: input.mediaType,
          bytes,
          expiresAtMs: Date.now() + (input.ttlMs ?? 60_000),
        };
      },
      revoke: () => true,
      dispose: () => { active = false; },
    };
  }
}
