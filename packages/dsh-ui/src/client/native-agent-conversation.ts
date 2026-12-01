import { currentSession } from "./current-session.js";
import type { ClawSpineClientContext, ConversationViewDefinition } from "@clawspine/dsh-runtime/compat/ui-client";
import type { AgentDirectorySource } from "./agent-directory.js";
import { nativeSessionTargets, type NativeSessionViewTarget } from "./native-session-view.js";
import { EMPTY_ROBOT_DIRECTORY, type RobotDirectorySource } from "./robot-directory.js";

/**
 * Activate live robot Dashboard content for the selected Host-owned Agent.
 *
 * DSH 0.1.2 separates Session lifecycle from Conversation target activity.
 * A merely activated empty Chat remains inactive in the native shell. A robot
 * Dashboard has real content before the first chat turn: the attached robot's
 * telemetry view. Its own target reports that visible content to the native
 * shell, which then exposes its resident composer without a fake turn or cwd.
 */
export function robotDashboardTarget(robotId: string): string {
  return `clawspine.robot-dashboard:${encodeURIComponent(robotId)}`;
}

export function createRobotDashboardDefinition(robotId: string): ConversationViewDefinition {
  return {
    target: robotDashboardTarget(robotId),
    create() {
      const snapshot = Object.freeze({ kind: "live-robot-dashboard", robotId });
      return { empty: snapshot, replace: () => snapshot, apply: () => snapshot };
    },
    isActive: (snapshot) => typeof snapshot === "object" && snapshot !== null
      && "robotId" in snapshot && snapshot.robotId === robotId,
  };
}

export function installNativeAgentConversation(
  ctx: ClawSpineClientContext,
  directory: AgentDirectorySource,
  nativeTarget?: NativeSessionViewTarget,
  robotDirectory?: RobotDirectorySource,
): () => void {
  const activated = new WeakMap<object, string>();
  const targets = new Map<string, () => void>();
  const reconcile = (): void => {
    const roster = directory.getSnapshot();
    const sessions = ctx.sessions.list.getSnapshot();
    const current = currentSession(sessions);
    const agent = roster.runtimeAvailable && current !== undefined && sessions.byId[current] !== undefined
      ? roster.agents.find((agent) => agent.sessionId === current)
      : undefined;
    const native = nativeSessionTargets(robotDirectory?.getSnapshot() ?? EMPTY_ROBOT_DIRECTORY, nativeTarget)
      .find((binding) => binding.sessionId === current);
    const robotId = native && current !== undefined && sessions.byId[current] !== undefined
      ? native.robotId : agent?.robotId;
    // Like the split panel, this content contribution exists only while an
    // exact managed Session is selected. New/coding Sessions have no active
    // robot target even if a generic Dashboard view was previously selected.
    const robots = new Set(robotId === undefined ? [] : [robotId]);
    for (const [robotId, dispose] of targets) {
      if (robots.has(robotId)) continue;
      dispose();
      targets.delete(robotId);
    }
    for (const robotId of robots) {
      if (!targets.has(robotId)) {
        targets.set(robotId, ctx.uiConversation.views.register(createRobotDashboardDefinition(robotId)));
      }
    }
    if (robotId === undefined || current === undefined) return;
    try {
      const binding = ctx.uiConversation.binding(current);
      const target = robotDashboardTarget(robotId);
      if (activated.get(binding) === target) return;
      binding.activate(target);
      activated.set(binding, target);
    } catch {
      // The controller may still be creating the selected Session binding.
      // Its next public list transition retries without opening another one.
    }
  };
  const disposeSessions = ctx.sessions.list.subscribe(reconcile);
  const disposeDirectory = directory.subscribe(reconcile);
  const disposeRobots = robotDirectory?.subscribe(reconcile);
  reconcile();
  return () => {
    disposeRobots?.();
    disposeDirectory();
    disposeSessions();
    for (const dispose of targets.values()) dispose();
    targets.clear();
  };
}
