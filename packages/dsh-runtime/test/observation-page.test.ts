import { expect, it } from "vitest";
import { boundedJsonObservation, OBSERVATION_PAGE_MAX_CHARS } from "../src/observation-page.js";

it("preserves small existing tool results byte-for-byte as JSON and does not mutate evidence", () => {
  const source = { capturedAtMs: 10, pose: { x: 1 }, healthy: false };
  const result = boundedJsonObservation(source, {});
  expect(result).toEqual(source); expect(result).not.toBe(source);
  expect(source).toEqual({ capturedAtMs: 10, pose: { x: 1 }, healthy: false });
});

it("makes a huge nested telemetry branch explicitly accessible instead of spilling it to a file", () => {
  const objects = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`/World/item~${i}`, { id: i, joint: "x".repeat(1000) }]));
  const source = { capturedAtMs: 17, state: { safety: { state: "FAIL_STOP" }, blackboard: { arena: { objects } } } };
  const original = JSON.stringify(source), preview = boundedJsonObservation(source);
  expect(JSON.stringify(preview).length).toBeLessThan(OBSERVATION_PAGE_MAX_CHARS);
  expect((preview.observation as any).state.observationReference.path).toBe("/state");
  expect(preview.sourceIdentity).toEqual({ capturedAtMs: 17 });
  expect(boundedJsonObservation(source, { path: "/state/safety" }).observation).toEqual({ state: "FAIL_STOP" });
  const all: Record<string, unknown> = {}; let offset: number | null = 0;
  while (offset !== null) {
    const page = boundedJsonObservation(source, { path: "/state/blackboard/arena/objects", offset, limit: 100 });
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(OBSERVATION_PAGE_MAX_CHARS);
    Object.assign(all, page.observation); offset = (page.pagination as any).nextOffset;
  }
  expect(all).toEqual(objects);
  expect(boundedJsonObservation(source, { path: "/state/blackboard/arena/objects/~1World~1item~00/id" }).observation).toBe(0);
  expect(JSON.stringify(source)).toBe(original);
});

it("paginates long strings without discarding characters or claiming fragments are complete", () => {
  const string = '大"\\\n🚀'.repeat(10000), source = { message: string };
  let offset: number | null = 0, recovered = "";
  while (offset !== null) {
    const page = boundedJsonObservation(source, { path: "/message", offset });
    expect(JSON.stringify(page).length).toBeLessThanOrEqual(OBSERVATION_PAGE_MAX_CHARS);
    recovered += page.observation as string; offset = (page.pagination as any).nextOffset;
  }
  expect(recovered).toBe(string);
});

it("paginates arrays with original index paths and handles empty/beyond-end containers", () => {
  const source = { values: Array.from({ length: 100 }, (_, i) => i) };
  const page = boundedJsonObservation(source, { path: "/values", offset: 10, limit: 3 });
  expect(page.observation).toEqual([10, 11, 12]); expect((page.pagination as any).nextOffset).toBe(13);
  expect(boundedJsonObservation(source, { path: "/values/10" }).observation).toBe(10);
  expect((boundedJsonObservation(source, { path: "/values", offset: 100 }).pagination as any).nextOffset).toBeNull();
  expect(boundedJsonObservation({ values: [] }, { path: "/values" }).observation).toEqual([]);
});

it("does not read prototypes, host paths, malformed pointers or arbitrary query fields", () => {
  for (const args of [null, [], { path: "../../secret" }, { path: "/constructor" }, { path: "/__proto__" },
    { path: "/bad~2escape" }, { path: "/items/01" }, { offset: -1 }, { limit: 0 }, { limit: 9000 }, { filename: "/tmp/x" }]) {
    expect(() => boundedJsonObservation({ items: [1, 2] }, args)).toThrow(/OBSERVATION_/);
  }
  const own = JSON.parse('{"__proto__":{"measured":true}}');
  expect(boundedJsonObservation(own, { path: "/__proto__" }).observation).toEqual({ measured: true });
});

it("preserves null and rejects meaningless offsets for scalars", () => {
  expect(boundedJsonObservation({ sensor: null }, { path: "/sensor" }).observation).toBeNull();
  expect(() => boundedJsonObservation({ value: true }, { path: "/value", offset: 1 })).toThrow(/SCALAR_OFFSET/);
});
