import type { AgentPluginSpec } from "@clawspine/core";
import type {
  Agent,
  SessionTitleService,
  SessionTitleSnapshot,
} from "./compat/index.js";

/** Public rc.6 SessionTitle face used by the Agent lifecycle boundary. */
export type AgentSessionTitlePort = Pick<SessionTitleService, "get" | "rename">;

/**
 * Stable robot-semantic title projected by DSH's native Session list. Putting
 * robot identity first makes the row read as an operations conversation, not
 * as a code-workspace artifact, while remaining unambiguous across robots.
 */
export function defaultAgentSessionTitle(
  robotId: string,
  spec: Pick<AgentPluginSpec, "id" | "displayName">,
): string {
  const agentName = spec.displayName?.trim() || spec.id;
  return `🤖 ${robotId} · ${agentName}`;
}

/**
 * Materialize the native log-backed title exactly once. A later explicit DSH
 * rename is user-owned and remains pinned across Agent resume/reload.
 */
export function ensureAgentSessionTitle(
  titles: AgentSessionTitlePort,
  session: Agent["session"],
  title: string,
): SessionTitleSnapshot {
  const current = titles.get(session);
  if (current?.source.kind === "user") return current;
  return titles.rename(session, title);
}
