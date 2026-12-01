import type { JsonObject } from "@clawspine/core";
import {
  createUserMessage,
  type Agent,
  type ContentBlock,
  type Context,
  type MessageId,
  type PreStepDecision,
  type UserMessage,
} from "./compat/index.js";
import type { BodyEvent, BodyState, SupersededByRule } from "./body-protocol.js";

export interface ResumeAuthorityToken {
  readonly agentId: string;
  readonly messageId: MessageId;
  readonly mintedAtMs: number;
  used: boolean;
}

export interface WaitInterruptEvent {
  readonly reason: "user_message" | "body_interrupt";
  readonly detail: string;
}

interface PendingTrackedEvent {
  readonly messageId: MessageId;
  readonly eventType: string;
  readonly goalId?: string;
  readonly epoch: number;
  readonly supersededBy: SupersededByRule;
  readonly coalesceKey?: string;
}

/** Unambiguous human stop commands that trigger an immediate fast-path soft pause before LLM inference. */
const FAST_STOP_PATTERN = /^\s*(停|停下|停一下|停止|别动|不要动|先停|急停|stop|halt|freeze|abort)[!！。.,，\s]*$/i;

export function isFastStopUtterance(text: string): boolean {
  return FAST_STOP_PATTERN.test(text);
}

function extractUserText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> => block.type === "text")
    .map(block => block.text)
    .join(" ")
    .trim();
}

export interface RobotEventBridgeOptions {
  readonly ctx: Context;
  readonly getLatestState: () => BodyState | undefined;
  readonly onFastStop: (reason: string) => void | Promise<void>;
  readonly saveEventImage?: (event: BodyEvent) => Promise<ContentBlock | undefined>;
}

/**
 * Bridges persistent Body Daemon events directly into DSH 0.2.2-rc.5 native Agent inboxes:
 * - `interrupt` -> `agent.steer()` + immediately unblocks any waiting Goal tool
 * - `wake`      -> `agent.send(msg, "next-turn", true)` (wakes idle agent cleanly)
 * - `ambient`   -> `agent.inject()` with per-key coalescing (never wakes idle agent)
 *
 * Enforces two-layer stale-event filtering (`agent/pre-step` primary + `inbox.remove/replace` secondary)
 * and mints channel-verified one-shot `resume()` tokens strictly from real user messages.
 */
export class RobotEventBridge {
  readonly #ctx: Context;
  readonly #getLatestState: () => BodyState | undefined;
  readonly #onFastStop: (reason: string) => void | Promise<void>;
  readonly #saveEventImage: ((event: BodyEvent) => Promise<ContentBlock | undefined>) | undefined;

  readonly #agents = new Map<string, Agent>();
  readonly #pendingByAgent = new Map<string, Map<MessageId, PendingTrackedEvent>>();
  readonly #ambientKeyByAgent = new Map<string, Map<string, MessageId>>();
  readonly #endedGoals = new Set<string>();
  readonly #latestEpochByGoal = new Map<string, number>();
  readonly #resumeTokens = new Map<string, ResumeAuthorityToken>();
  readonly #waitListeners = new Map<string, Set<(ev: WaitInterruptEvent) => void>>();
  readonly #disposers: Array<() => void> = [];
  #primaryAgentId: string | undefined;

  constructor(options: RobotEventBridgeOptions) {
    this.#ctx = options.ctx;
    this.#getLatestState = options.getLatestState;
    this.#onFastStop = options.onFastStop;
    this.#saveEventImage = options.saveEventImage;
    this.#installHooks();
  }

  /** Attach an existing live agent (e.g., created before the bridge started). */
  attachAgent(agent: Agent, primary = false): void {
    const id = String(agent.id);
    this.#agents.set(id, agent);
    if (primary || !this.#primaryAgentId) this.#primaryAgentId = id;
  }

  /** Record a goal transition so stale pending events for ended/superseded goals are pruned. */
  markGoalTransition(goalId: string, epoch: number, terminal: boolean): void {
    const prev = this.#latestEpochByGoal.get(goalId) ?? -1;
    if (epoch > prev) this.#latestEpochByGoal.set(goalId, epoch);
    if (terminal) {
      this.#endedGoals.add(goalId);
      this.#pruneGoalEvents(goalId, epoch);
    }
  }

  /** Subscribe to attention interrupts (user messages or interrupt-level body events) to unblock tool waits. */
  onWaitInterrupt(agentId: string, listener: (ev: WaitInterruptEvent) => void): () => void {
    let set = this.#waitListeners.get(agentId);
    if (!set) {
      set = new Set();
      this.#waitListeners.set(agentId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.#waitListeners.delete(agentId);
    };
  }

  /** Consume a channel-minted one-shot human resume authorization for this agent turn. */
  consumeHumanResumeToken(agentId: string): boolean {
    const token = this.#resumeTokens.get(agentId);
    if (!token || token.used) return false;
    token.used = true;
    return true;
  }

  hasUnusedResumeToken(agentId: string): boolean {
    const token = this.#resumeTokens.get(agentId);
    return !!token && !token.used;
  }

  /** Deliver a BodyEvent into DSH's native inbox for the primary (or specified) agent. */
  async publish(event: BodyEvent, targetAgentId?: string): Promise<boolean> {
    if (event.goalId) {
      const isTerminal =
        event.type === "goal.completed" ||
        event.type === "goal.failed" ||
        event.type === "goal.preempted" ||
        event.type === "goal.held";
      this.markGoalTransition(event.goalId, event.epoch, isTerminal);
    }

    const agentId = targetAgentId ?? this.#primaryAgentId;
    const agent = agentId ? this.#agents.get(agentId) : undefined;
    if (!agent || !agentId) return false;

    const payload: JsonObject = {
      event: event.type,
      level: event.level,
      ...(event.goalId ? { goalId: event.goalId } : {}),
      epoch: event.epoch,
      seq: event.seq,
      facts: event.facts,
      state: event.state as unknown as JsonObject,
    };

    const blocks: ContentBlock[] = [
      { type: "text", text: `[robot-event:${event.type}] ${JSON.stringify(payload)}` },
    ];
    if (event.image && this.#saveEventImage) {
      try {
        const imgBlock = await this.#saveEventImage(event);
        if (imgBlock) blocks.push(imgBlock);
      } catch {
        /* image attachment failure never blocks event delivery */
      }
    }

    const message = createUserMessage({
      content: blocks,
      source: {
        kind: "clawspine-body-event",
        eventType: event.type,
        ...(event.goalId ? { goalId: event.goalId } : {}),
        epoch: event.epoch,
      },
    });

    const tracked: PendingTrackedEvent = {
      messageId: message.id,
      eventType: event.type,
      ...(event.goalId ? { goalId: event.goalId } : {}),
      epoch: event.epoch,
      supersededBy: event.supersededBy,
      ...(event.coalesceKey ? { coalesceKey: event.coalesceKey } : {}),
    };

    if (event.level === "ambient") {
      const key = event.coalesceKey ?? `${event.type}:${event.goalId ?? "body"}`;
      const keys = this.#ensureMap(this.#ambientKeyByAgent, agentId);
      const existingId = keys.get(key);
      if (existingId && agent.inbox.replace(existingId, message)) {
        const pending = this.#ensureMap(this.#pendingByAgent, agentId);
        pending.delete(existingId);
        pending.set(message.id, tracked);
        keys.set(key, message.id);
        return true;
      }
      agent.inject(message);
      keys.set(key, message.id);
      this.#ensureMap(this.#pendingByAgent, agentId).set(message.id, tracked);
      return true;
    }

    if (event.level === "wake") {
      agent.send(message, "next-turn", true);
      this.#ensureMap(this.#pendingByAgent, agentId).set(message.id, tracked);
      return true;
    }

    // level === "interrupt"
    agent.steer(message);
    this.#ensureMap(this.#pendingByAgent, agentId).set(message.id, tracked);
    this.#notifyWaitInterrupt(agentId, { reason: "body_interrupt", detail: event.type });
    return true;
  }

  dispose(): void {
    for (const off of this.#disposers) off();
    this.#disposers.length = 0;
    this.#agents.clear();
    this.#pendingByAgent.clear();
    this.#ambientKeyByAgent.clear();
    this.#waitListeners.clear();
    this.#resumeTokens.clear();
  }

  #installHooks(): void {
    this.#disposers.push(
      this.#ctx.on("agent/created", ({ agent }) => {
        const id = String(agent.id);
        this.#agents.set(id, agent);
        if (!this.#primaryAgentId) this.#primaryAgentId = id;
        return undefined;
      }),
    );
    this.#disposers.push(
      this.#ctx.on("agent/disposed", ({ agent }) => {
        const id = String(agent.id);
        this.#agents.delete(id);
        this.#pendingByAgent.delete(id);
        this.#ambientKeyByAgent.delete(id);
        this.#resumeTokens.delete(id);
        this.#waitListeners.delete(id);
        if (this.#primaryAgentId === id) {
          this.#primaryAgentId = this.#agents.keys().next().value;
        }
      }),
    );
    // Channel-minted human authority + fast-path stop words + tool wait unblock.
    this.#disposers.push(
      this.#ctx.on("agent/inbox/inserted", ({ agent, message }) => {
        const id = String(agent.id);
        if (!this.#agents.has(id)) this.attachAgent(agent);
        if (message.source?.kind !== "user") return;

        const text = extractUserText(message);
        if (text && isFastStopUtterance(text)) {
          void Promise.resolve(this.#onFastStop(`User stop utterance: ${text}`)).catch(() => {});
          this.#notifyWaitInterrupt(id, { reason: "user_message", detail: "fast_stop" });
          return;
        }

        // Mint one-shot resume authority strictly from real user messages when body is PAUSED or clearable FAULT.
        const latest = this.#getLatestState();
        if (latest && (latest.mode === "PAUSED" || (latest.mode === "FAULT" && latest.fault?.clearable))) {
          this.#resumeTokens.set(id, {
            agentId: id,
            messageId: message.id,
            mintedAtMs: Date.now(),
            used: false,
          });
        }

        // Unblock any bounded-wait Goal tool immediately so the LLM responds without waiting out defaultWaitMs.
        this.#notifyWaitInterrupt(id, { reason: "user_message", detail: text.slice(0, 80) || "user_input" });
      }),
    );
    // Primary stale-event defense right at step entry (eliminates inbox.remove race).
    this.#disposers.push(
      this.#ctx.on("agent/pre-step", async ({ agent, messages }, next): Promise<PreStepDecision> => {
        const decision = await next();
        if (decision.kind !== "enter") return decision;
        const id = String(agent.id);
        const pending = this.#pendingByAgent.get(id);
        const ambientKeys = this.#ambientKeyByAgent.get(id);
        const input = decision.messages ?? messages;
        const filtered: UserMessage[] = [];
        let droppedStale = false;

        for (const msg of input) {
          const meta = pending?.get(msg.id);
          if (meta) {
            pending?.delete(msg.id);
            if (meta.coalesceKey && ambientKeys?.get(meta.coalesceKey) === msg.id) {
              ambientKeys.delete(meta.coalesceKey);
            }
            if (this.#isStale(meta)) {
              droppedStale = true;
              continue;
            }
          }
          filtered.push(msg);
        }

        if (!droppedStale) return decision;
        if (filtered.length === 0) {
          // Every message in this batch was a stale event; skip an empty wasted LLM step.
          return { kind: "reject" };
        }
        const latest = this.#getLatestState();
        if (latest) {
          filtered.push(
            createUserMessage({
              content: [{ type: "text", text: `[robot-state-sync] ${JSON.stringify(latest)}` }],
              source: { kind: "clawspine-native-robot" },
            }),
          );
        }
        return { ...decision, messages: filtered };
      }),
    );
  }

  #isStale(meta: PendingTrackedEvent): boolean {
    if (meta.supersededBy === "never") return false;
    if (meta.supersededBy === "goal_end" && meta.goalId) {
      if (this.#endedGoals.has(meta.goalId)) return true;
      const latestEpoch = this.#latestEpochByGoal.get(meta.goalId);
      if (latestEpoch !== undefined && meta.epoch < latestEpoch) return true;
    }
    return false;
  }

  #pruneGoalEvents(goalId: string, epoch: number): void {
    for (const [agentId, pending] of this.#pendingByAgent.entries()) {
      const agent = this.#agents.get(agentId);
      if (!agent) continue;
      for (const [msgId, meta] of [...pending.entries()]) {
        if (
          meta.goalId === goalId &&
          meta.supersededBy === "goal_end" &&
          meta.epoch <= epoch
        ) {
          if (agent.inbox.remove(msgId)) {
            pending.delete(msgId);
          }
        }
      }
    }
  }

  #notifyWaitInterrupt(agentId: string, ev: WaitInterruptEvent): void {
    const listeners = this.#waitListeners.get(agentId);
    if (!listeners) return;
    for (const fn of [...listeners]) {
      try {
        fn(ev);
      } catch {
        /* never break inbox hook */
      }
    }
  }

  #ensureMap<V>(outer: Map<string, Map<string, V>>, key: string): Map<string, V> {
    let inner = outer.get(key);
    if (!inner) {
      inner = new Map();
      outer.set(key, inner);
    }
    return inner;
  }
}
