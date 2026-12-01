import type {
  JsonObject,
  ToolClassification,
  ToolDescriptor,
} from "@clawspine/core";

export const G1_DSH_TOOL_ROUTES = Object.freeze({
  read_safety_sensors: Object.freeze({
    physicalTools: Object.freeze(["get_imu", "get_joint_states", "get_pose"]),
    passArguments: false,
    description: "Read current G1 IMU, joint and pose safety evidence through Core.",
  }),
  emergency_stop: Object.freeze({
    physicalTools: Object.freeze(["zero_and_stand"]),
    passArguments: false,
    description: "Request the deterministic G1 zero-and-stand emergency handler through Core.",
  }),
  idle_robot: Object.freeze({
    physicalTools: Object.freeze(["zero_and_stand"]),
    passArguments: false,
    description: "Keep the G1 at zero velocity in its standing posture through Core.",
  }),
  read_health_metrics: Object.freeze({
    physicalTools: Object.freeze(["get_battery", "get_imu", "get_joint_states"]),
    passArguments: false,
    description: "Read current G1 battery, IMU and joint health evidence through Core.",
  }),
  read_camera: Object.freeze({
    physicalTools: Object.freeze(["get_camera_rgb"]),
    passArguments: false,
    description: "Read the latest G1 RGB frame as a durable Harness image attachment.",
  }),
  read_depth: Object.freeze({
    physicalTools: Object.freeze(["get_camera_depth"]),
    passArguments: false,
    description: "Read G1 metric depth statistics and a durable visualization attachment.",
  }),
  read_pose: Object.freeze({
    physicalTools: Object.freeze(["get_pose"]),
    passArguments: false,
    description: "Read current G1 world-frame pose through Core.",
  }),
  walk: Object.freeze({
    physicalTools: Object.freeze(["walk_to"]),
    passArguments: true,
    description: "Walk by a relative body-frame displacement through Core arbitration.",
  }),
  turn: Object.freeze({
    physicalTools: Object.freeze(["turn_to"]),
    passArguments: true,
    description: "Turn to a relative or absolute angle through Core arbitration.",
  }),
} as const);

export type G1DshToolName = keyof typeof G1_DSH_TOOL_ROUTES;

export interface ResolvedG1DshRoute {
  readonly name: G1DshToolName;
  readonly physicalTools: readonly string[];
  readonly passArguments: boolean;
  readonly description: string;
  readonly parameters: JsonObject;
  readonly classification: ToolClassification;
  readonly exclusiveResources: readonly string[];
  /** Explicit Harness overlap policy; omission is forbidden at this boundary. */
  readonly isConcurrencySafe: boolean;
}

export function isG1DshToolName(value: string): value is G1DshToolName {
  return Object.hasOwn(G1_DSH_TOOL_ROUTES, value);
}

export function resolveRoutes(
  descriptors: ReadonlyMap<string, ToolDescriptor>,
): readonly ResolvedG1DshRoute[] {
  return Object.freeze(Object.entries(G1_DSH_TOOL_ROUTES).map(([name, route]) => {
    const physical = route.physicalTools.map((toolName) => {
      const descriptor = descriptors.get(toolName);
      if (descriptor === undefined) {
        throw new Error(`G1 route ${name} requires missing Core tool '${toolName}'`);
      }
      return descriptor;
    });
    const parameters = route.passArguments
      ? physical[0]!.inputSchema as JsonObject
      : { type: "object", properties: {}, additionalProperties: false };
    const allRead = physical.every((descriptor) => descriptor.classification === "read");
    const classification: ToolClassification = allRead
      ? "read"
      : name === "emergency_stop"
        ? "emergency"
        : name === "idle_robot"
          ? "idle"
          : "actuate";
    return Object.freeze({
      name: name as G1DshToolName,
      physicalTools: route.physicalTools,
      passArguments: route.passArguments,
      description: route.description,
      parameters: structuredClone(parameters),
      classification,
      exclusiveResources: Object.freeze([...new Set(
        physical.flatMap((descriptor) => descriptor.exclusiveResources),
      )]),
      isConcurrencySafe: physical.every((descriptor) =>
        descriptor.classification === "read" && descriptor.isConcurrencySafe),
    });
  }));
}

export function physicalAllowlist(semanticTools: readonly string[]): readonly string[] {
  const names = new Set<string>();
  for (const semanticName of semanticTools) {
    if (semanticName === "*") {
      names.add("*");
      continue;
    }
    if (!isG1DshToolName(semanticName)) {
      throw new TypeError(`Unknown G1 Agent-facing tool '${semanticName}'`);
    }
    for (const name of G1_DSH_TOOL_ROUTES[semanticName].physicalTools) names.add(name);
  }
  return Object.freeze([...names]);
}
