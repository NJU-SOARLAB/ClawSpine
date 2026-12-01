import type { RobotProfile, RosTopicDescriptor } from "@clawspine/core";
import { G1_TOPICS } from "./topics.js";

const ROS_TOPICS: readonly RosTopicDescriptor[] = Object.freeze([
  descriptor(G1_TOPICS.jointStates, "subscribe"),
  descriptor(G1_TOPICS.imu, "subscribe"),
  descriptor(G1_TOPICS.battery, "subscribe"),
  descriptor(G1_TOPICS.rgbImage, "subscribe"),
  descriptor(G1_TOPICS.depthImage, "subscribe"),
  descriptor(G1_TOPICS.cameraInfo, "subscribe"),
  descriptor(G1_TOPICS.odometry, "subscribe"),
  descriptor(G1_TOPICS.commandVelocity, "publish"),
  descriptor(G1_TOPICS.jointCommand, "publish"),
]);

export const G1_ROBOT_PROFILE: RobotProfile = Object.freeze({
  robotId: "g1-unit-01",
  identity: {
    id: "soar-1",
    name: "SOAR-1",
    vendor: "Unitree",
    model: "G1",
    form: "humanoid",
    height_m: 1.27,
    weight_kg: 35,
    degrees_of_freedom: 29,
    platform_plugin: "@clawspine/platform-g1",
  },
  rosTopics: ROS_TOPICS,
  resources: ["chassis", "left_arm", "right_arm", "waist"],
  sensors: ["joint_state", "imu", "bms", "camera_rgb", "camera_depth", "odometry"],
  actuators: ["29dof_motors"],
  hardConstraints: [
    "linear speed is clamped to 1.5 m/s",
    "angular speed is clamped to 1.5 rad/s",
    "exactly one actuator publisher authority may exist",
    "production actuator commands require an out-of-process 1000ms watchdog lease",
  ],
  topicFreshness: {
    [G1_TOPICS.jointStates.name]: 250,
    [G1_TOPICS.imu.name]: 250,
    [G1_TOPICS.battery.name]: 5_000,
    [G1_TOPICS.rgbImage.name]: 1_000,
    [G1_TOPICS.depthImage.name]: 1_000,
    [G1_TOPICS.cameraInfo.name]: 10_000,
    [G1_TOPICS.odometry.name]: 250,
  },
});

function descriptor(
  topic: { readonly name: string; readonly type: string },
  direction: RosTopicDescriptor["direction"],
): RosTopicDescriptor {
  return { name: topic.name, messageType: topic.type, direction };
}
