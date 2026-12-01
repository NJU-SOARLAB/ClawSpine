import { expect, it } from "vitest";
import { FirstStaleEventRecorder } from "../src/first-stale-event.js";
import { monotonicCaptureAgeMs } from "../src/monotonic-clock.js";
import type { SimSnapshot } from "../src/unified-contract.js";

const identity = { robotId: "g1", ownerId: "owner", runId: "run", physicalInvocationId: "command", sourceSessionId: "session", episodeId: "episode" };
const clock = { kind: "linux-monotonic" as const, clockId: "producer-1", capturedMonotonicMs: 1000 };
const snapshot = { robotId: "g1", sequence: 9, capturedAtMs: 50000, clock, streams: [
  { name: "rgb-left", healthy: true, ageMs: 20, maxAgeMs: 500, sequence: 4, capturedAtMs: 49980 },
  { name: "depth", healthy: true, ageMs: 10, maxAgeMs: 200, sequence: 9, capturedAtMs: 49990 },
] } as unknown as SimSnapshot;
type Input = Parameters<FirstStaleEventRecorder["record"]>[0];
function input(s: SimSnapshot | undefined = snapshot, now = 1010, extra: Partial<Input> = {}): Input {
  const age = monotonicCaptureAgeMs(s?.clock, now), maintenance = extra.maintenance ?? false;
  // Independent original predicate: the recorder cannot authorize freshness.
  const accepted = !maintenance && age !== undefined && age < 2000 && !!s?.streams.length
    && s.streams.every(stream => stream.healthy && Number.isFinite(stream.ageMs) && stream.ageMs >= 0 && stream.ageMs < stream.maxAgeMs);
  return { identity, snapshot: s, readAtMs: 50010, readMonotonicMs: now, snapshotAgeMs: age,
    freshnessAccepted: accepted, maintenance, humanStopReason: undefined, ...extra };
}

it("records only the first rejected observation per accepted invocation, never a fresh human-only stop", () => {
  const events: unknown[] = [], recorder = new FirstStaleEventRecorder(event => { events.push(event); });
  expect(recorder.record(input())).toBeUndefined();
  expect(recorder.record(input(snapshot, 1010, { humanStopReason: "operator stop" }))).toBeUndefined();
  expect(recorder.record(input(snapshot, 2999))).toBeUndefined();
  expect(recorder.record(input(snapshot, 3000))).toMatchObject({ stopReasonCategories: ["snapshot-stale"],
    readMonotonicMs: 3000, snapshot: { ageMs: 2000, clock }, requiredStreams: [
      { capturedAtMs: 49980, sequence: 4 }, { capturedAtMs: 49990, sequence: 9 },
    ] });
  expect(recorder.record(input(snapshot, 4000))).toBeUndefined();
  recorder.record(input(snapshot, 4000, { identity: { ...identity, physicalInvocationId: "next" } }));
  expect(events).toHaveLength(2);
});

it("preserves backend stream age at the decision without adding snapshot age or losing simultaneous human stop", () => {
  const s = { ...snapshot, streams: [{ ...snapshot.streams[0]!, ageMs: 500 }] };
  expect(new FirstStaleEventRecorder(() => {}).record(input(s, 1010, { humanStopReason: "operator stop" })))
    .toMatchObject({ snapshot: { ageMs: 10 }, stopReasonCategories: ["required-stream-rejected", "human-stop"],
      requiredStreams: [{ ageMs: 500, maxAgeMs: 500, failures: ["age-not-below-max"] }] });
});

it("distinguishes unavailable or future clocks from a measured old capture", () => {
  for (const badClock of [undefined, { ...clock, capturedMonotonicMs: 1011 }, { ...clock, clockId: "" }]) {
    const event = new FirstStaleEventRecorder(() => {}).record(input({ ...snapshot, clock: badClock } as SimSnapshot));
    expect(event).toMatchObject({ snapshot: { ageMs: null }, stopReasonCategories: ["snapshot-clock-unavailable-or-invalid"] });
  }
});

it("retains missing snapshots, empty streams, unhealthy and nonfinite stream evidence", () => {
  const recorder = () => new FirstStaleEventRecorder(() => {});
  expect(recorder().record({ ...input(), snapshot: undefined, snapshotAgeMs: undefined, freshnessAccepted: false }))
    .toMatchObject({ stopReasonCategories: ["snapshot-unavailable", "snapshot-clock-unavailable-or-invalid", "required-streams-unavailable"] });
  expect(recorder().record(input({ ...snapshot, streams: [] }))).toMatchObject({ stopReasonCategories: ["required-streams-unavailable"] });
  expect(recorder().record(input({ ...snapshot, streams: [{ name: "depth", healthy: false, ageMs: NaN, maxAgeMs: 500 }] })))
    .toMatchObject({ requiredStreams: [{ ageMs: "NaN", failures: ["unhealthy", "invalid-age", "age-not-below-max"] }] });
});

it("does not emit for pending admission and cannot interrupt stop or flood logs when its sink fails", () => {
  let calls = 0;
  const recorder = new FirstStaleEventRecorder(() => { calls++; throw new Error("fixture sink failed"); });
  expect(recorder.record(input(snapshot, 3000, { identity: undefined }))).toBeUndefined();
  expect(recorder.record(input(snapshot, 3000))).toBeUndefined();
  expect(recorder.record(input(snapshot, 4000))).toBeUndefined();
  expect(calls).toBe(1);
});
