import { currentSession } from "./current-session.js";
import type { CSSProperties, ReactNode } from "react";
import { createElement as h, useMemo, useState, useSyncExternalStore } from "react";
import type {
  ClawSpineClientContext,
  ClawSpineSidebarFooterProps,
  SessionId,
} from "@clawspine/dsh-runtime/compat/ui-client";
import type { AgentWorkspaceEntry, RobotViewDirectory } from "../types.js";
import type { AgentDirectorySource } from "./agent-directory.js";
import { agentInteractionLabel, orderAgentNavigation } from "./agent-session-switcher.js";
import { robotDisplayName, robotIcon } from "./robot-icon.js";
import { robotConnected, type RobotDirectorySource } from "./robot-directory.js";

const colors = {
  text: "var(--dsw-alias-label-primary, #171a21)",
  secondary: "var(--dsw-alias-label-secondary, #4b5362)",
  muted: "var(--dsw-alias-label-tertiary, #707887)",
  border: "var(--dsw-alias-border-l1, #e8ebf0)",
  selected: "var(--dsw-specific-sidebar-nav-item-active, #e8f0ff)",
  accent: "var(--dsw-alias-state-business-primary, #246bfd)",
  safe: "var(--dsw-alias-state-success-primary, #16a05d)",
  warning: "var(--dsw-alias-state-warn-primary, #b7791f)",
};

const rowStyle: CSSProperties = {
  boxSizing: "border-box",
  width: "100%",
  minWidth: 0,
  border: 0,
  borderRadius: 8,
  color: colors.text,
  background: "transparent",
  font: "inherit",
  cursor: "pointer",
  textAlign: "left",
};

function byRobot(agents: readonly AgentWorkspaceEntry[]): ReadonlyMap<string, readonly AgentWorkspaceEntry[]> {
  const groups = new Map<string, AgentWorkspaceEntry[]>();
  for (const agent of orderAgentNavigation(agents)) {
    const group = groups.get(agent.robotId);
    if (group === undefined) groups.set(agent.robotId, [agent]);
    else group.push(agent);
  }
  return groups;
}

function missionOperator(agents: readonly AgentWorkspaceEntry[]): AgentWorkspaceEntry | undefined {
  return agents.find((agent) => agent.pluginId === "mission-operator")
    ?? agents.find((agent) => agent.idleConversation === "operator-command")
    ?? agents[0];
}

/** Discovery is platform-owned; Agents only decorate already-known robot rows. */
export function robotSidebarEntries(robots: RobotViewDirectory, agents: readonly AgentWorkspaceEntry[]) {
  const groups = byRobot(agents);
  const ids = new Set([...robots.robots.map((robot) => robot.robotId),
    ...(robots.nativeSessions ?? []).map((binding) => binding.robotId), ...groups.keys()]);
  return [...ids].sort().map((robotId) => ({
    robotId,
    connected: robotConnected(robots, robotId),
    agents: groups.get(robotId) ?? [],
    nativeSession: robots.nativeSessions?.find((binding) => binding.robotId === robotId),
  }));
}

/**
 * Real robot entity tree in the additive native sidebar footer seat. It never
 * claims `sidebar.workspaces`, so G1 is not represented as a fake Workspace
 * folder and the shipped Workspace/session browser remains untouched.
 */
export function createRobotAgentSidebar(
  ctx: ClawSpineClientContext,
  directorySource: AgentDirectorySource,
  robotDirectory: RobotDirectorySource,
) {
  return function RobotAgentSidebar(props: ClawSpineSidebarFooterProps): ReactNode {
    const sessions = props.useSessions((value) => value);
    const directory = useSyncExternalStore(directorySource.subscribe, directorySource.getSnapshot, directorySource.getSnapshot);
    const robots = useSyncExternalStore(robotDirectory.subscribe, robotDirectory.getSnapshot, robotDirectory.getSnapshot);
    // New robots are expanded; collapsing is a local presentation preference.
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

    const groups = useMemo(() => robotSidebarEntries(robots, directory.agents), [robots, directory.agents]);
    const openSession = (sessionId: string | undefined): void => {
      if (sessionId === undefined || sessions.byId[sessionId as SessionId] === undefined) return;
      ctx.uiWorkspace.openSession(sessionId as SessionId);
    };
    const openAgent = (agent: AgentWorkspaceEntry | undefined): void => {
      openSession(agent?.sessionId);
    };

    if (!props.wide) {
      const first = groups[0];
      const sessionId = first?.nativeSession?.sessionId ?? missionOperator(first?.agents ?? [])?.sessionId;
      return h("button", {
        type: "button",
        "data-clawspine-robot-entity": "rail",
        "aria-label": first === undefined ? "No robot telemetry" : `Open ${robotDisplayName(first.robotId)}`,
        title: first === undefined ? "No robot telemetry" : `${robotDisplayName(first.robotId)} · ${first.connected ? "Connected" : "Disconnected"}`,
        disabled: sessionId === undefined || sessions.byId[sessionId as SessionId] === undefined,
        style: {
          ...rowStyle,
          display: "grid",
          width: 36,
          height: 36,
          placeItems: "center",
          color: first === undefined ? colors.muted : colors.text,
        },
        onClick: () => openSession(sessionId),
      }, robotIcon(19));
    }

    return h("section", {
      "data-clawspine-robot-entity": "tree",
      "aria-label": "ClawSpine robots and Agents",
      style: {
        boxSizing: "border-box",
        width: "100%",
        maxHeight: "min(45vh, 420px)",
        overflowY: "auto",
        margin: "4px 0 7px",
        padding: "7px 4px 8px",
        borderTop: `1px solid ${colors.border}`,
        borderBottom: `1px solid ${colors.border}`,
      },
    },
    h("div", {
      style: {
        padding: "0 7px 5px",
        color: colors.muted,
        fontSize: 11,
        fontWeight: 600,
        letterSpacing: ".02em",
      },
    }, "ROBOTS"),
    groups.length === 0
      ? h("div", { style: { padding: "7px", color: colors.muted, fontSize: 12 } },
        robots.telemetryAvailable ? "No robot telemetry yet" : "Robot telemetry disconnected")
      : groups.map(({ robotId, agents, nativeSession, connected }) => {
        const isExpanded = !collapsed.has(robotId);
        const active = (nativeSession !== undefined && nativeSession.sessionId === currentSession(sessions))
          || agents.some((agent) => agent.sessionId === currentSession(sessions));
        return h("div", { key: robotId, "data-clawspine-robot-id": robotId,
          "data-clawspine-connected": String(connected), style: { marginBottom: 2 } },
          h("button", {
            type: "button",
            "aria-expanded": isExpanded,
            style: {
              ...rowStyle,
              display: "flex",
              alignItems: "center",
              gap: 7,
              padding: "7px 7px",
              color: active ? colors.accent : colors.text,
              fontWeight: 600,
            },
            onClick: () => setCollapsed((current) => {
              const next = new Set(current);
              if (next.has(robotId)) next.delete(robotId);
              else next.add(robotId);
              return next;
            }),
          },
          h("span", { style: { color: active ? colors.accent : colors.secondary } }, robotIcon(17)),
          h("span", { style: { flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, robotDisplayName(robotId)),
          h("span", { title: connected ? "Platform telemetry synchronized" : "Platform telemetry disconnected or unsynchronized",
            style: { color: connected ? colors.safe : colors.muted, fontSize: 10 } }, connected ? "Connected" : "Disconnected"),
          h("span", { style: { color: colors.muted, fontSize: 10 } }, isExpanded ? "⌄" : "›")),
          !isExpanded ? null : h("div", {
            style: {
              marginLeft: 15,
              paddingLeft: 12,
              borderLeft: `1px solid ${colors.border}`,
            },
          }, nativeSession === undefined ? null : h("button", {
            type: "button",
            "aria-label": "Open native robot session",
            "aria-current": nativeSession.sessionId === currentSession(sessions) ? "page" : undefined,
            disabled: sessions.byId[nativeSession.sessionId as SessionId] === undefined,
            onClick: () => openSession(nativeSession.sessionId),
            style: { ...rowStyle, padding: "7px 8px", fontSize: 12,
              color: nativeSession.sessionId === currentSession(sessions) ? colors.accent : colors.secondary,
              background: nativeSession.sessionId === currentSession(sessions) ? colors.selected : "transparent" },
          }, sessions.byId[nativeSession.sessionId as SessionId] === undefined ? "Native session syncing…" : "Native session"),
          agents.map((agent) => {
            const selected = agent.sessionId === currentSession(sessions);
            const available = sessions.byId[agent.sessionId as SessionId] !== undefined;
            const statusColor = agent.status === "running" ? colors.warning : colors.safe;
            return h("button", {
              key: `${robotId}:${agent.pluginId}`,
              type: "button",
              disabled: !available,
              "aria-current": selected ? "page" : undefined,
              "aria-label": agent.displayName,
              title: available ? `${agent.displayName} · ${agentInteractionLabel(agent)}` : `${agent.displayName} Session is syncing`,
              style: {
                ...rowStyle,
                display: "grid",
                gridTemplateColumns: "9px minmax(0, 1fr)",
                alignItems: "center",
                gap: 7,
                padding: "6px 8px",
                color: selected ? colors.accent : available ? colors.secondary : colors.muted,
                background: selected ? colors.selected : "transparent",
                opacity: available ? 1 : .6,
                fontSize: 12,
              },
              onClick: () => openAgent(agent),
            },
            h("span", { style: { width: 7, height: 7, borderRadius: "50%", background: statusColor } }),
            h("span", { style: { minWidth: 0 } },
              h("span", { style: { display: "block", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, agent.displayName),
              h("span", { style: { display: "block", color: colors.muted, fontSize: 10, marginTop: 2 } }, agentInteractionLabel(agent))));
          })),
        );
      }));
  };
}
