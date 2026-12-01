import type {
  SafetyDecision,
  SafetySnapshot,
  SafetyState,
  SafetyTransition,
  ToolDefinition,
} from "./types.js";

export const RECOVERY_PROBE_INTERVAL_MS = 1_000;
export const RECOVERY_HEALTHY_PROBE_COUNT = 5;
export const RECOVERY_IDLE_HOLD_MS = 2_000;

export interface SafetyHealthProbe {
  readonly healthy: boolean;
  readonly topicsFresh: boolean;
  readonly resourcesUnlocked: boolean;
  readonly previousInvocationsStopped: boolean;
}

export interface SafetyTransitionResult {
  readonly changed: boolean;
  readonly previous: SafetySnapshot;
  readonly current: SafetySnapshot;
}

export interface SafetyProbeResult extends SafetyTransitionResult {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly nextProbeAtMs?: number;
}

export interface SafetyRecoveryResult extends SafetyTransitionResult {
  readonly accepted: boolean;
  readonly remainingIdleMs?: number;
  readonly reason?: string;
}

export interface SafetyStateOptions {
  readonly initialState?: SafetyState;
  readonly initialReason?: string;
  readonly now?: () => number;
}

/**
 * Conservative robot safety state machine.
 *
 * BOOTING uses the same five consecutive side-effect-free health conditions
 * as fail-stop recovery, but activates immediately after the fifth success.
 * FAIL_STOP recovery requires five consecutive side-effect-free health probes
 * at one-second intervals. The fifth success enters RECOVERING, which must hold
 * idle for two seconds before ACTIVE. Probe failures reset only the success
 * streak; they never escalate to ESTOP_LATCHED. That state is entered only by
 * an explicit emergency transition and can only be cleared manually.
 */
export class SafetyStateMachine {
  readonly #now: () => number;
  #snapshot: SafetySnapshot;

  constructor(options: SafetyStateOptions = {}) {
    this.#now = options.now ?? Date.now;
    const reason = options.initialReason;
    this.#snapshot = {
      state: options.initialState ?? "BOOTING",
      revision: 0,
      changedAtMs: this.#now(),
      consecutiveHealthyProbes: 0,
      ...(reason === undefined ? {} : { reason }),
    };
  }

  get snapshot(): SafetySnapshot {
    return { ...this.#snapshot };
  }

  transition(event: SafetyTransition): SafetyTransitionResult {
    const previous = this.snapshot;
    switch (event.type) {
      case "fail_stop":
        if (previous.state === "ESTOP_LATCHED") {
          return unchanged(previous);
        }
        return this.#replace(previous, {
          state: "FAIL_STOP",
          reason: event.reason,
          consecutiveHealthyProbes: 0,
        });
      case "emergency_stop":
        if (previous.state === "ESTOP_LATCHED") {
          return unchanged(previous);
        }
        return this.#replace(previous, {
          state: "ESTOP_LATCHED",
          reason: event.reason,
          consecutiveHealthyProbes: 0,
        });
      case "manual_reset":
        if (previous.state !== "ESTOP_LATCHED") {
          return unchanged(previous);
        }
        // Manual reset clears the latch but still requires boot validation. It
        // deliberately never jumps directly to ACTIVE.
        return this.#replace(previous, {
          state: "BOOTING",
          reason: event.reason,
          consecutiveHealthyProbes: 0,
        });
    }
  }

  recordHealthProbe(probe: SafetyHealthProbe): SafetyProbeResult {
    const previous = this.snapshot;
    if (previous.state !== "FAIL_STOP") {
      return {
        ...unchanged(previous),
        accepted: false,
        reason: "Health probes are accepted only in FAIL_STOP",
      };
    }

    const now = this.#now();
    if (
      previous.lastProbeAtMs !== undefined &&
      now - previous.lastProbeAtMs < RECOVERY_PROBE_INTERVAL_MS
    ) {
      return {
        ...unchanged(previous),
        accepted: false,
        reason: "Health probe interval has not elapsed",
        nextProbeAtMs: previous.lastProbeAtMs + RECOVERY_PROBE_INTERVAL_MS,
      };
    }

    const healthy = allHealthy(probe);
    const consecutiveHealthyProbes = healthy
      ? previous.consecutiveHealthyProbes + 1
      : 0;
    if (consecutiveHealthyProbes >= RECOVERY_HEALTHY_PROBE_COUNT) {
      const transition = this.#replace(previous, {
        state: "RECOVERING",
        reason: "Consecutive recovery health probes succeeded",
        consecutiveHealthyProbes,
        lastProbeAtMs: now,
        recoveringSinceMs: now,
      });
      return { ...transition, accepted: true };
    }

    const transition = this.#replace(previous, {
      state: "FAIL_STOP",
      reason: healthy
        ? "Recovery health probe succeeded"
        : "Recovery health probe failed; consecutive success count reset",
      consecutiveHealthyProbes,
      lastProbeAtMs: now,
    });
    return {
      ...transition,
      accepted: true,
      nextProbeAtMs: now + RECOVERY_PROBE_INTERVAL_MS,
    };
  }

  /** Records one startup/reset validation probe while remaining fail-closed. */
  recordBootHealthProbe(probe: SafetyHealthProbe): SafetyProbeResult {
    const previous = this.snapshot;
    if (previous.state !== "BOOTING") {
      return {
        ...unchanged(previous),
        accepted: false,
        reason: "Boot health probes are accepted only in BOOTING",
      };
    }

    const now = this.#now();
    if (
      previous.lastProbeAtMs !== undefined &&
      now - previous.lastProbeAtMs < RECOVERY_PROBE_INTERVAL_MS
    ) {
      return {
        ...unchanged(previous),
        accepted: false,
        reason: "Boot health probe interval has not elapsed",
        nextProbeAtMs: previous.lastProbeAtMs + RECOVERY_PROBE_INTERVAL_MS,
      };
    }

    const healthy = allHealthy(probe);
    const consecutiveHealthyProbes = healthy
      ? previous.consecutiveHealthyProbes + 1
      : 0;
    if (consecutiveHealthyProbes >= RECOVERY_HEALTHY_PROBE_COUNT) {
      const transition = this.#replace(previous, {
        state: "ACTIVE",
        reason: "Boot validation health probes succeeded",
        consecutiveHealthyProbes: 0,
        lastProbeAtMs: now,
      });
      return { ...transition, accepted: true };
    }

    const transition = this.#replace(previous, {
      state: "BOOTING",
      reason: healthy
        ? "Boot validation health probe succeeded"
        : "Boot validation health probe failed; consecutive success count reset",
      consecutiveHealthyProbes,
      lastProbeAtMs: now,
    });
    return {
      ...transition,
      accepted: true,
      nextProbeAtMs: now + RECOVERY_PROBE_INTERVAL_MS,
    };
  }

  observeRecoveryIdle(idleMaintained: boolean): SafetyRecoveryResult {
    const previous = this.snapshot;
    if (previous.state !== "RECOVERING" || previous.recoveringSinceMs === undefined) {
      return {
        ...unchanged(previous),
        accepted: false,
        reason: "Idle recovery observation is accepted only in RECOVERING",
      };
    }

    if (!idleMaintained) {
      const transition = this.#replace(previous, {
        state: "FAIL_STOP",
        reason: "Idle was not maintained during recovery hold",
        consecutiveHealthyProbes: 0,
      });
      return { ...transition, accepted: true };
    }

    const elapsedMs = this.#now() - previous.recoveringSinceMs;
    if (elapsedMs < RECOVERY_IDLE_HOLD_MS) {
      return {
        ...unchanged(previous),
        accepted: true,
        remainingIdleMs: RECOVERY_IDLE_HOLD_MS - elapsedMs,
      };
    }

    const transition = this.#replace(previous, {
      state: "ACTIVE",
      reason: "Recovery idle hold completed",
      consecutiveHealthyProbes: 0,
    });
    return { ...transition, accepted: true, remainingIdleMs: 0 };
  }

  evaluate(tool: ToolDefinition): SafetyDecision {
    if (
      tool.classification === "read" ||
      tool.classification === "idle" ||
      tool.classification === "emergency"
    ) {
      return { allowed: true };
    }
    if (this.#snapshot.state === "ACTIVE") {
      return { allowed: true };
    }
    return {
      allowed: false,
      code: "UNSAFE_STATE",
      reason: `Actuation tool '${tool.name}' is disabled while safety state is '${this.#snapshot.state}'`,
    };
  }

  #replace(
    previous: SafetySnapshot,
    next: Pick<SafetySnapshot, "state" | "consecutiveHealthyProbes"> &
      Partial<
        Pick<
          SafetySnapshot,
          "reason" | "lastProbeAtMs" | "recoveringSinceMs"
        >
      >,
  ): SafetyTransitionResult {
    this.#snapshot = {
      state: next.state,
      revision: previous.revision + 1,
      changedAtMs: this.#now(),
      consecutiveHealthyProbes: next.consecutiveHealthyProbes,
      ...(next.reason === undefined ? {} : { reason: next.reason }),
      ...(next.lastProbeAtMs === undefined ? {} : { lastProbeAtMs: next.lastProbeAtMs }),
      ...(next.recoveringSinceMs === undefined
        ? {}
        : { recoveringSinceMs: next.recoveringSinceMs }),
    };
    return { changed: true, previous, current: this.snapshot };
  }
}

function unchanged(snapshot: SafetySnapshot): SafetyTransitionResult {
  return { changed: false, previous: snapshot, current: snapshot };
}

function allHealthy(probe: SafetyHealthProbe): boolean {
  return (
    probe.healthy &&
    probe.topicsFresh &&
    probe.resourcesUnlocked &&
    probe.previousInvocationsStopped
  );
}
