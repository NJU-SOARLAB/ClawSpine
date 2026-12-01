import { stableAgentSessionId } from "@clawspine/dsh-runtime";
import { MANIPULATION_RECEIPT_PROTOCOL, type ManipulationComplete, type ManipulationExecutionReceipt } from "../src/index.js";

export function completion(runId = "test-manipulation-run"): ManipulationComplete {
  return {
    runId, robotId: "test-g1", status: "completed", objectId: "test-apple", sourceId: "test-table", destinationId: "test-tray",
    state: { objectPose: { frame: "test-world", position: { x: 1, y: 2, z: 0.7 },
      orientation: { x: 0, y: 0, z: 0, w: 1 } }, grasp: "released", placement: "at_destination", robotMotion: "stopped" },
    policy: { provider: "offline-unit-fixture", model: "fake-VLA-unit-only", checkpointSha256: "a".repeat(64),
      controller: "fake-Core-tool", embodiment: "test-g1-body29-hand14", executionMode: "test" },
    evidenceRef: "unit-evidence-1", episodeId: "unit-episode-1", physicalInvocationId: "unit-physical-call-1",
    reason: "Unit fixture only; no real model or simulator was used.",
  };
}

export function executionReceipt(value = completion()): ManipulationExecutionReceipt {
  const { reason: _reason, ...fields } = value;
  return { ...fields, protocol: MANIPULATION_RECEIPT_PROTOCOL,
    sourceSessionId: stableAgentSessionId(value.robotId, "hr-manipulation"), completedAtMs: Date.now(),
    verification: { graspObserved: true, placementObserved: true, releaseObserved: true, robotStopped: true, resourcesReleased: true } };
}

export function blocked(runId = "test-blocked-run"): ManipulationComplete {
  return { runId, robotId: "test-g1", status: "blocked", objectId: null, sourceId: null, destinationId: null,
    state: { objectPose: null, grasp: "unknown", placement: "unknown", robotMotion: "unknown" },
    policy: null, evidenceRef: null, episodeId: null, physicalInvocationId: null, reason: "Backend unavailable; no execution attempted." };
}
