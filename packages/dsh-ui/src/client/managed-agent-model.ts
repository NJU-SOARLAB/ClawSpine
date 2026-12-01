import { currentSession } from "./current-session.js";
import { createElement as h, type ReactNode } from "react";
import type {
  ClawSpineClientContext,
  ModelSelectionProjection,
  UseProjection,
} from "@clawspine/dsh-runtime/compat/ui-client";
import type { AgentWorkspaceEntry } from "../types.js";
import type { AgentDirectorySource } from "./agent-directory.js";

export function managedModelLabel(projection: ModelSelectionProjection | undefined, modelRole: string): string {
  return projection?.next?.model ?? projection?.lastUsed?.model ?? `${modelRole} · 模型同步中`;
}

/** A native composer control reflecting the Host-owned YAML model role. */
export function createManagedAgentModelBadge(agent: Pick<AgentWorkspaceEntry, "modelRole">) {
  return function ManagedAgentModelBadge(props: { useProjection: UseProjection }): ReactNode {
    const selection = props.useProjection("modelSelection");
    return h("span", {
      "data-clawspine-managed-model": "true",
      "aria-label": "Robot Agent model managed by configuration",
      title: "模型由机器人配置管理；在 YAML 中修改此 Agent 的模型。",
      style: {
        display: "inline-flex", alignItems: "center", gap: 5,
        maxWidth: 240, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
        padding: "4px 8px", borderRadius: 14, fontSize: 12,
        color: "var(--dsw-alias-label-secondary, #4b5563)",
        background: "var(--dsw-alias-bg-layer-1, #f6f8fb)",
      },
    }, managedModelLabel(selection, agent.modelRole));
  };
}

/** Release the stock picker outside the Host-owned robot Session roster. */
export function installManagedAgentModelControl(
  ctx: ClawSpineClientContext,
  directory: AgentDirectorySource,
): () => void {
  let currentKey: string | undefined;
  let disposeControl: (() => void) | undefined;
  const reconcile = (): void => {
    const current = currentSession(ctx.sessions.list.getSnapshot());
    const roster = directory.getSnapshot();
    const agent = roster.runtimeAvailable
      ? roster.agents.find((agent) => agent.sessionId === current)
      : undefined;
    const key = agent === undefined ? undefined : `${agent.sessionId}:${agent.modelRole}`;
    if (key === currentKey) return;
    currentKey = key;
    disposeControl?.();
    disposeControl = agent === undefined ? undefined : ctx.slots.register({
      name: "conversation.input.model",
      priority: -10,
      registrant: "@clawspine/dsh-ui",
    }, createManagedAgentModelBadge(agent));
  };
  const disposeSessions = ctx.sessions.list.subscribe(reconcile);
  const disposeDirectory = directory.subscribe(reconcile);
  reconcile();
  return () => {
    disposeDirectory();
    disposeSessions();
    disposeControl?.();
  };
}
