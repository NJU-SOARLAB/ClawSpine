import type {
  Invocation,
  JsonObject,
  PriorityTier,
  ToolClassification,
  ToolDescriptor,
} from "../src/index.js";

export function invocation(
  commandId: string,
  toolName = "move",
  priorityTier: PriorityTier = "mission",
  args: JsonObject = {},
): Invocation {
  return {
    commandId,
    runId: `run-${commandId}`,
    robotId: "robot-1",
    principal: {
      id: "principal-1",
      kind: "service",
      roles: ["robot-operator"],
    },
    toolName,
    args,
    deadlineMs: Date.now() + 60_000,
    sourceAgentId: "agent-1",
    sourceSessionId: "session-1",
    priorityTier,
  };
}

export function descriptor(
  overrides: Partial<ToolDescriptor> = {},
): ToolDescriptor {
  return {
    name: "move",
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    classification: "actuate" satisfies ToolClassification,
    exclusiveResources: ["base"],
    preemptible: true,
    deadlineMs: 0,
    isConcurrencySafe: true,
    ...overrides,
  };
}
