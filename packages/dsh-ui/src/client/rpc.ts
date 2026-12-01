import type { ClientConnectionRpc } from "@clawspine/dsh-runtime/compat/ui-client";
import type { RobotViewDirectory, RobotViewSnapshot } from "../types.js";

export const ROBOT_VIEW_RPC_CHANNEL = "/clawspine-ui";

export class RobotViewRpcError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = "RobotViewRpcError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRobotSnapshot(value: unknown): value is RobotViewSnapshot {
  if (!isRecord(value)) return false;
  return typeof value.robotId === "string"
    && typeof value.revision === "number"
    && typeof value.capturedAtMs === "number"
    && typeof value.observedAtMs === "number"
    && typeof value.synchronized === "boolean"
    && Array.isArray(value.media)
    && Array.isArray(value.joints)
    && Array.isArray(value.rosTopics)
    && Array.isArray(value.resourceLocks)
    && Array.isArray(value.agents)
    && Array.isArray(value.invocationHistory)
    && isRecord(value.availability);
}

/** Validate the Host JSON envelope before it reaches the reducer. */
export function parseRobotViewDirectory(value: unknown): RobotViewDirectory {
  if (!isRecord(value)
    || typeof value.cursor !== "number"
    || !Number.isSafeInteger(value.cursor)
    || value.cursor < 0
    || typeof value.telemetryAvailable !== "boolean"
    || typeof value.generatedAtMs !== "number"
    || !Array.isArray(value.robots)
    || !value.robots.every(isRobotSnapshot)
    || (value.nativeSessions !== undefined && (!Array.isArray(value.nativeSessions)
      || !value.nativeSessions.every((binding) => isRecord(binding)
        && typeof binding.robotId === "string" && binding.robotId.length > 0
        && typeof binding.sessionId === "string" && binding.sessionId.length > 0)))) {
    throw new RobotViewRpcError("Host returned an invalid Robot View directory", "invalid-response");
  }
  return value as unknown as RobotViewDirectory;
}

export class RobotViewRpcClient {
  constructor(private readonly rpc: ClientConnectionRpc) {}

  async list(signal?: AbortSignal): Promise<RobotViewDirectory> {
    return this.#call("robots/list", {}, signal);
  }

  async watch(cursor: number, signal?: AbortSignal): Promise<RobotViewDirectory> {
    return this.#call("robots/watch", { cursor, timeoutMs: 20_000 }, signal);
  }

  async #call(
    endpoint: string,
    payload: unknown,
    signal?: AbortSignal,
  ): Promise<RobotViewDirectory> {
    const result = await this.rpc.call(ROBOT_VIEW_RPC_CHANNEL, endpoint, payload, signal);
    if (!result.ok) throw new RobotViewRpcError(result.error.message, result.error.code);
    return parseRobotViewDirectory(result.value);
  }
}
