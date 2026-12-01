import { describe, expect, it, vi } from "vitest";

import ClawSpineDshRuntime, { defineAgentPlugin } from "../src/index.js";
import { SessionId, type Agent, type ImageAttachmentRef } from "../src/compat/index.js";
import {
  AgentLoop,
  AgentRegistry,
  Context,
  expandAssistantStream,
  LlmAdapter,
  LlmRuntime,
  SessionController,
  SessionProjectionRegistry,
  SessionStore,
  SystemPrompt,
  NativeToolExecutor, ToolRuntime,
  type GenerateOptions,
  type SessionRequestId,
  type StreamChunk,
} from "../src/compat/agent-loop.js";

class AdmissionModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = [];

  override async resolveModel(provider: string, model: string) {
    return {
      provider, id: model, name: model,
      inputModalities: model === "vision-model" ? ["text", "image"] as const : ["text"] as const,
    };
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options);
    const text = "Native role prompt accepted.";
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

describe("native SessionController admission for Host-owned robot Agents", () => {
  it.each([false, true])("accepts the first role prompt with image=%s despite a different host default", async (withImage) => {
    const ctx = new Context();
    new SessionStore(ctx);
    new SessionProjectionRegistry(ctx);
    await ctx.plugin(AgentRegistry).await();
    new LlmRuntime(ctx);
    new SystemPrompt(ctx, { personaPrefix: "Workspace: {{cwd}}" });
    new ToolRuntime(ctx); ctx.tools.setExecutor(new NativeToolExecutor(ctx));
    await ctx.plugin(AgentLoop, { agents: [] }).await();
    const model = new AdmissionModel();
    ctx.llm.registerAdapter(["offline-role"], model);
    const defaultSelection = withImage
      ? { provider: "offline-role", model: "text-only-default" }
      : { provider: "unconfigured-default-provider", model: "default-model" };
    const saveSelection = vi.fn();
    ctx.provide("agentDefaultModel", { currentSelection: () => defaultSelection, saveSelection });
    // Only transport registration and attachment persistence are faked. The
    // SessionController, native Agent loop, Session projections, prompt
    // admission, role composition, and streamed transcript are real.
    ctx.provide("typert", {
      resources: { register: () => () => undefined },
      lookups: { configure: () => () => undefined },
      contexts: { configureHost: () => () => undefined },
    });
    ctx.provide("fileUploads", {
      registerAgentResolver: () => () => undefined,
      bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
    });
    const imageData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jxV0AAAAASUVORK5CYII=";
    const imageRef: ImageAttachmentRef = {
      attachmentId: "offline-image" as ImageAttachmentRef["attachmentId"],
      mediaType: "image/png", bytes: Buffer.from(imageData, "base64").length, width: 1, height: 1,
    };
    const saveImages = vi.fn(async () => [imageRef]);
    ctx.provide("attachments", {
      imageLimits: {
        maxImageBytes: 1_000_000, maxImagesPerMessage: 4, maxMessageImageBytes: 4_000_000,
        maxImagePixels: 1_000_000, maxImageDimension: 1_000, mediaTypes: ["image/png"],
      },
      saveImages,
      admitPromptContent: async (content: readonly { type: string; text?: string }[]) => {
        const refs = content.some(({ type }) => type === "image") ? await saveImages() : [];
        return content.map((part) => part.type === "text"
          ? { type: "text", text: part.text }
          : { type: "image", attachment: refs[0] });
      },
      readImage: async () => ({ ref: imageRef, data: Buffer.from(imageData, "base64") }),
    });
    // Query observations expose actual immutable native Session snapshots. The
    // retained copy also models a cold source after the live Agent is disposed.
    const retained = new Map<string, Agent["session"]>();
    ctx.provide("sessionQuery", {
      observeSession: async (sessionId: string) => {
        const live = ctx.sessions.get(SessionId(sessionId));
        const session = live ?? retained.get(sessionId);
        if (session === undefined) throw new Error(`unknown fixture session ${sessionId}`);
        retained.set(sessionId, session);
        const events = session.snapshotEvents();
        return {
          source: live === undefined ? "prepared" : "live",
          header: session.header,
          inheritedEventCount: session.inheritedEventCount,
          events,
          cursor: events.at(-1)?.seq ?? -1,
          projections: ctx.sessionProjections.snapshot(session),
          [Symbol.dispose]() {},
        };
      },
    });
    for (const key of ["fs", "remoteAccess", "typertGateway", "workspaceRegistry"]) ctx.provide(key, key === "workspaceRegistry" ? { archivedSessionIds: [] } : {});
    await ctx.plugin(SessionController, {}).await();
    const controller = ctx.sessionController;
    const role = withImage ? "vision" : "reasoning";
    const selectedModel = withImage ? "vision-model" : "reasoning-model";
    const runtime = new ClawSpineDshRuntime(ctx, {
      modelRoles: [{ role, provider: "offline-role", model: selectedModel }],
    });
    runtime.registerAgentPlugin(defineAgentPlugin({
      id: "role-chat", preset: "clawspine-role-chat", subscriptions: [],
      toolAllowlist: [], requiredModalities: withImage ? ["text", "image"] : ["text"],
      interactionMode: "event-driven", priorityTier: "background", publishes: [],
      modelRole: role, webInteraction: "advisory",
    }));
    try {
      const view = await runtime.supervisor.open({ robotId: "robot-native", pluginId: "role-chat", mode: "create" });
      const agent = ctx.agents.get(view.sessionId)!;
      expect(agent.session.header.cwd).toBeUndefined();
      expect(agent.session.requestHeader()).toBeUndefined();
      expect(agent.session.snapshotEvents().map(({ type }) => type)).toEqual(["model/selection"]);
      const followAbort = new AbortController();
      const address = { kind: "session" as const, sessionId: view.sessionId };
      const following = controller.follow({ address, assistantStream: true },
        AbortSignal.any([followAbort.signal, AbortSignal.timeout(2_000)]))[Symbol.asyncIterator]();
      await expect(following.next()).resolves.toMatchObject({
        done: false, value: { type: "snapshot", header: { id: view.sessionId }, cursor: 0 },
      });
      const nextEvent = following.next();
      await expect(controller.prompt({
        requestId: "native-first-prompt" as SessionRequestId,
        sessionId: view.sessionId,
        mode: "queue",
        content: [
          { type: "text", text: "Describe the robot evidence." },
          ...(withImage ? [{
            type: "image" as const, mediaType: "image/png" as const,
            data: imageData,
          }] : []),
        ],
      }, new AbortController().signal)).resolves.toEqual({ accepted: true });
      await expect(nextEvent).resolves.toMatchObject({ done: false, value: { type: "event" } });
      const chunks: unknown[] = [];
      let sawStreamCommit = false;
      while (!sawStreamCommit) {
        const next = await following.next();
        if (next.done) break;
        if (next.value.type !== "assistant-stream") continue;
        const frame = next.value.frame;
        if (frame.type === "chunk") {
          expect(frame.index).toBe(chunks.length);
          chunks.push({ time: frame.time, chunk: frame.chunk });
        } else if (frame.type === "end") {
          expect(frame.outcome).toMatchObject({ kind: "committed", eventType: "assistant/message" });
          sawStreamCommit = true;
        }
      }
      expect(sawStreamCommit, JSON.stringify(agent.session.snapshotEvents().filter(row => row.type === "turn/end"))).toBe(true);
      followAbort.abort();
      await following.return?.();
      await agent.whenIdle();
      expect(model.requests).toHaveLength(1);
      expect(model.requests[0]).toMatchObject({ provider: "offline-role", model: selectedModel });
      expect(agent.session.snapshotEvents().filter(({ type }) => type === "assistant/message")).toHaveLength(1);
      const assistant = agent.session.snapshotEvents().find((event) => event.type === "assistant/message");
      expect(assistant?.type).toBe("assistant/message");
      if (assistant?.type === "assistant/message") {
        expect(expandAssistantStream(assistant.data.stream)).toEqual(chunks);
      }
      expect(saveSelection).not.toHaveBeenCalled();
      expect(saveImages).toHaveBeenCalledTimes(withImage ? 1 : 0);

      const committedEvents = agent.session.snapshotEvents();
      await expect(controller.prompt({
        requestId: "native-first-prompt" as SessionRequestId,
        sessionId: view.sessionId,
        mode: "queue",
        content: [{ type: "text", text: "A retry must not start another robot turn." }],
      }, new AbortController().signal)).resolves.toEqual({ accepted: true });
      await agent.whenIdle();
      expect(agent.session.snapshotEvents()).toEqual(committedEvents);
      expect(model.requests).toHaveLength(1);

      const page = await controller.page({
        address,
        throughSeq: agent.session.snapshotEvents().at(-1)!.seq,
      }, new AbortController().signal);
      expect(page.records.some(({ event }) => event.type === "user/message")).toBe(true);
      expect(page.records.some(({ event }) => event.type === "assistant/message")).toBe(true);
      if (withImage) {
        await expect(controller.attachment({
          sessionId: view.sessionId, attachment: imageRef,
        })).resolves.toMatchObject({ attachment: imageRef, data: imageData });
      }

      // Being live does not bypass the native ordinary/subagent address fence.
      const child = await ctx.agents.create({
        sessionId: SessionId("offline-child"),
        meta: { origin: "subagent", parentSession: view.sessionId },
      });
      try {
        await expect(controller.page({
          address: { kind: "session", sessionId: child.agent.id }, throughSeq: -1,
        }, new AbortController().signal)).rejects.toMatchObject({ code: "session/agent-busy" });
        await expect(controller.page({
          address: {
            kind: "subagent", parentSessionId: SessionId("wrong-parent"),
            childSessionId: child.agent.id, mode: "one-shot",
          },
          throughSeq: -1,
        }, new AbortController().signal)).rejects.toMatchObject({ code: "subagent/unauthorized" });
      } finally {
        await child.dispose();
      }
      await runtime.supervisor.disposeAgent("robot-native", "role-chat");
      await expect(controller.page({ address, throughSeq: 0 }, new AbortController().signal))
        .rejects.toMatchObject({ code: "session/not-found" });
    } finally {
      await runtime.supervisor.dispose();
      await ctx.fiber.dispose();
    }
  });
});
