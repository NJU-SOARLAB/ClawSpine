import {
  RECOVERY_PROBE_INTERVAL_MS,
  SafetyStateMachine,
  type SafetyHealthProbe,
  type SafetyTransitionResult,
} from "./safety-state.js";
import type {
  CancellationReason,
  SafetySnapshot,
} from "./types.js";

export interface SafetyStopPort {
  /** Independent hardware path; implementations must not acquire a normal lease. */
  emergencyStop(reason: string): void | Promise<void>;
  /** Reassert zero velocity/stand while recovery is being observed. */
  holdIdle(): void | Promise<void>;
}

export interface SafetyExecutionPort {
  readonly activeCount: number;
  readonly arbitrator: {
    readonly activeCount: number;
    readonly pendingCount: number;
  };
  cancelAll(reason: CancellationReason): number;
}

/** Model/Agent/loop health and critical-topic freshness, without side effects. */
export interface SafetyHealthPort {
  probe(signal: AbortSignal): Promise<{
    readonly healthy: boolean;
    readonly topicsFresh: boolean;
    readonly reason?: string;
  }>;
}

export interface SafetySupervisorOptions {
  readonly state: SafetyStateMachine;
  readonly execution: SafetyExecutionPort;
  readonly stop: SafetyStopPort;
  readonly health: SafetyHealthPort;
  readonly autoSchedule?: boolean;
  readonly onTransition?: (result: SafetyTransitionResult) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * Coordinates fail-stop and conservative automatic recovery.
 *
 * `emergencyStop()` is invoked synchronously before cancellation or any timer
 * work. Ordinary leases are still drained by their handlers; the independent
 * stop path is what makes FAIL_STOP immediate.
 */
export class SafetySupervisor {
  readonly #state: SafetyStateMachine;
  readonly #execution: SafetyExecutionPort;
  readonly #stop: SafetyStopPort;
  readonly #health: SafetyHealthPort;
  readonly #autoSchedule: boolean;
  readonly #onTransition: SafetySupervisorOptions["onTransition"];
  readonly #onError: SafetySupervisorOptions["onError"];
  readonly #controller = new AbortController();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #probePromise: Promise<SafetySnapshot> | undefined;
  #disposed = false;

  constructor(options: SafetySupervisorOptions) {
    this.#state = options.state;
    this.#execution = options.execution;
    this.#stop = options.stop;
    this.#health = options.health;
    this.#autoSchedule = options.autoSchedule ?? true;
    this.#onTransition = options.onTransition;
    this.#onError = options.onError;
    if (this.#state.snapshot.state === "BOOTING") this.#scheduleProbe();
  }

  get snapshot(): SafetySnapshot {
    return this.#state.snapshot;
  }

  enterFailStop(reason: string): Promise<void> {
    this.#assertUsable();
    const stop = this.#invokeStop(reason);
    const transition = this.#state.transition({ type: "fail_stop", reason });
    this.#publish(transition);
    this.#execution.cancelAll({
      code: "CANCELLED",
      message: `Safety fail-stop: ${reason}`,
    });
    if (this.#state.snapshot.state === "FAIL_STOP") this.#scheduleProbe();
    return stop;
  }

  latchEmergency(reason: string): Promise<void> {
    this.#assertUsable();
    this.#clearTimer();
    const stop = this.#invokeStop(reason);
    const transition = this.#state.transition({ type: "emergency_stop", reason });
    this.#publish(transition);
    this.#execution.cancelAll({
      code: "CANCELLED",
      message: `Emergency stop latched: ${reason}`,
    });
    return stop;
  }

  manualReset(reason: string): SafetyTransitionResult {
    this.#assertUsable();
    const transition = this.#state.transition({ type: "manual_reset", reason });
    if (transition.changed) this.#clearTimer();
    this.#publish(transition);
    if (this.#state.snapshot.state === "BOOTING") this.#scheduleProbe();
    return transition;
  }

  /** Runs one startup/reset validation check while actuator access stays closed. */
  runBootValidationProbe(): Promise<SafetySnapshot> {
    this.#assertUsable();
    if (this.#probePromise !== undefined) return this.#probePromise;
    const operation = this.#runBootValidationProbe().finally(() => {
      if (this.#probePromise === operation) this.#probePromise = undefined;
    });
    this.#probePromise = operation;
    return operation;
  }

  /** Runs one side-effect-free health check; public for deterministic probes/tests. */
  runRecoveryProbe(): Promise<SafetySnapshot> {
    this.#assertUsable();
    if (this.#probePromise !== undefined) return this.#probePromise;
    const operation = this.#runRecoveryProbe().finally(() => {
      if (this.#probePromise === operation) this.#probePromise = undefined;
    });
    this.#probePromise = operation;
    return operation;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#clearTimer();
    this.#controller.abort(new Error("Safety supervisor disposed"));
  }

  async #runRecoveryProbe(): Promise<SafetySnapshot> {
    const started = this.#state.snapshot;
    const current = started.state;
    if (current !== "FAIL_STOP" && current !== "RECOVERING") {
      return this.#state.snapshot;
    }

    let health: Awaited<ReturnType<SafetyHealthPort["probe"]>>;
    try {
      health = await this.#health.probe(this.#controller.signal);
    } catch (error) {
      this.#reportError(error);
      if (this.#state.snapshot.revision !== started.revision) {
        this.#scheduleForRestrictedState();
        return this.#state.snapshot;
      }
      this.#transitionToFailStop(`Safety health probe failed: ${errorMessage(error)}`);
      this.#scheduleProbe();
      return this.#state.snapshot;
    }

    if (this.#state.snapshot.revision !== started.revision) {
      this.#scheduleForRestrictedState();
      return this.#state.snapshot;
    }

    const probe: SafetyHealthProbe = {
      healthy: health.healthy,
      topicsFresh: health.topicsFresh,
      resourcesUnlocked: this.#resourcesUnlocked(),
      previousInvocationsStopped: this.#previousInvocationsStopped(),
    };

    if (current === "FAIL_STOP") {
      const result = this.#state.recordHealthProbe(probe);
      this.#publish(result);
    } else if (!allHealthy(probe)) {
      this.#transitionToFailStop(
        health.reason ?? "Recovery health conditions are no longer satisfied",
      );
    }

    if (this.#state.snapshot.state === "RECOVERING") {
      try {
        await this.#stop.holdIdle();
        const result = this.#state.observeRecoveryIdle(true);
        this.#publish(result);
      } catch (error) {
        this.#reportError(error);
        const result = this.#state.observeRecoveryIdle(false);
        this.#publish(result);
      }
    }

    if (
      this.#state.snapshot.state === "FAIL_STOP" ||
      this.#state.snapshot.state === "RECOVERING"
    ) {
      this.#scheduleProbe();
    }
    return this.#state.snapshot;
  }

  async #runBootValidationProbe(): Promise<SafetySnapshot> {
    const started = this.#state.snapshot;
    if (started.state !== "BOOTING") return started;

    let health: Awaited<ReturnType<SafetyHealthPort["probe"]>>;
    try {
      health = await this.#health.probe(this.#controller.signal);
    } catch (error) {
      this.#reportError(error);
      if (this.#state.snapshot.revision !== started.revision) {
        this.#scheduleForRestrictedState();
        return this.#state.snapshot;
      }
      const result = this.#state.recordBootHealthProbe({
        healthy: false,
        topicsFresh: false,
        resourcesUnlocked: this.#resourcesUnlocked(),
        previousInvocationsStopped: this.#previousInvocationsStopped(),
      });
      this.#publish(result);
      if (this.#state.snapshot.state === "BOOTING") this.#scheduleProbe();
      return this.#state.snapshot;
    }

    if (this.#state.snapshot.revision !== started.revision) {
      this.#scheduleForRestrictedState();
      return this.#state.snapshot;
    }

    const result = this.#state.recordBootHealthProbe({
      healthy: health.healthy,
      topicsFresh: health.topicsFresh,
      resourcesUnlocked: this.#resourcesUnlocked(),
      previousInvocationsStopped: this.#previousInvocationsStopped(),
    });
    this.#publish(result);
    if (this.#state.snapshot.state === "BOOTING") this.#scheduleProbe();
    return this.#state.snapshot;
  }

  #resourcesUnlocked(): boolean {
    return this.#execution.arbitrator.activeCount === 0
      && this.#execution.arbitrator.pendingCount === 0;
  }

  #previousInvocationsStopped(): boolean {
    return this.#execution.activeCount === 0;
  }

  #scheduleForRestrictedState(): void {
    const current = this.#state.snapshot.state;
    if (current === "BOOTING" || current === "FAIL_STOP" || current === "RECOVERING") {
      this.#scheduleProbe();
    }
  }

  #transitionToFailStop(reason: string): void {
    // Reassert the independent stop when recovery health regresses. The error
    // was already reported by #invokeStop; it must not suppress the state
    // transition or the next recovery probe.
    void this.#invokeStop(reason).catch(() => undefined);
    const result = this.#state.transition({ type: "fail_stop", reason });
    this.#publish(result);
    this.#execution.cancelAll({
      code: "CANCELLED",
      message: `Safety fail-stop: ${reason}`,
    });
  }

  #invokeStop(reason: string): Promise<void> {
    try {
      return Promise.resolve(this.#stop.emergencyStop(reason)).catch((error) => {
        this.#reportError(error);
        throw error;
      });
    } catch (error) {
      this.#reportError(error);
      return Promise.reject(error);
    }
  }

  #scheduleProbe(): void {
    if (!this.#autoSchedule || this.#disposed || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const probe = this.#state.snapshot.state === "BOOTING"
        ? this.runBootValidationProbe()
        : this.runRecoveryProbe();
      void probe.catch((error) => this.#reportError(error));
    }, RECOVERY_PROBE_INTERVAL_MS);
    this.#timer.unref?.();
  }

  #clearTimer(): void {
    if (this.#timer === undefined) return;
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  #publish(result: SafetyTransitionResult): void {
    if (result.changed) this.#onTransition?.(result);
  }

  #reportError(error: unknown): void {
    this.#onError?.(error);
  }

  #assertUsable(): void {
    if (this.#disposed) throw new Error("Safety supervisor is disposed");
  }
}

function allHealthy(probe: SafetyHealthProbe): boolean {
  return (
    probe.healthy &&
    probe.topicsFresh &&
    probe.resourcesUnlocked &&
    probe.previousInvocationsStopped
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
