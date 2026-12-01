import { expect, it } from "vitest";
import { sceneViewPage, SCENE_PAGE_MAX_CHARS } from "../src/unified-scene-view.js";
import type { SimDescription, SimSnapshot } from "../src/unified-contract.js";
import { nativeSceneView } from "../src/native.js";

function fixture(count = 80) {
  const description = { scene: { id: "test-room" }, robotId: "test-g1", skills: ["navigate", "manipulate"] } as unknown as SimDescription;
  const snapshot = { robotId: "test-g1", sequence: 400, clock: { kind: "linux-monotonic", clockId: "test", capturedMonotonicMs: 10 },
    objects: Object.fromEntries(Array.from({ length: count }, (_, index) => {
      const id = `object-${String(index).padStart(3, "0")}`;
      return [id, { id, label: "generic measured object", pose: { x: index, y: 0, z: 0 },
        joints: Array.from({ length: 40 }, (_, joint) => ({ id: `${id}/joint${joint}`, position: joint / 100, lower: 0, upper: 1 })) }];
    })) } as unknown as SimSnapshot;
  return { description, snapshot };
}

it("enumerates every observed object with complete small JSON instead of a native host-file spill", () => {
  const { description, snapshot } = fixture();
  expect(JSON.stringify(snapshot).length).toBeGreaterThan(50_000);
  const ids: string[] = []; let offset: number | null = 0;
  while (offset !== null) {
    const value = sceneViewPage(description, snapshot, { offset });
    expect(JSON.stringify(value).length).toBeLessThanOrEqual(SCENE_PAGE_MAX_CHARS);
    const parsed = JSON.parse(JSON.stringify(value));
    ids.push(...Object.keys(parsed.snapshot.objects));
    for (const object of Object.values(parsed.snapshot.objects) as any[]) {
      expect(object.jointCount).toBe(40); expect(object.jointsOmitted).toBe(true); expect(object.joints).toBeUndefined();
    }
    expect(parsed.page.totalObjects).toBe(80); offset = parsed.page.nextOffset;
  }
  expect(ids).toEqual(Object.keys(snapshot.objects).sort());
  expect(new Set(ids).size).toBe(80);
});

it("detail joint pagination exposes all original measured values with no invented affordance", () => {
  const { description, snapshot } = fixture();
  const observed: unknown[] = []; let jointOffset: number | null = 0;
  while (jointOffset !== null) {
    const value = JSON.parse(JSON.stringify(sceneViewPage(description, snapshot, { objectId: "object-023", jointOffset, limit: 7 })));
    observed.push(...value.snapshot.objects["object-023"].joints);
    jointOffset = value.page.nextJointOffset;
  }
  expect(observed).toEqual((snapshot.objects["object-023"] as any).joints);
});

it("shrinks a requested page to its character budget without cutting records", () => {
  const { description, snapshot } = fixture(20);
  for (const value of Object.values(snapshot.objects) as any[]) value.label = "x".repeat(4000);
  const page = JSON.parse(JSON.stringify(sceneViewPage(description, snapshot, { limit: 20 })));
  expect(page.page.returnedObjects).toBeGreaterThan(0); expect(page.page.returnedObjects).toBeLessThan(20);
  expect(page.page.nextOffset).toBe(page.page.returnedObjects);
  for (const value of Object.values(page.snapshot.objects) as any[]) expect(value.label.length).toBe(4000);
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(SCENE_PAGE_MAX_CHARS);
});

it("does not mutate the source snapshot or forge its capture clock", () => {
  const { description, snapshot } = fixture(), original = JSON.stringify(snapshot);
  const value = sceneViewPage(description, snapshot, {});
  expect(JSON.stringify(snapshot)).toBe(original);
  expect((value.snapshot as any).clock).toEqual(snapshot.clock);
});

it("rejects oracle-like/invalid arguments and unknown object IDs", () => {
  const { description, snapshot } = fixture();
  for (const args of [null, [], { goal: "hidden" }, { offset: -1 }, { limit: 21 }, { limit: 0 }, { jointOffset: 1 },
    { offset: 1.5 }, { objectId: "object-000", offset: 1 }, { objectId: "" }, { objectId: "missing" }]) {
    expect(() => sceneViewPage(description, snapshot, args)).toThrow(/SIM_SCENE_/);
  }
});

it("reports empty and past-end pages honestly, not an invented object", () => {
  const { description, snapshot } = fixture(0);
  const value = JSON.parse(JSON.stringify(sceneViewPage(description, snapshot, {})));
  expect(value.page.totalObjects).toBe(0); expect(value.page.nextOffset).toBeNull(); expect(value.snapshot.objects).toEqual({});
});

it("fails explicitly when even one record cannot fit, never returns partial JSON", () => {
  const { description, snapshot } = fixture(1);
  (snapshot.objects["object-000"] as any).label = "x".repeat(SCENE_PAGE_MAX_CHARS);
  expect(() => sceneViewPage(description, snapshot, {})).toThrow(/SINGLE_RECORD_TOO_LARGE/);
});

it("native scene pagination remains usable with large separately exposed kinematics and robot model observations", () => {
  const { description, snapshot } = fixture(3);
  const richDescription = { ...description, robotModel: { measured: "x".repeat(50000) } };
  const richSnapshot = { ...snapshot, kinematics: { measured: "y".repeat(50000) }, contacts: { measured: "z".repeat(50000) } };
  const page = JSON.parse(JSON.stringify(nativeSceneView(richDescription, richSnapshot, {})));
  expect(Object.keys(page.snapshot.objects)).toHaveLength(3);
  expect(JSON.stringify(page).length).toBeLessThan(SCENE_PAGE_MAX_CHARS);
  expect(richSnapshot.kinematics.measured).toHaveLength(50000);
  expect(richDescription.robotModel.measured).toHaveLength(50000);
});
