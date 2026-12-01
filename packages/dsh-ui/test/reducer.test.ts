import { describe, expect, it } from "vitest";
import {
  INITIAL_ROBOT_VIEW_STATE,
  robotViewReducer,
  selectedRobot,
} from "../src/client/reducer.js";
import type { RobotViewDirectory, RobotViewSnapshot } from "../src/types.js";

function robot(robotId: string, revision: number): RobotViewSnapshot {
  return {
    robotId,
    revision,
    capturedAtMs: 1,
    observedAtMs: 2,
    synchronized: true,
    media: [],
    joints: [],
    rosTopics: [],
    resourceLocks: [],
    agents: [],
    invocationHistory: [],
    spatialAnchors: [],
    availability: {
      media: false,
      joints: false,
      pose: false,
      rosTopics: false,
      blackboard: false,
      resourceLocks: false,
      safety: false,
      agents: false,
      invocations: false,
      model: false,
      pointCloud: false,
      spatialAnchors: false,
    },
  };
}

function directory(cursor: number, robots: RobotViewSnapshot[], available = true): RobotViewDirectory {
  return { cursor, robots, telemetryAvailable: available, generatedAtMs: cursor };
}

describe("robotViewReducer", () => {
  it("preserves native presentation metadata and accepts a new Host cursor only after disconnect", () => {
    const live = robotViewReducer(INITIAL_ROBOT_VIEW_STATE, { type: "snapshot", directory: {
      ...directory(99, [robot("g1", 20)]), nativeSessions: [{ robotId: "g1", sessionId: "native-main" }],
    } });
    expect(live.nativeSessions?.[0]?.sessionId).toBe("native-main");
    const disconnected = robotViewReducer(live, { type: "failed", message: "connection closed" });
    expect(disconnected.telemetryAvailable).toBe(false);
    expect(disconnected.nativeSessions).toEqual(live.nativeSessions);
    const restarted = robotViewReducer(disconnected, { type: "snapshot", directory: directory(1, [robot("g1", 1)]) });
    expect(restarted.cursor).toBe(1);
    expect(restarted.phase).toBe("live");
  });
  it("selects deterministically, preserves selection, and rejects stale directories", () => {
    const first = robotViewReducer(INITIAL_ROBOT_VIEW_STATE, {
      type: "snapshot",
      directory: directory(2, [robot("a", 1), robot("b", 1)]),
    });
    expect(first.selectedRobotId).toBe("a");
    const selected = robotViewReducer(first, { type: "select", robotId: "b" });
    const fresh = robotViewReducer(selected, {
      type: "snapshot",
      directory: directory(3, [robot("b", 2), robot("c", 1)]),
    });
    expect(selectedRobot(fresh)?.robotId).toBe("b");
    expect(robotViewReducer(fresh, {
      type: "snapshot",
      directory: directory(1, [robot("a", 9)]),
    })).toBe(fresh);
  });

  it("degrades explicitly when telemetry is absent", () => {
    const state = robotViewReducer(INITIAL_ROBOT_VIEW_STATE, {
      type: "snapshot",
      directory: directory(1, [], false),
    });
    expect(state.phase).toBe("unavailable");
    expect(state.error).toBeUndefined();
  });
});
