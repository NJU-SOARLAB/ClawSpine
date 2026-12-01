import { currentSession } from "./current-session.js";
import type { CSSProperties, ReactNode } from "react";
import { createElement as h, useMemo, useSyncExternalStore } from "react";
import type {
  ClawSpineClientContext,
  ClawSpineSessionStandardProps,
  SessionId,
} from "@clawspine/dsh-runtime/compat/ui-client";
import type { AgentWorkspaceEntry } from "../types.js";
import type { AgentDirectorySource } from "./agent-directory.js";
import { robotDisplayName, robotIcon } from "./robot-icon.js";
import type { InitialAgentTarget } from "./initial-agent.js";

export const AGENT_SESSION_SWITCHER_THEME = Object.freeze({
  border: "var(--dsw-alias-border-l2, #d1d5db)",
  text: "var(--dsw-alias-label-primary, #111827)",
  muted: "var(--dsw-alias-label-secondary, #6b7280)",
  raised: "var(--dsw-alias-bg-layer-1, transparent)",
});

const colors = AGENT_SESSION_SWITCHER_THEME;

const selectStyle: CSSProperties = {
  minWidth: 100,
  maxWidth: 156,
  height: 28,
  border: `1px solid ${colors.border}`,
  borderRadius: 7,
  padding: "0 7px",
  color: colors.text,
  background: colors.raised,
  font: "inherit",
  fontSize: 12,
  cursor: "pointer",
};

/**
 * Select the narrow Web command ingress, never an advisory HR, as the initial
 * robot conversation. The exact plugin id wins when several robots or custom
 * operator plugins are attached; otherwise the host's deterministic order is
 * retained.
 */
export function findMissionOperator(
  agents: readonly AgentWorkspaceEntry[],
): AgentWorkspaceEntry | undefined {
  const operators = agents.filter((agent) => agent.idleConversation === "operator-command");
  return operators.find((agent) => agent.pluginId === "mission-operator") ?? operators[0];
}

/**
 * During the initial no-session window, open the attached Mission Operator.
 * Any user/framework selection wins permanently; this is bootstrapping, not a
 * navigation policy, and it never submits a prompt or creates a fake turn.
 */
export function installMissionOperatorAutoOpen(
  ctx: ClawSpineClientContext,
  directory: AgentDirectorySource,
  initialTarget?: InitialAgentTarget | null,
): () => void {
  // An invalid explicit target must not silently open some other robot.
  if (initialTarget === null) return () => {};
  let settled = false;

  const maybeOpen = (): void => {
    if (settled) return;
    const sessions = ctx.sessions.list.getSnapshot();
    if (currentSession(sessions) !== undefined) {
      settled = true;
      return;
    }
    // The native list intentionally masks a restored selection while pending.
    // Wait for its real baseline before deciding this is a fresh empty page.
    if (sessions.phase !== "ready") return;
    const roster = directory.getSnapshot();
    if (!roster.runtimeAvailable) return;
    const mission = initialTarget === undefined ? findMissionOperator(roster.agents)
      : roster.agents.find((agent) => agent.robotId === initialTarget.robotId && agent.pluginId === initialTarget.pluginId);
    if (mission === undefined || sessions.byId[mission.sessionId as SessionId] === undefined) return;
    try {
      settled = true;
      // Set the one-shot latch before open(): native notifications can fire
      // synchronously while the selected Session's mounted scope is created.
      ctx.uiWorkspace.openSession(mission.sessionId as SessionId);
    } catch {
      settled = false;
      // The list and Agent directory are independent wire projections. A later
      // list/directory notification retries if this transient validation loses.
    }
  };

  const unsubscribe = ctx.sessions.list.subscribe(maybeOpen);
  const unsubscribeDirectory = directory.subscribe(maybeOpen);
  maybeOpen();

  return () => {
    settled = true;
    unsubscribeDirectory();
    unsubscribe();
  };
}

export interface AgentSessionSwitcherOptions {
  /** The blank-session composer fallback; the header owns the ordinary state. */
  readonly blankOnly?: boolean;
}

export function agentInteractionLabel(agent: AgentWorkspaceEntry): string {
  if (agent.status === "running") return "执行中 · 可插话";
  if (agent.idleConversation === "operator-command") return "可执行任务";
  if (agent.idleConversation === "disabled") return "仅监看";
  return "空闲 · 咨询";
}

/** Keep the human task entry and safety context visible before diagnostics. */
export function orderAgentNavigation(agents: readonly AgentWorkspaceEntry[]): AgentWorkspaceEntry[] {
  const rank = (agent: AgentWorkspaceEntry): number => {
    if (agent.pluginId === "mission-operator") return 0;
    if (agent.pluginId === "validation-operator") return 99;
    if (agent.idleConversation === "operator-command") return 1;
    if (agent.priorityTier === "mission") return 2;
    if (["safety", "safeguard"].includes(agent.priorityTier)) return 3;
    if (agent.priorityTier === "navigation") return 4;
    if (agent.requiredModalities.includes("image")) return 5;
    return 6;
  };
  return [...agents].sort((left, right) => rank(left) - rank(right) || left.displayName.localeCompare(right.displayName));
}

/** The pinned robot role replaces the generic preset picker, not another header row. */
export function installAgentSessionHeader(ctx: ClawSpineClientContext, directory: AgentDirectorySource): () => void {
  let managed = false;
  let dispose: (() => void) | undefined;
  const reconcile = (): void => {
    const current = currentSession(ctx.sessions.list.getSnapshot());
    const roster = directory.getSnapshot();
    const next = roster.runtimeAvailable && roster.agents.some((agent) => agent.sessionId === current);
    if (next === managed) return;
    managed = next;
    dispose?.();
    dispose = next ? ctx.slots.register({
      name: "conversation.session.header.actions",
      id: "agent-preset",
      priority: -10,
      order: 30,
      registrant: "@clawspine/dsh-ui",
    }, createAgentSessionSwitcher(ctx, directory)) : undefined;
  };
  const unsubscribeSessions = ctx.sessions.list.subscribe(reconcile);
  const unsubscribeDirectory = directory.subscribe(reconcile);
  reconcile();
  return () => {
    unsubscribeDirectory();
    unsubscribeSessions();
    dispose?.();
  };
}

/**
 * Additive native-session navigation. It renders no transcript or prompt UI:
 * selecting a row only asks the public Sessions service to make that durable
 * Agent Session current, after which DSH owns Chat, Trajectory and the composer.
 */
export function createAgentSessionSwitcher(
  ctx: ClawSpineClientContext,
  directorySource: AgentDirectorySource,
  options: AgentSessionSwitcherOptions = {},
) {
  return function AgentSessionSwitcher(props: ClawSpineSessionStandardProps): ReactNode {
    const sessions = props.useSessions((value) => value);
    const blank = props.useSession((value) => value.blank && !value.promptAttempted);
    const directory = useSyncExternalStore(directorySource.subscribe, directorySource.getSnapshot, directorySource.getSnapshot);

    const available = useMemo(
      () => orderAgentNavigation(directory.agents.filter(
        (agent) => sessions.byId[agent.sessionId as SessionId] !== undefined,
      )),
      [directory, sessions.byId],
    );
    if (options.blankOnly === true && !blank) return null;

    const current = available.some((agent) => agent.sessionId === props.sessionId)
      ? props.sessionId
      : "";
    const currentAgent = available.find((agent) => agent.sessionId === props.sessionId);
    const currentRobotId = currentAgent?.robotId ?? available[0]?.robotId;
    const groups = new Map<string, AgentWorkspaceEntry[]>();
    for (const agent of available) {
      const group = groups.get(agent.robotId);
      if (group === undefined) groups.set(agent.robotId, [agent]);
      else group.push(agent);
    }
    const placeholder = !directory.runtimeAvailable
      ? "Robot Agents unavailable"
      : available.length === 0
        ? "Robot Agents syncing"
        : "Robot Agents";

    return h("label", {
      "data-clawspine-robot-agent-picker": "true",
      style: { display: "inline-flex", flexWrap: "wrap", alignItems: "center", gap: 7, maxWidth: "100%", color: colors.muted },
      title: "Open a persistent ClawSpine Agent in the native DSH Chat and Trajectory views",
    },
    currentRobotId === undefined ? null : h("span", {
      "aria-label": robotDisplayName(currentRobotId),
      title: robotDisplayName(currentRobotId),
      style: {
        display: "inline-flex",
        alignItems: "center",
        color: colors.text,
        fontSize: 11,
        fontWeight: 600,
        whiteSpace: "nowrap",
      },
    }, robotIcon(15)),
    h("select", {
      "aria-label": "Open ClawSpine Agent Session",
      style: selectStyle,
      value: current,
      disabled: available.length === 0,
      onChange: (event: { currentTarget: { value: string } }) => {
        const sessionId = event.currentTarget.value;
        if (sessionId === "" || sessions.byId[sessionId as SessionId] === undefined) return;
        ctx.uiWorkspace.openSession(sessionId as SessionId);
      },
    },
    h("option", { value: "", disabled: current !== "" }, placeholder),
    [...groups.entries()].map(([robotId, agents]) => h("optgroup", {
      key: robotId,
      label: `Robot · ${robotDisplayName(robotId)}`,
    }, agents.map((agent) => h("option", {
      key: `${agent.robotId}:${agent.pluginId}`,
      value: agent.sessionId,
    }, `${agent.status === "running" ? "● " : ""}${agent.displayName}`))))),
    currentAgent === undefined ? null : h("span", {
      "data-clawspine-interaction-mode": currentAgent.idleConversation,
      style: { color: colors.muted, fontSize: 11, whiteSpace: "nowrap" },
      title: currentAgent.idleConversation === "operator-command"
        ? "在这里下达机器人任务；执行过程中可排队或插话。"
        : "空闲时可咨询此 Agent；执行过程中使用原生输入框插话。",
    }, agentInteractionLabel(currentAgent)));
  };
}
