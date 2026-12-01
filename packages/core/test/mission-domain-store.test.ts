import { describe, expect, it } from "vitest";

import {
  InMemoryMissionDomainStore,
  MissionDomainError,
} from "../src/index.js";

describe("InMemoryMissionDomainStore", () => {
  it("creates idempotently and returns defensive snapshots", () => {
    let now = 100;
    const store = new InMemoryMissionDomainStore({ now: () => now });
    const input = {
      robotId: "g1-a",
      missionRunId: "mission-1",
      summary: "inspect",
      payload: { target: "valve" },
    } as const;

    const created = store.create(input);
    expect(created).toMatchObject({
      ...input,
      state: "pending",
      revision: 1,
      createdAtMs: 100,
      updatedAtMs: 100,
    });
    expect(store.create(input)).toEqual(created);

    created.payload.target = "tampered";
    expect(store.read("g1-a", "mission-1")?.payload).toEqual({ target: "valve" });

    now = 200;
    const running = store.update({
      robotId: "g1-a",
      missionRunId: "mission-1",
      expectedRevision: 1,
      state: "running",
    });
    expect(running).toMatchObject({ state: "running", revision: 2, updatedAtMs: 200 });
    // A retried original create returns the authoritative current version.
    expect(store.create(input)).toEqual(running);
  });

  it("rejects conflicting IDs, stale revisions, and invalid transitions", () => {
    const store = new InMemoryMissionDomainStore({ now: () => 10 });
    store.create({ robotId: "g1-a", missionRunId: "mission-1" });

    expect(() => store.create({
      robotId: "g1-b",
      missionRunId: "mission-1",
    })).toThrowError(expect.objectContaining({ code: "MISSION_ID_CONFLICT" }));
    expect(() => store.create({
      robotId: "g1-a",
      missionRunId: "mission-1",
      summary: "different",
    })).toThrowError(expect.objectContaining({ code: "MISSION_ID_CONFLICT" }));
    expect(() => store.update({
      robotId: "g1-a",
      missionRunId: "mission-1",
      expectedRevision: 2,
      state: "running",
    })).toThrowError(expect.objectContaining({ code: "MISSION_REVISION_CONFLICT" }));
    store.update({
      robotId: "g1-a",
      missionRunId: "mission-1",
      expectedRevision: 1,
      state: "running",
    });
    expect(() => store.update({
      robotId: "g1-a",
      missionRunId: "mission-1",
      expectedRevision: 2,
      state: "pending",
    })).toThrowError(expect.objectContaining({ code: "INVALID_MISSION_TRANSITION" }));
    expect(store.read("g1-a", "mission-1")).toMatchObject({
      state: "running",
      revision: 2,
    });
  });

  it("makes every terminal state immutable, including summary and payload", () => {
    let now = 0;
    const store = new InMemoryMissionDomainStore({ now: () => now });
    store.create({ robotId: "g1", missionRunId: "done", state: "running" });
    now = 10;
    const completed = store.update({
      robotId: "g1",
      missionRunId: "done",
      expectedRevision: 1,
      state: "completed",
      summary: "finished",
    });
    expect(completed).toMatchObject({
      state: "completed",
      revision: 2,
      terminalAtMs: 10,
    });

    expect(store.update({
      robotId: "g1",
      missionRunId: "done",
      expectedRevision: 2,
      state: "completed",
    })).toEqual(completed);
    for (const update of [
      { state: "running" as const },
      { state: "failed" as const },
      { summary: "rewritten" },
      { payload: { forged: true } },
    ]) {
      expect(() => store.update({
        robotId: "g1",
        missionRunId: "done",
        expectedRevision: 2,
        ...update,
      })).toThrowError(expect.objectContaining({ code: "INVALID_MISSION_TRANSITION" }));
    }
    expect(store.read("g1", "done")).toEqual(completed);
  });

  it("lists deterministically with filters and retains only bounded terminal history", () => {
    let now = 0;
    const store = new InMemoryMissionDomainStore({ completedRetention: 2, now: () => now });
    store.create({ robotId: "g1", missionRunId: "active", state: "running" });
    for (const missionRunId of ["one", "two", "three"]) {
      now += 1;
      store.create({ robotId: "g1", missionRunId, state: "running" });
      now += 1;
      store.update({
        robotId: "g1",
        missionRunId,
        expectedRevision: 1,
        state: missionRunId === "two" ? "blocked" : "completed",
      });
    }

    expect(store.read("g1", "one")).toBeUndefined();
    expect(store.read("g1", "active")?.state).toBe("running");
    expect(store.list({ robotId: "g1" }).map(({ missionRunId }) => missionRunId)).toEqual([
      "active",
      "two",
      "three",
    ]);
    expect(store.list({ states: ["completed"] }).map(({ missionRunId }) => missionRunId)).toEqual([
      "three",
    ]);
  });

  it("validates inputs without mutating existing state", () => {
    const store = new InMemoryMissionDomainStore({ now: () => 0 });
    expect(() => new InMemoryMissionDomainStore({ completedRetention: 0 })).toThrow(RangeError);
    expect(() => store.create({ robotId: "", missionRunId: "mission" })).toThrow(MissionDomainError);
    expect(() => store.update({
      robotId: "g1",
      missionRunId: "missing",
      expectedRevision: 1,
      state: "running",
    })).toThrowError(expect.objectContaining({ code: "MISSION_NOT_FOUND" }));
    expect(() => store.list({ states: [] })).toThrowError(
      expect.objectContaining({ code: "INVALID_MISSION" }),
    );
  });
});
