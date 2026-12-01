import type { ArenaEpisodeIdentity } from "./backend-port.js";
import type { SimSnapshot } from "./unified-contract.js";

export interface FreshnessWitness {
  snapshotAgeMs?: number | undefined;
  readMonotonicMs?: number;
  readAtMs?: number;
}
interface StaleEventInput extends FreshnessWitness {
  identity: ArenaEpisodeIdentity | undefined;
  snapshot: SimSnapshot | undefined;
  freshnessAccepted: boolean;
  maintenance: boolean;
  humanStopReason: string | undefined;
}

/** Diagnostic only: records the decision already made by the native stop gate. */
export class FirstStaleEventRecorder {
  readonly #seen = new Set<string>();
  constructor(readonly emit: (event: Record<string, unknown>) => void) {}

  record(input: StaleEventInput): Record<string, unknown> | undefined {
    // Human-only stops must not consume a later actual freshness rejection.
    if (input.freshnessAccepted || !input.identity?.physicalInvocationId) return undefined;
    const key = JSON.stringify([input.identity.ownerId, input.identity.runId, input.identity.physicalInvocationId]);
    if (this.#seen.has(key)) return undefined;
    this.#seen.add(key);
    try {
      const snapshot = input.snapshot;
      const reasons: string[] = [];
      if (input.maintenance) reasons.push("maintenance");
      if (!snapshot) reasons.push("snapshot-unavailable");
      if (input.snapshotAgeMs === undefined) reasons.push("snapshot-clock-unavailable-or-invalid");
      else if (!(input.snapshotAgeMs < 2000)) reasons.push("snapshot-stale");
      if (!snapshot?.streams?.length) reasons.push("required-streams-unavailable");
      const streams = (snapshot?.streams ?? []).map((stream, index) => {
        // Optional producer metadata is preserved without inventing a capture.
        const metadata = stream as typeof stream & { capturedAtMs?: number; sequence?: number; clock?: unknown };
        const failures: string[] = [];
        if (!stream.healthy) failures.push("unhealthy");
        if (!Number.isFinite(stream.ageMs) || !(stream.ageMs >= 0)) failures.push("invalid-age");
        if (!(stream.ageMs < stream.maxAgeMs)) failures.push("age-not-below-max");
        return { index, name: stream.name, ageMs: stream.ageMs, healthy: stream.healthy, maxAgeMs: stream.maxAgeMs,
          capturedAtMs: metadata.capturedAtMs ?? null, sequence: metadata.sequence ?? null, clock: metadata.clock ?? null, failures };
      });
      if (streams.some(stream => stream.failures.length)) reasons.push("required-stream-rejected");
      if (input.humanStopReason) reasons.push("human-stop");
      const event = JSON.parse(JSON.stringify({
        schema: "native-first-stale-event/v1", identity: input.identity,
        freshnessAccepted: input.freshnessAccepted, humanStopReason: input.humanStopReason ?? null,
        stopReasonCategories: reasons, maintenance: input.maintenance,
        readAtMs: input.readAtMs, readMonotonicMs: input.readMonotonicMs,
        snapshot: { robotId: snapshot?.robotId ?? null, sequence: snapshot?.sequence ?? null,
          capturedAtMs: snapshot?.capturedAtMs ?? null, clock: snapshot?.clock ?? null,
          ageMs: input.snapshotAgeMs ?? null, maxAgeMsExclusive: 2000 },
        requiredStreams: streams,
        requiredStreamDefinition: "every entry in the snapshot streams array, matching native.ts #fresh",
      }, (_key, value: unknown) => typeof value === "number" && !Number.isFinite(value) ? String(value) : value)) as Record<string, unknown>;
      this.emit(event);
      return event;
    } catch { return undefined; } // Diagnostic failures never prevent stop/drain.
  }
}
