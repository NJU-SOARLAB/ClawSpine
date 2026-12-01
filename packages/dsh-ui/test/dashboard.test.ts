import type { ReactElement, ReactNode } from "react";
import { isValidElement } from "react";
import { describe, expect, it } from "vitest";
import {
  flattenBlackboard,
  cameraFrameStatus,
  cameraFrameProvenance,
  cameraPairStatus,
  renderRobotDashboard,
} from "../src/client/dashboard.js";
import type { RobotViewSnapshot } from "../src/types.js";

function unavailableLabels(node: ReactNode): string[] {
  const labels: string[] = [];
  const visit = (value: ReactNode): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isValidElement(value)) return;
    const element = value as ReactElement<Record<string, unknown>>;
    const label = element.props["data-unavailable"];
    if (typeof label === "string") labels.push(label);
    visit(element.props.children as ReactNode);
  };
  visit(node);
  return labels;
}

function emptyRobot(): RobotViewSnapshot {
  return {
    robotId: "g1-test",
    revision: 1,
    capturedAtMs: 10,
    observedAtMs: 20,
    synchronized: false,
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

function elementsNamed(node: ReactNode, name: string): ReactElement[] {
  const found: ReactElement[] = [];
  const visit = (value: ReactNode): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isValidElement(value)) return;
    const element = value as ReactElement<Record<string, unknown>>;
    const type: unknown = element.type;
    if (typeof type === "function" && type.name === name) found.push(element);
    visit(element.props.children as ReactNode);
  };
  visit(node);
  return found;
}

function elementsWith(node: ReactNode, attribute: string): ReactElement<Record<string, unknown>>[] {
  const found: ReactElement<Record<string, unknown>>[] = [];
  const visit = (value: ReactNode): void => {
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if (!isValidElement(value)) return;
    const element = value as ReactElement<Record<string, unknown>>;
    if (element.props[attribute] !== undefined) found.push(element);
    visit(element.props.children as ReactNode);
  };
  visit(node);
  return found;
}

describe("native Robot Dashboard presentation", () => {
  it("never calls absent, untimed, or stale camera frames LIVE", () => {
    const robot = emptyRobot();
    expect(cameraFrameStatus(robot, "rgb", 5_000)).toBe("no-frame");
    const visible = {
      ...robot, synchronized: true,
      availability: { ...robot.availability, media: true },
      media: [{ kind: "rgb" as const, url: "/camera", mediaType: "image/png", capturedAtMs: 4_500 }],
    };
    expect(cameraFrameStatus(visible, "rgb", 5_000)).toBe("live");
    expect(cameraFrameStatus(visible, "rgb", 7_000)).toBe("stale");
    expect(cameraFrameStatus(visible, "rgb", 1_000)).toBe("resync");
    expect(cameraFrameStatus({ ...visible, synchronized: false }, "rgb", 5_000)).toBe("resync");
    expect(cameraFrameStatus({ ...visible, media: [{ kind: "rgb", url: "/camera", mediaType: "image/png" }] }, "rgb", 5_000)).toBe("frame");
  });

  it("places real first- and third-person camera frames together without relabelling kinematics", () => {
    const robot = emptyRobot();
    const arena = { ...robot, synchronized: true,
      availability: { ...robot.availability, media: true, joints: true },
      joints: Array.from({ length: 43 }, (_, index) => ({ name: `joint_${index}`, position: 0 })),
      media: [
        { kind: "rgb" as const, url: "/head", mediaType: "image/png", capturedAtMs: 8000,
          simTimeS: 1.2, episodeId: "episode-1", sequence: 60, cameraId: "head" },
        { kind: "third-person" as const, url: "/third", mediaType: "image/png", capturedAtMs: 8000,
          simTimeS: 1.2, episodeId: "episode-1", sequence: 60, cameraId: "observer" },
      ],
    };
    const rendered = renderRobotDashboard(arena);
    const grid = elementsWith(rendered, "data-clawspine-media-grid")[0]!;
    expect(grid.props["data-clawspine-media-grid"]).toBe("arena");
    const images = elementsWith(grid, "data-clawspine-camera-image");
    expect(images.map((image) => image.props.src)).toEqual(["/head", "/third"]);
    expect(images.map((image) => image.props["data-clawspine-frame-episode"])).toEqual(["episode-1", "episode-1"]);
    expect(elementsNamed(grid, "Robot3DTile")).toHaveLength(0);
    expect(elementsNamed(rendered, "Robot3DTile")).toHaveLength(1);
    expect(cameraPairStatus(arena)).toBe("synchronized");
    expect(cameraPairStatus({ ...arena, media: [arena.media[0]!, { ...arena.media[1]!, sequence: 59 }] })).toBe("mismatch");
    expect(cameraPairStatus({ ...arena, media: [arena.media[0]!, { kind: "third-person", url: "/third", mediaType: "image/png" }] })).toBe("unverified");
    expect(cameraPairStatus(robot)).toBe("unavailable");
    expect(cameraFrameProvenance(arena.media[0]!)).toContain("sim 1.200 s · frame 60 · head");
    expect(cameraFrameProvenance({ kind: "rgb", url: "/head", mediaType: "image/png" })).toContain("capture time unreported");
    expect(cameraFrameProvenance({ kind: "depth", url: "/depth", mediaType: "image/png",
      depthRangeM: { near: .25, far: 1.8, method: "sampled-positive-finite-p02-p98" } })).toContain("auto display 0.25–1.80 m · near white / far black");
  });
  it("mounts the live 3D robot tile instead of a synthesized 2D posture", () => {
    const tiles = elementsNamed(renderRobotDashboard(emptyRobot()), "Robot3DTile");

    expect(tiles).toHaveLength(1);
    expect(tiles[0]?.props).toMatchObject({ suspended: false });
    expect(tiles[0]?.props).not.toHaveProperty("onExpand");
  });

  it("shows depth and measured geometry without an unopened diagnostics panel and honors showDepth", () => {
    const visible = renderRobotDashboard(emptyRobot(), { arenaCameras: true });
    const grid = elementsWith(visible, "data-clawspine-depth-geometry-grid")[0]!;
    expect(elementsWith(grid, "data-clawspine-camera-tile").map((entry) => entry.props["data-clawspine-camera-tile"])).toEqual(["depth"]);
    expect(elementsNamed(grid, "Robot3DTile")).toHaveLength(1);
    const hidden = renderRobotDashboard(emptyRobot(), { arenaCameras: true, showDepth: false });
    expect(elementsWith(hidden, "data-clawspine-camera-tile").some((entry) => entry.props["data-clawspine-camera-tile"] === "depth")).toBe(false);
    expect(elementsNamed(hidden, "Robot3DTile")).toHaveLength(1);
  });

  it("forwards the fullscreen affordance and suspends the tile scene while it is open", () => {
    const expand = (): void => undefined;
    const tile = elementsNamed(
      renderRobotDashboard(emptyRobot(), { onExpandRobotView: expand, robotViewExpanded: true }),
      "Robot3DTile",
    )[0];

    expect(tile?.props).toMatchObject({ onExpand: expand, suspended: true });
  });

  it("flattens blackboard objects without expanding arrays or exceeding the UI bound", () => {
    const entries = flattenBlackboard({
      imu: { roll: 0.1, healthy: true },
      route: [1, 2, 3],
      status: "active",
    }, 3);

    expect(entries).toEqual([
      { key: "imu.roll", value: 0.1 },
      { key: "imu.healthy", value: true },
      { key: "route", value: [1, 2, 3] },
    ]);
    expect(Object.isFrozen(entries)).toBe(true);
  });

  it("renders explicit unavailable states and never invents absent telemetry", () => {
    const labels = unavailableLabels(renderRobotDashboard(emptyRobot()));

    expect(labels).toEqual(expect.arrayContaining([
      "RGB Camera · Front",
      "Depth · Front",
      "Safety state",
      "Pose",
      "ROS topic health",
      "Resource locks",
      "Mission state",
      "HR state",
      "Invocation state",
      "Blackboard",
    ]));
  });
});
