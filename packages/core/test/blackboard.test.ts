import { describe, expect, it } from "vitest";

import {
  Blackboard,
  BlackboardAccessError,
  BlackboardPathError,
  BlackboardRevisionConflictError,
} from "../src/index.js";

describe("Blackboard", () => {
  it("enforces path ACLs without leaking sibling data", () => {
    const board = new Blackboard({
      initial: {
        robot: {
          pose: { x: 1, y: 2 },
          secretCalibration: "hidden",
        },
        public: { status: "ready" },
      },
      acl: {
        "*": { read: ["public"] },
        planner: { read: ["robot.pose"], write: ["plans"] },
      },
    });

    expect(board.read("planner", "robot.pose")).toEqual({ x: 1, y: 2 });
    expect(() => board.read("planner", "robot")).toThrow(BlackboardAccessError);
    expect(board.snapshot("planner")).toEqual({
      revision: 0,
      data: {
        robot: { pose: { x: 1, y: 2 } },
        public: { status: "ready" },
      },
    });
  });

  it("validates a whole commit before applying any operation", () => {
    const board = new Blackboard({
      acl: { planner: { read: ["plans"], write: ["plans"] } },
    });

    expect(() =>
      board.commit("planner", [
        { type: "set", path: "plans.route", value: ["a", "b"] },
        { type: "set", path: "robot.motion", value: true },
      ]),
    ).toThrow(BlackboardAccessError);
    expect(board.revision).toBe(0);
    expect(board.read("planner", "plans.route")).toBeUndefined();
  });

  it("supports optimistic revision checks and does not revise no-op writes", () => {
    const board = new Blackboard({
      initial: { plans: { state: "new" } },
      acl: { planner: { read: ["plans"], write: ["plans"] } },
      now: () => 123,
    });

    const first = board.commit(
      "planner",
      [{ type: "set", path: "plans.state", value: "approved" }],
      0,
    );
    expect(first).toMatchObject({ changed: true, previousRevision: 0, revision: 1 });
    expect(first.change?.timestampMs).toBe(123);

    const noOp = board.commit(
      "planner",
      [{ type: "set", path: "plans.state", value: "approved" }],
      1,
    );
    expect(noOp).toEqual({ changed: false, previousRevision: 1, revision: 1 });

    expect(() =>
      board.commit(
        "planner",
        [{ type: "set", path: "plans.state", value: "stale writer" }],
        0,
      ),
    ).toThrow(BlackboardRevisionConflictError);
    expect(board.read("planner", "plans.state")).toBe("approved");
  });

  it("bounds deltas and filters them by the reader ACL", () => {
    let now = 0;
    const board = new Blackboard({
      acl: {
        writer: { write: ["public", "private"] },
        reader: { read: ["public"] },
      },
      changeLogCapacity: 2,
      now: () => now,
    });

    board.commit("writer", [{ type: "set", path: "public.one", value: 1 }]);
    now += 1;
    board.commit("writer", [{ type: "set", path: "private.secret", value: 2 }]);
    now += 1;
    board.commit("writer", [{ type: "set", path: "public.three", value: 3 }]);

    const delta = board.changesSince("reader", 0);
    expect(delta.truncated).toBe(true);
    expect(delta.toRevision).toBe(3);
    expect(delta.changes).toHaveLength(1);
    expect(delta.changes[0]?.operations).toEqual([
      { type: "set", path: "public.three", value: 3 },
    ]);
  });

  it("rejects prototype-mutating paths", () => {
    const board = new Blackboard({ acl: { admin: { write: ["*"] } } });
    expect(() =>
      board.commit("admin", [{ type: "set", path: "__proto__.polluted", value: true }]),
    ).toThrow(BlackboardPathError);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});
