import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Context } from "@clawspine/dsh-runtime/compat";
import { afterEach, describe, expect, it } from "vitest";

import {
  apply,
  AtomicJsonMissionStore,
  MissionStorePersistenceError,
} from "../src/index.js";

const temporaryRoots: string[] = [];

function temporaryPath(name = "missions.json"): string {
  const root = mkdtempSync(join(tmpdir(), "clawspine-missions-"));
  temporaryRoots.push(root);
  return join(root, name);
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("AtomicJsonMissionStore", () => {
  it("persists revisions and exact create idempotency across restart", () => {
    const path = temporaryPath();
    let now = 100;
    const input = {
      robotId: "g1",
      missionRunId: "mission-1",
      state: "running" as const,
      summary: "inspect",
      payload: { target: "valve" },
    };
    const first = new AtomicJsonMissionStore({ path, now: () => now });
    const created = first.create(input);
    now = 200;
    const completed = first.update({
      robotId: "g1",
      missionRunId: "mission-1",
      expectedRevision: created.revision,
      state: "completed",
      summary: "done",
    });

    const restarted = new AtomicJsonMissionStore({ path, now: () => 300 });
    expect(restarted.read("g1", "mission-1")).toEqual(completed);
    expect(restarted.create(input)).toEqual(completed);
    expect(readFileSync(path, "utf8")).toContain('"checksum"');
  });

  it("ignores an orphan pre-rename temporary and retains the last committed state", () => {
    const path = temporaryPath();
    const store = new AtomicJsonMissionStore({ path, now: () => 10 });
    const created = store.create({ robotId: "g1", missionRunId: "mission-crash" });
    writeFileSync(join(
      join(path, ".."),
      `.${path.split("/").at(-1)}.clawspine-crashed.tmp`,
    ), "truncated candidate");

    const restarted = new AtomicJsonMissionStore({ path });
    expect(restarted.read("g1", "mission-crash")).toEqual(created);
  });

  it("enforces domain CAS and rejects a stale external writer", () => {
    const path = temporaryPath();
    const seed = new AtomicJsonMissionStore({ path, now: () => 1 });
    seed.create({ robotId: "g1", missionRunId: "mission-cas", state: "running" });

    const writerA = new AtomicJsonMissionStore({ path, now: () => 2 });
    const writerB = new AtomicJsonMissionStore({ path, now: () => 3 });
    writerA.update({
      robotId: "g1",
      missionRunId: "mission-cas",
      expectedRevision: 1,
      summary: "writer-a",
    });
    expect(() => writerB.update({
      robotId: "g1",
      missionRunId: "mission-cas",
      expectedRevision: 1,
      summary: "writer-b",
    })).toThrowError(expect.objectContaining({ code: "MISSION_STORE_EXTERNAL_CONFLICT" }));

    const restarted = new AtomicJsonMissionStore({ path });
    expect(() => restarted.update({
      robotId: "g1",
      missionRunId: "mission-cas",
      expectedRevision: 1,
      summary: "stale-cas",
    })).toThrowError(expect.objectContaining({ code: "MISSION_REVISION_CONFLICT" }));
    expect(restarted.read("g1", "mission-cas")?.summary).toBe("writer-a");
  });

  it("compacts evicted terminal epochs while preserving retained idempotency", () => {
    const path = temporaryPath();
    let now = 0;
    const store = new AtomicJsonMissionStore({
      path,
      completedRetention: 2,
      now: () => ++now,
    });
    const inputs = Array.from({ length: 12 }, (_, index) => ({
      robotId: "g1",
      missionRunId: `mission-${index}`,
      state: "running" as const,
      summary: `initial-${index}`,
    }));
    for (const input of inputs) {
      store.create(input);
      store.update({
        robotId: input.robotId,
        missionRunId: input.missionRunId,
        expectedRevision: 1,
        state: "completed",
        summary: `completed-${input.missionRunId}`,
      });
    }

    const snapshot = JSON.parse(readFileSync(path, "utf8")) as { operations: unknown[] };
    expect(snapshot.operations).toHaveLength(4);
    const restarted = new AtomicJsonMissionStore({ path, completedRetention: 2 });
    expect(restarted.list().map(({ missionRunId }) => missionRunId)).toEqual([
      "mission-10",
      "mission-11",
    ]);
    expect(restarted.create(inputs[11]!)).toMatchObject({
      missionRunId: "mission-11",
      state: "completed",
      revision: 2,
    });
  });

  it("fails closed on checksum, syntax, and replay corruption without rewriting", () => {
    const path = temporaryPath();
    const store = new AtomicJsonMissionStore({ path, now: () => 1 });
    store.create({ robotId: "g1", missionRunId: "mission-corrupt" });
    const valid = readFileSync(path, "utf8");
    const tampered = valid.replace("mission-corrupt", "mission-tampered");
    writeFileSync(path, tampered);

    expect(() => new AtomicJsonMissionStore({ path })).toThrowError(
      expect.objectContaining({ code: "MISSION_STORE_CORRUPT" }),
    );
    expect(readFileSync(path, "utf8")).toBe(tampered);

    writeFileSync(path, valid.slice(0, -5));
    expect(() => new AtomicJsonMissionStore({ path })).toThrow(MissionStorePersistenceError);
  });

  it("does not write or provide a production fallback when path is omitted", async () => {
    const path = temporaryPath();
    const ctx = new Context();
    expect(apply(ctx, {})).toBeUndefined();
    expect(ctx.get("clawspineMissionStore")).toBeUndefined();
    expect(existsSync(path)).toBe(false);

    const dispose = apply(ctx, { path });
    expect(ctx.get("clawspineMissionStore")).toBeInstanceOf(AtomicJsonMissionStore);
    expect(existsSync(path)).toBe(false);
    ctx.get("clawspineMissionStore")?.create({ robotId: "g1", missionRunId: "mission-live" });
    expect(existsSync(path)).toBe(true);
    dispose?.();
    expect(ctx.get("clawspineMissionStore")).toBeUndefined();
  });
});
