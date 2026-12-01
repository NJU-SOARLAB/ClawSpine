import { describe, expect, it, vi } from "vitest";
import type { Agent, Context, ToolDefinition } from "../src/compat/index.js";
import {
  DshToolCapabilityRegistry,
  type DshToolCapabilityDescriptor,
} from "../src/tool-capabilities.js";

function definition(name: string): ToolDefinition {
  return { name } as ToolDefinition;
}

function descriptor(
  name: string,
  classification: DshToolCapabilityDescriptor["classification"] = "read",
  exclusiveResources: readonly string[] = [],
): DshToolCapabilityDescriptor {
  return { name, classification, exclusiveResources };
}

function visible(definition: ToolDefinition): {
  readonly tools: Context["tools"];
  readonly agent: Agent;
} {
  return {
    tools: { get: vi.fn(() => definition) } as unknown as Context["tools"],
    agent: { id: "agent" } as Agent,
  };
}

describe("DshToolCapabilityRegistry", () => {
  it("admits only the exact provider-registered read definition with no resources", () => {
    const registry = new DshToolCapabilityRegistry();
    const read = definition("read_pose");
    const disposeDefinition = vi.fn();
    const registerDefinition = vi.fn(() => disposeDefinition);
    const dispose = registry.register(
      read,
      descriptor("read_pose"),
      registerDefinition,
    );
    const scope = visible(read);

    expect(() => registry.assertAdvisoryTools(
      scope.tools,
      scope.agent,
      ["read_pose"],
      "navigation",
    )).not.toThrow();
    expect(registerDefinition).toHaveBeenCalledWith(read);

    dispose();
    dispose();
    expect(disposeDefinition).toHaveBeenCalledOnce();
    expect(() => registry.assertAdvisoryTools(
      scope.tools,
      scope.agent,
      ["read_pose"],
      "navigation",
    )).toThrow(/lacks provider-owned capability metadata/);
  });

  it("rejects raw external registrations and unregistered scoped shadows", () => {
    const registry = new DshToolCapabilityRegistry();
    const registered = definition("read_pose");
    registry.register(registered, descriptor("read_pose"), () => () => undefined);

    const rawExternal = visible(definition("read_pose"));
    expect(() => registry.assertAdvisoryTools(
      rawExternal.tools,
      rawExternal.agent,
      ["read_pose"],
      "navigation",
    )).toThrow(/lacks provider-owned capability metadata/);
  });

  it.each([
    ["walk", "actuate", []],
    ["update_mission_state", "actuate", ["mission-store"]],
    ["emergency_stop", "emergency", ["actuators"]],
    ["invoke_hr_navigation", "actuate", []],
    ["mission_commit", "actuate", []],
    ["misclassified_read", "read", ["camera"]],
  ] as const)("fails closed for unsafe advisory capability %s", (
    name,
    classification,
    resources,
  ) => {
    const registry = new DshToolCapabilityRegistry();
    const tool = definition(name);
    registry.register(tool, descriptor(name, classification, resources), () => () => undefined);
    const scope = visible(tool);
    expect(() => registry.assertAdvisoryTools(
      scope.tools,
      scope.agent,
      [name],
      "misconfigured-agent",
    )).toThrow(/classification read with no exclusive resources/);
  });

  it("rolls no capability when the DSH definition registration itself fails", () => {
    const registry = new DshToolCapabilityRegistry();
    const tool = definition("read_pose");
    expect(() => registry.register(tool, descriptor("read_pose"), () => {
      throw new Error("duplicate DSH tool");
    })).toThrow("duplicate DSH tool");
    const scope = visible(tool);
    expect(() => registry.assertAdvisoryTools(
      scope.tools,
      scope.agent,
      ["read_pose"],
      "navigation",
    )).toThrow(/lacks provider-owned capability metadata/);
  });
});
