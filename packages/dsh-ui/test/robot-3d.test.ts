import { describe, expect, it } from "vitest";
import { describeRobotViewProvenance } from "../src/client/robot-3d.js";
import type { RobotSceneStats } from "../src/client/robot-scene.js";
import type { RobotViewSnapshot } from "../src/types.js";

function stats(overrides: Partial<RobotSceneStats> = {}): RobotSceneStats {
  return {
    modelStatus: "ready",
    meshesLoaded: 64,
    meshesFailed: 0,
    meshesTotal: 64,
    jointsMatched: 23,
    jointsReported: 29,
    modelJoints: 38,
    points: 0,
    anchors: 0,
    poseApplied: false,
    orientationApplied: false,
    ...overrides,
  };
}

function robot(overrides: Partial<RobotViewSnapshot> = {}): RobotViewSnapshot {
  return {
    robotId: "g1-test",
    revision: 4,
    capturedAtMs: 10,
    observedAtMs: 11,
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
    ...overrides,
  };
}

describe("3D Robot View provenance", () => {
  it("states that joints and pose are unreported instead of implying a measured pose", () => {
    expect(describeRobotViewProvenance(robot(), stats())).toBe(
      "no joint telemetry · pose unreported",
    );
  });

  it("reports driven joint coverage rather than the reported joint count", () => {
    const summary = describeRobotViewProvenance(
      robot({
        joints: [{ name: "left_knee", position: 0.4 }],
        availability: { ...robot().availability, joints: true },
      }),
      stats({ jointsMatched: 1, jointsReported: 1, poseApplied: true, orientationApplied: true }),
    );

    expect(summary).toBe("1/1 joints driven · base pose from telemetry");
  });

  it("distinguishes a position-only pose from a full odometry orientation", () => {
    const summary = describeRobotViewProvenance(
      robot({ pose: { x: 1, y: 2 }, availability: { ...robot().availability, pose: true } }),
      stats({ poseApplied: true, orientationApplied: false }),
    );

    expect(summary).toContain("position only, orientation unreported");
  });

  it("counts uploaded points and anchors only once they exist", () => {
    const withGeometry = describeRobotViewProvenance(
      robot({
        pointCloud: {
          url: "/clawspine/media/token",
          mediaType: "application/vnd.clawspine.pointcloud",
          pointCount: 4_200,
          hasColor: true,
        },
        spatialAnchors: [{ id: "1", label: "table", x: 1, y: 0, z: 0.7 }],
      }),
      stats({ points: 4_200 }),
    );
    const pending = describeRobotViewProvenance(
      robot({
        pointCloud: {
          url: "/clawspine/media/token",
          mediaType: "application/vnd.clawspine.pointcloud",
          pointCount: 4_200,
          hasColor: true,
        },
      }),
      stats({ points: 0 }),
    );

    expect(withGeometry).toContain("4,200 points");
    expect(withGeometry).toContain("1 anchors");
    expect(pending).not.toContain("points");
  });
});
