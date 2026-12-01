import type {
  JsonObject,
  JsonSchema,
  JsonValue,
  ToolDescriptor,
  ToolExecutionContext,
  ToolHandler,
} from "@clawspine/core";
import type { G1SensorStore } from "./sensor-store.js";

type SensorReader = (args: JsonObject) => JsonValue;

class G1SensorTool implements ToolHandler {
  readonly descriptor: ToolDescriptor;
  readonly #reader: SensorReader;

  constructor(
    name: string,
    description: string,
    inputSchema: JsonSchema,
    reader: SensorReader,
  ) {
    this.descriptor = Object.freeze({
      name,
      description,
      inputSchema,
      outputSchema: { type: "object" },
      classification: "read",
      exclusiveResources: [],
      preemptible: true,
      deadlineMs: 2_000,
      isConcurrencySafe: true,
    });
    this.#reader = reader;
  }

  async execute(args: JsonObject, context: ToolExecutionContext): Promise<JsonValue> {
    context.signal.throwIfAborted();
    const output = this.#reader(args);
    context.signal.throwIfAborted();
    return output;
  }
}

export function createG1SensorTools(store: G1SensorStore): readonly ToolHandler[] {
  return Object.freeze([
    new G1SensorTool(
      "get_joint_states",
      "Read the latest 29-DOF Unitree G1 joint positions, velocities and efforts.",
      {
        type: "object",
        properties: {
          joints: { type: "array", items: { type: "string" }, default: [] },
        },
        additionalProperties: false,
      },
      (args) => store.jointStates(stringArray(args.joints, "joints")),
    ),
    new G1SensorTool(
      "get_imu",
      "Read the latest G1 orientation, angular velocity and linear acceleration.",
      emptyInputSchema(),
      () => store.imu(),
    ),
    new G1SensorTool(
      "get_battery",
      "Read the latest G1 battery percentage, voltage and current.",
      emptyInputSchema(),
      () => store.battery(),
    ),
    new G1SensorTool(
      "get_pose",
      "Read the latest world-frame G1 odometry pose.",
      emptyInputSchema(),
      () => store.pose(),
    ),
    new G1SensorTool(
      "get_camera_rgb",
      "Read the latest RGB ROS image payload and framework-neutral attachment metadata.",
      emptyInputSchema(),
      () => store.rgbImage(),
    ),
    new G1SensorTool(
      "get_camera_depth",
      "Read the latest validated depth frame, metric statistics and inverse-depth mapping.",
      emptyInputSchema(),
      () => store.depthImage(),
    ),
    new G1SensorTool(
      "get_camera_info",
      "Read the latest Odin camera calibration matrices.",
      emptyInputSchema(),
      () => store.cameraInfo(),
    ),
  ]);
}

function emptyInputSchema(): JsonSchema {
  return { type: "object", properties: {}, additionalProperties: false };
}

function stringArray(value: JsonValue | undefined, field: string): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  return value as string[];
}
