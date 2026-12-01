import { G1_ROBOT_PROFILE } from "./profile.js";
import type { G1SensorKind, G1SensorStore } from "./sensor-store.js";
import { G1_TOPICS } from "./topics.js";

export type G1TopicHealthStatus = "fresh" | "stale" | "missing";

export interface G1TopicHealthEntry {
  readonly topic: string;
  readonly messageType: string;
  readonly sensor: G1SensorKind;
  readonly status: G1TopicHealthStatus;
  readonly maxAgeMs: number;
  readonly lastReceivedAtMs: number | null;
  readonly ageMs: number | null;
}

export interface G1TopicHealthSnapshot {
  readonly robotId: string;
  readonly checkedAtMs: number;
  readonly healthy: boolean;
  readonly topics: readonly G1TopicHealthEntry[];
  readonly missingTopics: readonly string[];
  readonly staleTopics: readonly string[];
}

interface SensorTopicBinding {
  readonly sensor: G1SensorKind;
  readonly topic: { readonly name: string; readonly type: string };
}

const SENSOR_TOPIC_BINDINGS: readonly SensorTopicBinding[] = Object.freeze([
  { sensor: "joint_states", topic: G1_TOPICS.jointStates },
  { sensor: "imu", topic: G1_TOPICS.imu },
  { sensor: "battery", topic: G1_TOPICS.battery },
  { sensor: "rgb_image", topic: G1_TOPICS.rgbImage },
  { sensor: "depth_image", topic: G1_TOPICS.depthImage },
  { sensor: "camera_info", topic: G1_TOPICS.cameraInfo },
  { sensor: "odometry", topic: G1_TOPICS.odometry },
]);

/**
 * Snapshot all configured freshness contracts. Thresholds have one source of
 * truth: G1_ROBOT_PROFILE.topicFreshness.
 */
export function createG1TopicHealthSnapshot(store: G1SensorStore): G1TopicHealthSnapshot {
  const checkedAtMs = store.nowMs();
  const topics: G1TopicHealthEntry[] = [];
  const missingTopics: string[] = [];
  const staleTopics: string[] = [];

  for (const [topicName, maxAgeMs] of Object.entries(G1_ROBOT_PROFILE.topicFreshness)) {
    if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) {
      throw new RangeError(`Invalid freshness limit ${maxAgeMs} for G1 topic '${topicName}'`);
    }
    const binding = SENSOR_TOPIC_BINDINGS.find(({ topic }) => topic.name === topicName);
    if (binding === undefined) {
      throw new Error(`No G1 sensor-store binding exists for freshness topic '${topicName}'`);
    }
    const lastReceivedAtMs = store.receivedAtMs(binding.sensor);
    const ageMs = lastReceivedAtMs === undefined
      ? null
      : Math.max(0, checkedAtMs - lastReceivedAtMs);
    const status: G1TopicHealthStatus = ageMs === null
      ? "missing"
      : ageMs > maxAgeMs ? "stale" : "fresh";
    if (status === "missing") missingTopics.push(topicName);
    if (status === "stale") staleTopics.push(topicName);
    topics.push(Object.freeze({
      topic: topicName,
      messageType: binding.topic.type,
      sensor: binding.sensor,
      status,
      maxAgeMs,
      lastReceivedAtMs: lastReceivedAtMs ?? null,
      ageMs,
    }));
  }

  return Object.freeze({
    robotId: G1_ROBOT_PROFILE.robotId,
    checkedAtMs,
    healthy: missingTopics.length === 0 && staleTopics.length === 0,
    topics: Object.freeze(topics),
    missingTopics: Object.freeze(missingTopics),
    staleTopics: Object.freeze(staleTopics),
  });
}
