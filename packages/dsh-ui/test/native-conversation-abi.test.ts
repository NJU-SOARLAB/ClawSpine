import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import type { ConversationNodeDefinition, ConversationViewDefinition } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatSnapshot } from "@deepseek-ai/dsh-client-ui-chat/client";
import { createRobotDashboardDefinition, robotDashboardTarget } from "../src/client/native-agent-conversation.js";
import { CLAWSPINE_LIFECYCLE_DEFINITIONS } from "../src/client/lifecycle.js";

const require = createRequire(import.meta.url);

/** Load the published browser module, not a copied assembler implementation. */
function clientModule<Module>(name: string): Module {
  let factory: ((require: (id: string) => unknown) => unknown) | undefined;
  runInNewContext(readFileSync(require.resolve(`${name}/client`), "utf8"), {
    window: { __ModuleLoader__: { load(entry: { factory: typeof factory }) { factory = entry.factory; } } },
  });
  // These presentation-only dependencies are not exercised by the real
  // Conversation assembler. React, SlotCore, and Cordis stay actual packages.
  const presentation: Record<string, unknown> = {
    "@deepseek-ai/dsh-client-ui-primitives": {},
    "react-dom": {},
    "@tanstack/react-virtual": {},
    "@deepseek-ai/dsh-client-store": {
      notifySubscribers: (listeners: Set<() => void>) => { for (const listener of listeners) listener(); },
      createSnapshotStore(value: unknown) {
        return { getSnapshot: () => value, subscribe: () => () => {}, set(next: unknown) { value = next; } };
      },
    },
  };
  if (factory === undefined) throw new Error(`Missing native browser factory: ${name}`);
  return factory(Object.assign((id: string) => presentation[id] ?? require(id), { asset: (id: string) => id })) as Module;
}

function shippedChatContributions(): { view: ConversationViewDefinition; nodes: ConversationNodeDefinition[] } {
  const chat = clientModule<typeof import("@deepseek-ai/dsh-client-ui-chat/client")>("@deepseek-ai/dsh-client-ui-chat");
  const captured = new Error("captured actual Chat view at the public registration boundary");
  let definition: ConversationViewDefinition | undefined;
  const { ConversationEventRegistry } = clientModule<typeof import("@deepseek-ai/dsh-client-ui-conversation/client")>("@deepseek-ai/dsh-client-ui-conversation");
  const events = new ConversationEventRegistry({ effect: (mount: () => unknown) => mount() } as never);
  try {
    chat.apply({ effect: () => {}, uiConversation: {
      events,
      views: { register(value: ConversationViewDefinition) { definition = value; throw captured; } },
    } } as never);
  } catch (error) {
    if (error !== captured) throw error;
  }
  if (definition === undefined) throw new Error("Native Chat view was not registered");
  return { view: definition, nodes: [...events.entries()] };
}

describe("published DSH native Conversation activity ABI", () => {
  it("leaves empty Chat inactive, exposes genuine robot content, and restores the coding/New Session hero on withdrawal", () => {
    const { ConversationNodeAssembler, conversationPhase } = clientModule<typeof import("@deepseek-ai/dsh-client-ui-conversation/client")>("@deepseek-ai/dsh-client-ui-conversation");
    const chat = shippedChatContributions().view;
    let views = [chat];
    const assembler = new ConversationNodeAssembler(
      { entries: () => [], fallbackEntry: () => undefined },
      { entries: () => views },
    );
    const blank = { blank: true, awaitingFirstTurn: false, running: false, promptAttempted: false } as never;
    const phase = () => conversationPhase(blank, { views: assembler, activeTargets: assembler.activityTargets() });
    assembler.replaceWindow([], false);
    assembler.activateTarget("chat");
    expect(assembler.activityTargets().size).toBe(0);
    expect(phase()).toBe("blank");

    views = [chat, createRobotDashboardDefinition("g1")];
    assembler.rebuildRegistry();
    assembler.activateTarget(robotDashboardTarget("g1"));
    expect([...assembler.activityTargets()]).toEqual([robotDashboardTarget("g1")]);
    expect(assembler.snapshot(robotDashboardTarget("g1"))).toEqual({ kind: "live-robot-dashboard", robotId: "g1" });
    expect(phase()).toBe("active");

    views = [chat];
    assembler.rebuildRegistry();
    assembler.flush();
    assembler.activateTarget(robotDashboardTarget("g1"));
    expect(assembler.activityTargets().size).toBe(0);
    expect(phase()).toBe("blank");
    expect(blank).toEqual({ blank: true, awaitingFirstTurn: false, running: false, promptAttempted: false });
  });

  it("lets native transient assistant text settle into one durable row without ClawSpine copying or suppressing it", () => {
    const { ConversationNodeAssembler } = clientModule<typeof import("@deepseek-ai/dsh-client-ui-conversation/client")>("@deepseek-ai/dsh-client-ui-conversation");
    const { view, nodes } = shippedChatContributions();
    const assistant = nodes.find((node) => node.kind === "assistant-step");
    expect(assistant).toBeDefined();
    const assembler = new ConversationNodeAssembler(
      { entries: () => [assistant!, ...CLAWSPINE_LIFECYCLE_DEFINITIONS], fallbackEntry: () => undefined },
      { entries: () => [view] },
    );
    assembler.replaceWindow([
      { type: "event", event: { type: "turn/start", seq: 1, time: 10, data: { turn: 1 } } },
      { type: "event", event: { type: "step/start", seq: 2, time: 11, data: { turn: 1, step: 1 } } },
    ] as never, false);
    assembler.activateTarget("chat");
    const live = {
      type: "assistant/live-chunk", seq: 2.1, time: 12,
      data: { attemptId: "attempt-1", turn: 1, step: 1, chunk: { type: "text-delta", index: 0, text: "正在检查机器人" } },
    } as const;
    expect(CLAWSPINE_LIFECYCLE_DEFINITIONS.every((definition) => definition.match(live as never) === null)).toBe(true);
    assembler.append({ type: "transient", event: live } as never);
    assembler.flush();
    const streaming = assembler.snapshot("chat") as ChatSnapshot;
    expect(streaming.order).toHaveLength(1);
    const key = streaming.order[0]!;
    expect(streaming.nodes.get(key)?.data).toMatchObject({ status: "running", blocks: [{ kind: "text", text: "正在检查机器人" }] });
    assembler.settleAssistant("attempt-1" as never, { type: "event", event: {
      type: "assistant/message", seq: 3, time: 20, surfaceOp: "append",
      data: { turn: 1, step: 1, stream: [], message: { id: "answer-1", content: [{ type: "text", text: "机器人检查完成" }] } },
    } } as never);
    assembler.flush();
    const settled = assembler.snapshot("chat") as ChatSnapshot;
    expect(settled.order).toEqual([key]);
    expect(settled.nodes.get(key)?.data).toMatchObject({ status: "settled", blocks: [{ kind: "text", text: "机器人检查完成" }] });
  });
});
