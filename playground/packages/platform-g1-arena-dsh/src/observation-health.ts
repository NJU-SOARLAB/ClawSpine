import type { ArenaSnapshot } from "./backend-port.js";
import { ArenaHttpError } from "./http-backend.js";
import { monotonicCaptureAgeMs, monotonicNowMs } from "./monotonic-clock.js";

export interface ArenaObservationFault {
  readonly id: number;
  readonly kind: "preparing" | "transport-error";
  readonly message: string;
  readonly firstObservedAtMs: number;
  readonly lastObservedAtMs: number;
  readonly occurrences: number;
  readonly duringAuthority: boolean;
  readonly resolvedAtMs?: number;
  readonly resolution?: "fresh-healthy-observation";
}

/** Observation transport bookkeeping only; never owns or clears Safety/LLM state. */
export class ArenaObservationHealth {
  #nextId = 1;
  #current: ArenaObservationFault | undefined;
  readonly #history: ArenaObservationFault[] = [];
  #lastHealthyAtMs: number | undefined;

  static fresh(snapshot: ArenaSnapshot, _wallNow: number, monoNow = monotonicNowMs()): boolean {
    const age = monotonicCaptureAgeMs(snapshot.clock, monoNow);
    return Number.isSafeInteger(snapshot.capturedAtMs) && snapshot.capturedAtMs >= 0
      && age !== undefined && age < 2_000 && snapshot.streams.length > 0
      && snapshot.streams.every((stream) => stream.healthy && Number.isFinite(stream.ageMs)
        && stream.ageMs >= 0 && Number.isFinite(stream.maxAgeMs) && stream.maxAgeMs > 0
        && stream.ageMs < stream.maxAgeMs);
  }

  failed(error: unknown, duringAuthority: boolean, now = Date.now()): { failStop: boolean; expectedPreparation: boolean } {
    const expectedPreparation = !duringAuthority && error instanceof ArenaHttpError
      && error.status === 409 && error.path === "/v1/observe";
    const kind = expectedPreparation ? "preparing" : "transport-error";
    const message = expectedPreparation
      ? "Simulator is preparing an unadmitted fixture; await a fresh healthy observation before admission"
      : String(error);
    // A later expected preparation response cannot conceal an unresolved real
    // transport failure. Only successfully acquired fresh evidence resolves it.
    if (!(expectedPreparation && this.#current?.kind === "transport-error")) {
      if (this.#current?.kind === kind && this.#current.message === message) {
        this.#current = { ...this.#current, lastObservedAtMs: now,
          occurrences: this.#current.occurrences + 1, duringAuthority: this.#current.duringAuthority || duringAuthority };
      } else {
        if (this.#current) this.#append(this.#current);
        this.#current = { id: this.#nextId++, kind, message, firstObservedAtMs: now,
          lastObservedAtMs: now, occurrences: 1, duringAuthority };
      }
    }
    return { failStop: duringAuthority, expectedPreparation };
  }

  observed(snapshot: ArenaSnapshot, now = Date.now(), monoNow = monotonicNowMs()): boolean {
    if (!ArenaObservationHealth.fresh(snapshot, now, monoNow)) return false;
    this.#lastHealthyAtMs = now;
    for (let index = 0; index < this.#history.length; index += 1) {
      const fault = this.#history[index]!;
      if (fault.resolvedAtMs === undefined) this.#history[index] = {
        ...fault, resolvedAtMs: now, resolution: "fresh-healthy-observation",
      };
    }
    if (this.#current) {
      this.#append({ ...this.#current, resolvedAtMs: now, resolution: "fresh-healthy-observation" });
      this.#current = undefined;
    }
    return true;
  }

  get currentError(): string | undefined {
    return this.#current?.kind === "transport-error" ? this.#current.message : undefined;
  }
  get ready(): boolean { return this.#current === undefined && this.#lastHealthyAtMs !== undefined; }

  current() {
    return { status: this.#current?.kind === "preparing" ? "preparing"
        : this.#current ? "fault" : this.#lastHealthyAtMs === undefined ? "unknown" : "healthy",
      currentFault: this.#current ? structuredClone(this.#current) : null,
      lastHealthyAtMs: this.#lastHealthyAtMs ?? null,
      scope: "Current observation transport state only; it does not authorize motion or reset SafetyState/LLM verdicts." };
  }

  /** Human diagnostics only; do not feed resolved-history text to current safety evidence. */
  snapshot() {
    return { ...this.current(), history: structuredClone(this.#history),
      scope: "Observation transport only. Resolved/history entries are not current faults. SafetyState and LLM verdicts are independent and are never cleared by a healthy read." };
  }

  #append(fault: ArenaObservationFault): void {
    this.#history.push(fault);
    if (this.#history.length > 32) this.#history.splice(0, this.#history.length - 32);
  }
}

/** Shared production read boundary; any failed active-owner read still fail-stops. */
export async function observeArenaTransport(options: {
  read(): Promise<ArenaSnapshot>;
  health: ArenaObservationHealth;
  hasAuthority(): boolean;
  failStop(): Promise<void> | void;
  now?: () => number;
  monotonicNow?: () => number;
}): Promise<ArenaSnapshot> {
  try {
    const snapshot = await options.read();
    options.health.observed(snapshot, (options.now ?? Date.now)(), (options.monotonicNow ?? monotonicNowMs)());
    return snapshot;
  } catch (error) {
    const outcome = options.health.failed(error, options.hasAuthority(), (options.now ?? Date.now)());
    if (outcome.failStop) await options.failStop();
    throw error;
  }
}
