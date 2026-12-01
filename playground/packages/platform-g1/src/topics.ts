import type {
  BatteryStateMessage,
  ByteMultiArrayMessage,
  CameraInfoMessage,
  ImageMessage,
  ImuMessage,
  JointStateMessage,
  OdometryMessage,
  RosQosProfile,
  RosTopic,
  TwistMessage,
} from "./ros-port.js";

export const SENSOR_QOS: RosQosProfile = Object.freeze({
  reliability: "best_effort",
  durability: "volatile",
  history: "keep_last",
  depth: 10,
});

export const COMMAND_QOS: RosQosProfile = Object.freeze({
  reliability: "reliable",
  durability: "volatile",
  history: "keep_last",
  depth: 10,
});

function topic<T>(name: string, type: string, qos: RosQosProfile): RosTopic<T> {
  return Object.freeze({ name, type, qos });
}

export const G1_TOPICS = Object.freeze({
  jointStates: topic<JointStateMessage>(
    "/g1/joint_states",
    "sensor_msgs/msg/JointState",
    SENSOR_QOS,
  ),
  imu: topic<ImuMessage>("/g1/imu", "sensor_msgs/msg/Imu", SENSOR_QOS),
  battery: topic<BatteryStateMessage>(
    "/g1/battery",
    "sensor_msgs/msg/BatteryState",
    SENSOR_QOS,
  ),
  rgbImage: topic<ImageMessage>(
    "/odin1/image_undistort/image_raw",
    "sensor_msgs/msg/Image",
    SENSOR_QOS,
  ),
  depthImage: topic<ImageMessage>(
    "/odin1/depth_img_competetion/image_raw",
    "sensor_msgs/msg/Image",
    SENSOR_QOS,
  ),
  cameraInfo: topic<CameraInfoMessage>(
    "/odin1/image_undistort/camera_info",
    "sensor_msgs/msg/CameraInfo",
    SENSOR_QOS,
  ),
  odometry: topic<OdometryMessage>(
    "/odin1/odometry",
    "nav_msgs/msg/Odometry",
    SENSOR_QOS,
  ),
  commandVelocity: topic<TwistMessage>(
    "/g1/cmd_vel",
    "geometry_msgs/msg/Twist",
    COMMAND_QOS,
  ),
  jointCommand: topic<JointStateMessage>(
    "/g1/joint_cmd",
    "sensor_msgs/msg/JointState",
    COMMAND_QOS,
  ),
  /**
   * NVIDIA GEAR SONIC whole-body controller input. The topic name and message
   * type are fixed by `gear_sonic_deploy`'s ROS 2 input handler, which parses a
   * msgpack `ControlGoalMsg` out of the byte payload.
   */
  sonicControlGoal: topic<ByteMultiArrayMessage>(
    "ControlPolicy/upper_body_pose",
    "std_msgs/msg/ByteMultiArray",
    COMMAND_QOS,
  ),
});

export const G1_SENSOR_TOPICS = Object.freeze([
  G1_TOPICS.jointStates,
  G1_TOPICS.imu,
  G1_TOPICS.battery,
  G1_TOPICS.rgbImage,
  G1_TOPICS.depthImage,
  G1_TOPICS.cameraInfo,
  G1_TOPICS.odometry,
]);
