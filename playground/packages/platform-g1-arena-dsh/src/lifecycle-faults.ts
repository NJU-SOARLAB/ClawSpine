import { isDeepStrictEqual } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { ARENA_DRAIN_PROTOCOL, type ArenaEpisodeIdentity, type ArenaPhysicalDrain } from "./backend-port.js";

type Channel = "drain" | "safety" | "processing";
interface Fault {
  readonly id: number; readonly channel: Channel | "diagnostic"; readonly scope: string;
  readonly reason: string; readonly observedAtMs: number; readonly resolvedAtMs?: number;
  readonly closedAs?: "superseded" | "resolved";
}
const scopeOf = (identity: ArenaEpisodeIdentity): string => `${identity.episodeId}:${identity.physicalInvocationId}`;

/** Current faults and resolved diagnostics have different semantic lifetimes. */
export class ArenaLifecycleFaults {
  readonly #current = new Map<Channel, Fault>();
  readonly #history: Fault[] = [];
  #sequence = 0;
  constructor(readonly now: () => number = Date.now) {}
  set(channel: Channel, reason: string, scope = "host"): number {
    const existing = this.#current.get(channel);
    if (channel !== "safety" && existing?.reason === reason && existing.scope === scope) return existing.id;
    if (existing) this.#archive(existing, "superseded");
    const fault = Object.freeze({ id: ++this.#sequence, channel, reason: reason.slice(0, 2000), scope, observedAtMs: this.now() });
    this.#current.set(channel, fault);
    return fault.id;
  }
  resolve(channel: Channel, scope?: string): boolean {
    const fault = this.#current.get(channel);
    if (!fault || (scope !== undefined && fault.scope !== scope)) return false;
    this.#archive(fault, "resolved"); this.#current.delete(channel); return true;
  }
  noteDiagnostic(reason: string, scope = "host"): void {
    this.#history.push(Object.freeze({ id: ++this.#sequence, channel: "diagnostic", scope,
      reason: reason.slice(0, 2000), observedAtMs: this.now() }));
    while (this.#history.length > 32) this.#history.shift();
  }
  safetyId(): number | undefined { return this.#current.get("safety")?.id; }
  resolveSafetyAfterRecovery(expectedId: number | undefined, checks: {
    state: string; canary: boolean; observationReady: boolean; resourcesUnlocked: boolean; controllerIdle: boolean;
  }): boolean {
    if (expectedId === undefined || this.safetyId() !== expectedId || checks.state !== "ACTIVE"
      || !checks.canary || !checks.observationReady || !checks.resourcesUnlocked || !checks.controllerIdle) return false;
    return this.resolve("safety");
  }
  currentMessage(): string | undefined {
    return this.#current.get("safety")?.reason ?? this.#current.get("processing")?.reason ?? this.#current.get("drain")?.reason;
  }
  safetyMessage(): string | undefined { return this.#current.get("safety")?.reason; }
  current() { return structuredClone(Object.fromEntries(this.#current)); }
  diagnostics() { return { current: this.current(), history: structuredClone(this.#history) }; }
  #archive(fault: Fault, closedAs: "superseded" | "resolved"): void {
    this.#history.push(Object.freeze({ ...fault, resolvedAtMs: this.now(), closedAs }));
    while (this.#history.length > 32) this.#history.shift();
  }
}

/** A retry timeout is an unresolved drain, not a permanent semantic Safety fault. */
export async function awaitMeasuredArenaDrain(identity: ArenaEpisodeIdentity, options: {
  read: () => Promise<ArenaPhysicalDrain>; faults: ArenaLifecycleFaults;
  changed?: () => void; retry?: () => Promise<void>;
}): Promise<ArenaPhysicalDrain> {
  const scope = scopeOf(identity);
  const notify = (): void => {
    try { options.changed?.(); }
    catch (error) { options.faults.noteDiagnostic(`Drain telemetry update failed: ${String(error)}`, scope); }
  };
  while (true) {
    try {
      const drain = await options.read();
      if (drain.protocol === ARENA_DRAIN_PROTOCOL && drain.controllerQuiescent
        && ["completed", "cancelled", "failed"].includes(drain.outcome)
        && Number.isSafeInteger(drain.capturedAtMs) && drain.capturedAtMs >= 0
        && isDeepStrictEqual(drain.identity, identity)) {
        options.faults.resolve("drain", scope); notify(); return drain;
      }
      options.faults.set("drain", "ARENA_STOP_UNVERIFIED: controller has not measured a stable stop", scope);
    } catch (error) {
      options.faults.set("drain", `ARENA_DRAIN_PENDING: ${String(error)}`, scope);
    }
    notify();
    await (options.retry?.() ?? delay(500));
  }
}
