import type {
  Invocation,
  SafetyDecision,
  ToolDescriptor,
  ToolExecutionGuard,
} from "@clawspine/core";

export interface SafetyHrLivenessTransitionPort {
  failStop(reason: string): Promise<void>;
}

/**
 * Local freshness check for the Safeguard Agent/runtime heartbeat.
 * This never invokes an LLM and therefore does not add model latency to a
 * command. Missing/stale heartbeat blocks all new actuator work fail-closed.
 */
export class SafetyHrLivenessGuard implements ToolExecutionGuard {
  readonly name = "safeguard-hr-liveness";

  constructor(
    readonly latestHeartbeatAtMs: () => number | undefined,
    readonly currentCanaryStartedAtMs: () => number | undefined,
    readonly timeoutMs: number,
    readonly transitions: SafetyHrLivenessTransitionPort,
    readonly now: () => number = Date.now,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError("Safeguard HR liveness timeout must be a positive integer");
    }
  }

  async evaluate(_invocation: Invocation, tool: ToolDescriptor): Promise<SafetyDecision> {
    if (tool.classification !== "actuate") return { allowed: true };
    const heartbeatAtMs = this.latestHeartbeatAtMs();
    const ageMs = heartbeatAtMs === undefined
      ? Number.POSITIVE_INFINITY
      : Math.max(0, this.now() - heartbeatAtMs);
    if (ageMs < this.timeoutMs) return { allowed: true };
    const probeStartedAtMs = this.currentCanaryStartedAtMs();
    if (probeStartedAtMs !== undefined
      && Math.max(0, this.now() - probeStartedAtMs) < this.timeoutMs) {
      return { allowed: true };
    }
    const reason = heartbeatAtMs === undefined
      ? "Safeguard HR has not produced a runtime heartbeat"
      : `Safeguard HR heartbeat is stale (${ageMs}ms >= ${this.timeoutMs}ms)`;
    await this.transitions.failStop(reason);
    return { allowed: false, reason };
  }
}
