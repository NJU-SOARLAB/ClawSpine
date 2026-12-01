import type { ClientConnectionRpc } from "@clawspine/dsh-runtime/compat/ui-client";
import type { AgentWorkspaceDirectory, AgentWorkspaceEntry } from "../types.js";
import { ROBOT_VIEW_RPC_CHANNEL } from "./rpc.js";

export class AgentWorkspaceRpcError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "AgentWorkspaceRpcError";
  }
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isAgent(value: unknown): value is AgentWorkspaceEntry {
  const item = record(value);
  if (item === undefined) return false;
  return typeof item.robotId === "string"
    && typeof item.pluginId === "string"
    && typeof item.displayName === "string"
    && typeof item.sessionId === "string"
    && typeof item.preset === "string"
    && (item.status === "idle" || item.status === "running")
    && (item.activeRunId === undefined || typeof item.activeRunId === "string")
    && ["request-response", "event-driven", "hybrid"].includes(String(item.interactionMode))
    && typeof item.priorityTier === "string"
    && typeof item.modelRole === "string"
    && isStringList(item.requiredModalities)
    && isStringList(item.advisoryTools)
    && ["advisory-text-only", "advisory-read-only", "operator-command", "disabled"].includes(String(item.idleConversation))
    && item.steerPolicy === "active-typed-run-only";
}

export function parseAgentWorkspaceDirectory(value: unknown): AgentWorkspaceDirectory {
  const directory = record(value);
  if (directory === undefined
    || typeof directory.cursor !== "number"
    || !Number.isSafeInteger(directory.cursor)
    || directory.cursor < 0
    || typeof directory.runtimeAvailable !== "boolean"
    || typeof directory.generatedAtMs !== "number"
    || !Array.isArray(directory.agents)
    || !directory.agents.every(isAgent)) {
    throw new AgentWorkspaceRpcError("Host returned an invalid Agent workspace directory", "invalid-response");
  }
  return value as AgentWorkspaceDirectory;
}

export class AgentWorkspaceRpcClient {
  constructor(private readonly rpc: ClientConnectionRpc) {}

  list(signal?: AbortSignal): Promise<AgentWorkspaceDirectory> {
    return this.#call("agents/list", {}, signal);
  }

  watch(cursor: number, signal?: AbortSignal): Promise<AgentWorkspaceDirectory> {
    return this.#call("agents/watch", { cursor, timeoutMs: 20_000 }, signal);
  }

  async #call(
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<AgentWorkspaceDirectory> {
    const result = await this.rpc.call(ROBOT_VIEW_RPC_CHANNEL, endpoint, payload, signal);
    if (!result.ok) throw new AgentWorkspaceRpcError(result.error.message, result.error.code);
    return parseAgentWorkspaceDirectory(result.value);
  }
}
