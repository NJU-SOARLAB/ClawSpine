import { describe, expect, it } from "vitest";
import { isSafeMediaUrl, normalizeTelemetrySnapshot } from "../src/normalize.js";

describe("Robot View telemetry normalization", () => {
  it("preserves calibrated per-exposure optical pose and K without inventing missing calibration", () => {
    const intrinsics = { fx: 520, fy: 520, cx: 320, cy: 240, width: 640, height: 480 };
    const cameraPose = { frame: "world", position: { x: 2, y: 3, z: 1 }, orientation: { x: -.5, y: .5, z: -.5, w: .5 }, convention: "ros-optical" };
    const input = { robotId: "g1", revision: 1, capturedAtMs: 1, observedAtMs: 1, synchronized: true,
      state: { pointCloud: { url: "/cloud", mediaType: "application/vnd.clawspine.pointcloud", pointCount: 2, hasColor: true, frame: "world", intrinsics, cameraPose } } };
    expect(normalizeTelemetrySnapshot(input).pointCloud).toMatchObject({ intrinsics, cameraPose });
    input.state.pointCloud.intrinsics.fx = NaN;
    input.state.pointCloud.cameraPose.orientation.w = NaN;
    const rejected = normalizeTelemetrySnapshot(input).pointCloud;
    expect(rejected?.intrinsics).toBeUndefined();
    expect(rejected?.cameraPose).toBeUndefined();
  });
  it("preserves measured depth display ranges without admitting invalid bounds or RGB range claims", () => {
    const normalized = normalizeTelemetrySnapshot({ robotId: "g1", revision: 1, capturedAtMs: 1, observedAtMs: 1, synchronized: true,
      state: { media: [
        { kind: "depth", url: "/depth", depthRangeM: { near: .2, far: 1.3, method: "sampled-positive-finite-p02-p98", sampleCount: 2048 } },
        { kind: "depth", url: "/bad", depthRangeM: { near: 2, far: 1 } },
        { kind: "rgb", url: "/rgb", depthRangeM: { near: .2, far: 1 } },
      ] } });
    expect(normalized.media[0]?.depthRangeM).toEqual({ near: .2, far: 1.3, method: "sampled-positive-finite-p02-p98" });
    expect(normalized.media[1]?.depthRangeM).toBeUndefined();
    expect(normalized.media[2]?.depthRangeM).toBeUndefined();
  });
  it("projects every Robot View surface and drops inline media", () => {
    const result = normalizeTelemetrySnapshot({
      robotId: "g1-01",
      revision: 7,
      capturedAtMs: 1_000,
      observedAtMs: 1_010,
      synchronized: true,
      state: {
        media: {
          rgb: { url: "/media/g1/rgb/latest", mediaType: "image/jpeg" },
          depth: { url: "data:image/png;base64,AAAA", mediaType: "image/png" },
        },
        joints: { knee: { position: 0.4, velocity: 0.1 }, hip: -0.2 },
        pose: { frame: "map", x: 1, y: 2, z: 0.3, yaw: 0.4 },
        ros_topics: {
          "/camera/rgb": { status: "healthy", age_ms: 8, rate_hz: 30 },
        },
        blackboard: { mission: { goal: "dock" } },
        resource_locks: { base: { holder_command_id: "cmd-1", priority_tier: "mission" } },
        safety: {
          state: "ACTIVE",
          reason: "all checks current",
          intentKernelStatus: "unimplemented",
          hrHeartbeatAgeMs: 120,
          hrLivenessTimeoutMs: 1_000,
          hrProbeInFlight: true,
          bootSafetyCanaryCompleted: true,
        },
        agents: {
          "mission-agent": { status: "running", run_id: "run-mission" },
          "hr-navigation": { status: "idle" },
        },
        invocations: {
          current: { command_id: "cmd-1", run_id: "run-1", tool_name: "walk", status: "running" },
          history: [{ command_id: "cmd-0", run_id: "run-0", status: "succeeded" }],
        },
      },
      lastProgress: {
        commandId: "cmd-1",
        runId: "run-1",
        sequence: 2,
        timestampMs: 1_011,
        progress: 0.5,
      },
    });

    expect(result.media).toEqual([
      expect.objectContaining({ kind: "rgb", url: "/media/g1/rgb/latest" }),
    ]);
    expect(result.joints.map((joint) => joint.name)).toEqual(["hip", "knee"]);
    expect(result.pose).toMatchObject({ frame: "map", x: 1, y: 2, z: 0.3, yaw: 0.4 });
    expect(result.rosTopics[0]).toMatchObject({ name: "/camera/rgb", status: "healthy" });
    expect(result.blackboard).toEqual({ mission: { goal: "dock" } });
    expect(result.resourceLocks[0]).toMatchObject({ resource: "base", holderCommandId: "cmd-1" });
    expect(result.safety).toEqual({
      state: "ACTIVE",
      reason: "all checks current",
      intentKernelStatus: "unimplemented",
      hrHeartbeatAgeMs: 120,
      hrLivenessTimeoutMs: 1_000,
      hrProbeInFlight: true,
      bootSafetyCanaryCompleted: true,
    });
    expect(result.agents.map((agent) => agent.kind)).toEqual(["high-reflex", "mission"]);
    expect(result.currentInvocation).toMatchObject({ commandId: "cmd-1", toolName: "walk" });
    expect(result.invocationHistory).toHaveLength(1);
    expect(result.lastProgress).toMatchObject({ commandId: "cmd-1", progress: 0.5 });
  });

  it("accepts only fetchable HTTP(S) or root-relative media URLs", () => {
    expect(isSafeMediaUrl("https://robot.example/media/rgb")).toBe(true);
    expect(isSafeMediaUrl("/attachments/image/123")).toBe(true);
    expect(isSafeMediaUrl("data:image/png;base64,AAAA")).toBe(false);
    expect(isSafeMediaUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeMediaUrl("https://user:secret@robot.example/image")).toBe(false);
    expect(isSafeMediaUrl("/\\remote.example/image")).toBe(false);
    expect(isSafeMediaUrl("/\n/remote.example/image")).toBe(false);
  });

  it("preserves actual Arena camera provenance and all 43 measured joint names", () => {
    const result = normalizeTelemetrySnapshot({ robotId: "arena-g1", revision: 2,
      capturedAtMs: 9000, observedAtMs: 9001, synchronized: true,
      state: { media: [
        { kind: "rgb", url: "/clawspine/media/head", mediaType: "image/png", capturedAtMs: 8000,
          episodeId: "ep-1", sequence: 12, simTimeS: 0.24, cameraId: "robot_head_cam" },
        { kind: "third-person", url: "/clawspine/media/scene", mediaType: "image/png", capturedAtMs: 8000,
          episodeId: "ep-1", sequence: 12, simTimeS: 0.24, cameraId: "scene_cam" },
        { kind: "third-person", url: "https://remote.example/track.png" },
      ], joints: Object.fromEntries(Array.from({ length: 43 }, (_, index) => [`joint_${index}`, index * 0.01])),
      simulatorStreams: [{ name: "robot_head_cam", status: "healthy", ageMs: 20 }] },
    });
    expect(result.media).toHaveLength(2);
    expect(result.media[1]).toMatchObject({ kind: "third-person", capturedAtMs: 8000,
      episodeId: "ep-1", sequence: 12, simTimeS: 0.24, cameraId: "scene_cam" });
    expect(result.joints).toHaveLength(43);
    expect(result.joints.find((joint) => joint.name === "joint_42")?.position).toBe(0.42);
    expect(result.simulatorStreams).toEqual([{ name: "robot_head_cam", status: "healthy", ageMs: 20 }]);
    expect(result.rosTopics).toEqual([]);
    expect(result.availability.rosTopics).toBe(false);
  });

  it("never substitutes fresh telemetry time for missing or invalid frame capture time", () => {
    const result = normalizeTelemetrySnapshot({ robotId: "arena-g1", revision: 2,
      capturedAtMs: 9000, observedAtMs: 9001, synchronized: true,
      state: { media: [
        { kind: "rgb", url: "/head" },
        { kind: "third-person", url: "/scene", capturedAtMs: -1, simTimeS: -1, sequence: 1.5, cameraId: "x".repeat(257) },
      ] },
    });
    for (const frame of result.media) {
      expect(frame).not.toHaveProperty("capturedAtMs");
      expect(frame).not.toHaveProperty("simTimeS");
      expect(frame).not.toHaveProperty("sequence");
      expect(frame).not.toHaveProperty("cameraId");
    }
  });

  it("does not mislabel direct simulator health as ROS through the legacy topicHealth fallback", () => {
    const base = { robotId: "arena-g1", revision: 3, capturedAtMs: 1000, observedAtMs: 1001, synchronized: true };
    const streams = [{ name: "robot_head_cam", status: "healthy", ageMs: 3 }];
    const arena = normalizeTelemetrySnapshot({ ...base, state: { simulatorStreams: streams, topicHealth: streams } });
    expect(arena.simulatorStreams).toEqual(streams);
    expect(arena.rosTopics).toEqual([]);
    expect(arena.availability.rosTopics).toBe(false);
    const mixed = normalizeTelemetrySnapshot({ ...base, state: {
      simulatorStreams: streams, topicHealth: streams, rosTopics: [{ name: "/actual_dds_topic", status: "healthy" }],
    } });
    expect(mixed.rosTopics).toEqual([{ name: "/actual_dds_topic", status: "healthy" }]);
    expect(mixed.availability.rosTopics).toBe(true);
    const legacy = normalizeTelemetrySnapshot({ ...base, state: { topicHealth: [{ name: "/legacy_ros", status: "healthy" }] } });
    expect(legacy.rosTopics).toEqual([{ name: "/legacy_ros", status: "healthy" }]);
    expect(legacy.availability.rosTopics).toBe(true);
  });
});

describe("3D Robot View projections", () => {
  const base = {
    robotId: "g1-01",
    revision: 3,
    capturedAtMs: 5_000,
    observedAtMs: 5_010,
    synchronized: true,
  } as const;

  it("admits a same-origin model reference and rejects a remote or foreign one", () => {
    const local = normalizeTelemetrySnapshot({
      ...base,
      state: {
        model: {
          format: "urdf",
          url: "/clawspine/model/g1/g1.urdf",
          revision: "abc123",
          root_height_m: 0.793,
          up_axis: "z",
        },
      },
    });
    const remote = normalizeTelemetrySnapshot({
      ...base,
      state: { model: { format: "urdf", url: "https://cdn.example/g1.urdf" } },
    });
    const wrongFormat = normalizeTelemetrySnapshot({
      ...base,
      state: { model: { format: "usd", url: "/clawspine/model/g1/g1.usd" } },
    });

    expect(local.model).toEqual({
      format: "urdf",
      url: "/clawspine/model/g1/g1.urdf",
      revision: "abc123",
      rootHeightM: 0.793,
      upAxis: "z",
    });
    expect(local.availability.model).toBe(true);
    // A model document is fetched by the browser and parsed as robot truth, so
    // an origin the Host does not serve is never accepted.
    expect(remote.model).toBeUndefined();
    expect(remote.availability.model).toBe(false);
    expect(wrongFormat.model).toBeUndefined();
  });

  it("keeps the point cloud as an opaque reference with a declared exact size", () => {
    const projected = normalizeTelemetrySnapshot({
      ...base,
      state: {
        point_cloud: {
          url: "/clawspine/media/tok",
          media_type: "application/vnd.clawspine.pointcloud",
          point_count: 1_024,
          has_color: true,
          frame: "odom",
          stride: 2,
        },
      },
    });
    const unbounded = normalizeTelemetrySnapshot({
      ...base,
      state: {
        point_cloud: {
          url: "/clawspine/media/tok",
          media_type: "application/vnd.clawspine.pointcloud",
          point_count: 10_000_000,
        },
      },
    });
    const empty = normalizeTelemetrySnapshot({
      ...base,
      state: {
        point_cloud: {
          url: "/clawspine/media/tok",
          media_type: "application/vnd.clawspine.pointcloud",
          point_count: 0,
        },
      },
    });

    expect(projected.pointCloud).toEqual({
      url: "/clawspine/media/tok",
      mediaType: "application/vnd.clawspine.pointcloud",
      pointCount: 1_024,
      hasColor: true,
      capturedAtMs: 5_000,
      frame: "odom",
      stride: 2,
    });
    expect(unbounded.pointCloud).toBeUndefined();
    expect(empty.pointCloud).toBeUndefined();
  });

  it("projects spatial anchors from the blackboard shape the Python path publishes", () => {
    const result = normalizeTelemetrySnapshot({
      ...base,
      state: {
        blackboard: {
          _spatial: {
            objects: [
              {
                id: 7,
                label: "red cup#7",
                position: { x: 1.8, y: 0.5, z: 0.78 },
                category: "object",
                status: "active",
                timestamp: 1_700_000_000,
                snapshot_text: "**red cup** ceramic, on table surface",
              },
              { id: 8, label: "no position" },
              { id: 7, label: "duplicate id" },
            ],
          },
        },
      },
    });

    expect(result.availability.spatialAnchors).toBe(true);
    expect(result.spatialAnchors).toEqual([{
      id: "7",
      label: "red cup#7",
      x: 1.8,
      y: 0.5,
      z: 0.78,
      category: "object",
      status: "active",
      // Unix seconds are widened to the millisecond Robot View clock.
      observedAtMs: 1_700_000_000_000,
      summary: "**red cup** ceramic, on table surface",
    }]);
  });

  it("reports the three new surfaces as unavailable when nothing publishes them", () => {
    const result = normalizeTelemetrySnapshot({ ...base, state: {} });

    expect(result.model).toBeUndefined();
    expect(result.pointCloud).toBeUndefined();
    expect(result.spatialAnchors).toEqual([]);
    expect(result.availability.model).toBe(false);
    expect(result.availability.pointCloud).toBe(false);
    expect(result.availability.spatialAnchors).toBe(false);
  });
});
