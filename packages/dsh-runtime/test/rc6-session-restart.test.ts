import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  AgentLoop,
  AgentRegistry,
  Context,
  installJsonlSessionPersistence,
  LlmAdapter,
  LlmRuntime,
  SessionProjectionRegistry,
  SessionStore,
  SystemPrompt,
  NativeToolExecutor, ToolRuntime,
  type GenerateOptions,
  type StreamChunk,
} from "../src/compat/agent-loop.js";
import type {
  AgentSetup,
  Context as DshContext,
} from "../src/compat/index.js";
import { createUserMessage, SessionTitleService } from "../src/compat/index.js";
import type {
  DshAgentPluginSpec,
  PreparedAgentPlugin,
} from "../src/agent-plugins.js";
import {
  AgentSupervisor,
  stableAgentSessionId,
} from "../src/agent-supervisor.js";

const temporaryRoots: string[] = [];
const TITLE_CONFIG = {
  fallbackMaxWords: 8,
  fallbackMaxBytes: 80,
  maxTitleBytes: 120,
} as const;

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

const SPEC: DshAgentPluginSpec = {
  id: "restart-probe",
  displayName: "Restart Probe",
  preset: "clawspine-restart-probe",
  subscriptions: [],
  toolAllowlist: [],
  requiredModalities: ["text"],
  interactionMode: "request-response",
  priorityTier: "background",
  publishes: [],
  modelRole: "reasoning",
};

class RestartPluginProvider {
  constructor(readonly spec: DshAgentPluginSpec = SPEC) {}

  require(id: string): Readonly<DshAgentPluginSpec> {
    if (id !== this.spec.id) throw new Error(`unknown plugin ${id}`);
    return this.spec;
  }

  async prepare<K extends string | undefined>(
    requested: DshAgentPluginSpec<K>,
    additionalSetup?: AgentSetup,
  ): Promise<PreparedAgentPlugin<K>> {
    return {
      spec: requested,
      model: {
        binding: {
          role: "reasoning",
          provider: "offline-fixture",
          model: "offline-model",
          requiredModalities: ["text"],
        },
        modelInfo: {
          provider: "offline-fixture",
          id: "offline-model",
          inputModalities: ["text"],
        },
        requiredModalities: ["text"],
      } as unknown as PreparedAgentPlugin<K>["model"],
      agentOptions: {
        provider: "offline-fixture",
        model: "offline-model",
      },
      setup: async (ctx, agent) => additionalSetup?.(ctx, agent),
      terminal: undefined as PreparedAgentPlugin<K>["terminal"],
    };
  }
}

class RestartModel extends LlmAdapter {
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, inputModalities: ["text"] as const };
  }

  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const text = "Robot evidence conversation preserved.";
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

async function realRc6Runtime(
  persistenceRoot: string,
  spec: DshAgentPluginSpec = SPEC,
  withSessionTitles = true,
): Promise<{
  readonly ctx: Context;
  readonly supervisor: AgentSupervisor;
}> {
  const ctx = new Context();
  new SessionStore(ctx);
  new SessionProjectionRegistry(ctx);
  await ctx.plugin(AgentRegistry).await();
  new LlmRuntime(ctx);
  ctx.llm.registerAdapter(["offline-fixture"], new RestartModel());
  new SystemPrompt(ctx, { personaPrefix: "" });
  new ToolRuntime(ctx); ctx.tools.setExecutor(new NativeToolExecutor(ctx));
  await installJsonlSessionPersistence(ctx, {
    root: persistenceRoot,
    compression: "none",
  });
  if (withSessionTitles) await ctx.plugin(SessionTitleService, TITLE_CONFIG).await();
  await ctx.plugin(AgentLoop, { agents: [] }).await();
  return {
    ctx,
    supervisor: new AgentSupervisor(ctx as DshContext, new RestartPluginProvider(spec)),
  };
}

describe("real Harness stable session restart", () => {
  it("creates on verified first use and resumes the same durable history after runtime restart", async () => {
    const persistenceRoot = mkdtempSync(join(tmpdir(), "clawspine-rc6-sessions-"));
    temporaryRoots.push(persistenceRoot);
    const sessionId = stableAgentSessionId("robot-1", SPEC.id);

    const first = await realRc6Runtime(persistenceRoot);
    const created = await first.supervisor.open({
      robotId: "robot-1",
      pluginId: SPEC.id,
      mode: "restore-or-create",
    });
    expect(created.sessionId).toBe(sessionId);
    const live = first.ctx.agents.get(sessionId);
    expect(live).toBeDefined();
    expect(live!.session.header.version).toBe(4);
    expect(first.ctx.sessionTitle.get(live!.session)).toMatchObject({
      title: "🤖 robot-1 · Restart Probe",
      messageSeqs: [],
      source: { kind: "user" },
    });
    expect(live!.session.snapshotEvents().filter(({ type }) => type === "session/title")).toHaveLength(1);
    live!.followup(createUserMessage({
      content: [{ type: "text", text: "Remember this robot observation." }],
      source: { kind: "user" },
    }));
    await live!.whenIdle();
    expect(live!.session.header.cwd).toBeUndefined();
    expect(live!.session.snapshotEvents().filter(({ type }) => type === "assistant/message")).toHaveLength(1);
    expect(await first.ctx.sessions.flush(live!.session)).toBe(true);
    expect((await first.ctx.sessionPersistence.list()).map(({ header }) => header.id)).toContain(sessionId);
    await first.supervisor.dispose();
    await first.ctx.fiber.dispose();

    const restarted = await realRc6Runtime(persistenceRoot);
    const resumed = await restarted.supervisor.open({
      robotId: "robot-1",
      pluginId: SPEC.id,
      mode: "restore-or-create",
    });
    expect(resumed.sessionId).toBe(sessionId);
    expect(restarted.ctx.agents.get(sessionId)?.session.snapshotEvents()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "turn/start", data: { turn: 1 } }),
        expect.objectContaining({ type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } }),
      ]),
    );
    const restartedSession = restarted.ctx.agents.get(sessionId)!.session;
    expect(restartedSession.header.version).toBe(4);
    expect(restarted.ctx.sessionTitle.get(restartedSession)).toMatchObject({
      title: "🤖 robot-1 · Restart Probe",
      messageSeqs: [],
      source: { kind: "user" },
    });
    expect(restartedSession.snapshotEvents().filter(({ type }) => type === "session/title")).toHaveLength(1);
    restarted.ctx.agents.get(sessionId)!.followup(createUserMessage({
      content: [{ type: "text", text: "Continue the previous conversation." }],
      source: { kind: "user" },
    }));
    await restarted.ctx.agents.get(sessionId)!.whenIdle();
    expect(restartedSession.snapshotEvents().filter(({ type }) => type === "assistant/message")).toHaveLength(2);
    await restarted.supervisor.dispose();
    await restarted.ctx.fiber.dispose();

    const mismatched = await realRc6Runtime(persistenceRoot, {
      ...SPEC,
      preset: "clawspine-different-composition",
    });
    await expect(mismatched.supervisor.open({
      robotId: "robot-1",
      pluginId: SPEC.id,
      mode: "restore-or-create",
    })).rejects.toMatchObject({ code: "SESSION_PRESET_MISMATCH" });
    expect(mismatched.ctx.agents.get(sessionId)).toBeUndefined();
    expect((await mismatched.ctx.sessionPersistence.list()).map(({ header }) => header.id)).toContain(sessionId);
    await mismatched.supervisor.dispose();
    await mismatched.ctx.fiber.dispose();
  }, 15_000);

  it("materializes an empty native session without inventing a turn or code workspace", async () => {
    const persistenceRoot = mkdtempSync(join(tmpdir(), "clawspine-empty-session-"));
    temporaryRoots.push(persistenceRoot);
    const first = await realRc6Runtime(persistenceRoot, SPEC, false);
    const view = await first.supervisor.open({ robotId: "robot-empty", pluginId: SPEC.id, mode: "create" });
    const session = first.ctx.agents.get(view.sessionId)!.session;
    expect(session.header.cwd).toBeUndefined();
    expect(session.snapshotEvents().map(({ type }) => type)).toEqual(["model/selection"]);
    expect((await first.ctx.sessionPersistence.list()).map(({ header }) => header.id)).toContain(view.sessionId);
    await first.supervisor.dispose();
    await first.ctx.fiber.dispose();

    const second = await realRc6Runtime(persistenceRoot, SPEC, false);
    await expect(second.supervisor.open({
      robotId: "robot-empty", pluginId: SPEC.id, mode: "resume",
    })).resolves.toMatchObject({ sessionId: view.sessionId });
    // Harness records its own resume lineage marker; no conversation was run.
    expect(second.ctx.agents.get(view.sessionId)!.session.snapshotEvents().map(({ type }) => type))
      .toEqual(["model/selection", "session/end-seed"]);
    await second.supervisor.dispose();
    await second.ctx.fiber.dispose();
  });

  it("catches up active sessions when the optional title service loads or reloads", async () => {
    const persistenceRoot = mkdtempSync(join(tmpdir(), "clawspine-rc6-title-reload-"));
    temporaryRoots.push(persistenceRoot);
    const runtime = await realRc6Runtime(persistenceRoot, SPEC, false);

    const first = await runtime.supervisor.open({
      robotId: "robot-late",
      pluginId: SPEC.id,
      mode: "create",
    });
    const firstSession = runtime.ctx.agents.get(first.sessionId)!.session;
    expect(firstSession.snapshotEvents().some(({ type }) => type === "session/title")).toBe(false);

    const titleFiber = runtime.ctx.plugin(SessionTitleService, TITLE_CONFIG);
    await titleFiber;
    expect(runtime.ctx.sessionTitle.get(firstSession)?.title).toBe("🤖 robot-late · Restart Probe");

    await titleFiber.dispose();
    const second = await runtime.supervisor.open({
      robotId: "robot-after-unload",
      pluginId: SPEC.id,
      mode: "create",
    });
    const secondSession = runtime.ctx.agents.get(second.sessionId)!.session;
    expect(secondSession.snapshotEvents().some(({ type }) => type === "session/title")).toBe(false);

    const reloadedFiber = runtime.ctx.plugin(SessionTitleService, TITLE_CONFIG);
    await reloadedFiber;
    expect(runtime.ctx.sessionTitle.get(secondSession)?.title)
      .toBe("🤖 robot-after-unload · Restart Probe");
    expect(firstSession.snapshotEvents().filter(({ type }) => type === "session/title")).toHaveLength(1);

    await runtime.supervisor.dispose();
    await reloadedFiber.dispose();
    await runtime.ctx.fiber.dispose();
  });
});
