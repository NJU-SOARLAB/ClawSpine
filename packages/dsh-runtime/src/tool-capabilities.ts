import type { ToolClassification, ToolDescriptor } from "@clawspine/core";
import type { Agent, Context, ToolDefinition } from "./compat/index.js";
import { ClawSpineDshError } from "./errors.js";
import { assertToolName } from "./json.js";

/**
 * Security facts supplied by the implementation which owns a DSH tool.
 *
 * Registration is intentionally atomic with `ctx.tools.register()`. An Agent
 * plugin cannot bless an already-registered tool by merely repeating its name.
 */
export type DshToolCapabilityDescriptor = Readonly<Pick<
  ToolDescriptor,
  "name" | "classification" | "exclusiveResources"
>>;

interface CapabilityRecord {
  readonly name: string;
  readonly classification: ToolClassification;
  readonly exclusiveResources: readonly string[];
}

export interface DshToolCapabilityPort {
  assertAdvisoryTools(
    tools: Context["tools"],
    agent: Agent | undefined,
    names: readonly string[],
    pluginId: string,
  ): void;
}

const CLASSIFICATIONS = new Set<ToolClassification>([
  "read",
  "actuate",
  "idle",
  "emergency",
]);

function normalizeCapability(
  definition: ToolDefinition,
  descriptor: DshToolCapabilityDescriptor,
): CapabilityRecord {
  try {
    assertToolName(definition.name, "DSH tool definition name");
    assertToolName(descriptor.name, "DSH tool capability name");
  } catch (error) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `invalid DSH tool capability: ${String(error)}`,
      { cause: error },
    );
  }
  if (definition.name !== descriptor.name) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `DSH tool capability ${JSON.stringify(descriptor.name)} does not match definition ${JSON.stringify(definition.name)}`,
    );
  }
  if (!CLASSIFICATIONS.has(descriptor.classification)) {
    throw new ClawSpineDshError(
      "INVALID_AGENT_PLUGIN",
      `DSH tool ${JSON.stringify(definition.name)} has invalid classification ${JSON.stringify(descriptor.classification)}`,
    );
  }
  const resources: string[] = [];
  const seen = new Set<string>();
  for (const resource of descriptor.exclusiveResources) {
    if (typeof resource !== "string" || resource.trim() === "") {
      throw new ClawSpineDshError(
        "INVALID_AGENT_PLUGIN",
        `DSH tool ${JSON.stringify(definition.name)} has an invalid exclusive resource`,
      );
    }
    if (!seen.has(resource)) {
      seen.add(resource);
      resources.push(resource);
    }
  }
  return Object.freeze({
    name: descriptor.name,
    classification: descriptor.classification,
    exclusiveResources: Object.freeze(resources),
  });
}

/** Exact-definition capability registry; names alone never confer authority. */
export class DshToolCapabilityRegistry implements DshToolCapabilityPort {
  readonly #records = new WeakMap<ToolDefinition, CapabilityRecord>();

  register(
    definition: ToolDefinition,
    descriptor: DshToolCapabilityDescriptor,
    registerDefinition: (definition: ToolDefinition) => () => void,
  ): () => void {
    const record = normalizeCapability(definition, descriptor);
    const disposeDefinition = registerDefinition(definition);
    let disposed = false;
    this.#records.set(definition, record);
    return () => {
      if (disposed) return;
      disposed = true;
      this.#records.delete(definition);
      disposeDefinition();
    };
  }

  assertAdvisoryTools(
    tools: Context["tools"],
    agent: Agent | undefined,
    names: readonly string[],
    pluginId: string,
  ): void {
    if (names.length === 0) return;
    if (agent === undefined) {
      throw new ClawSpineDshError(
        "INVALID_AGENT_PLUGIN",
        `agent plugin ${JSON.stringify(pluginId)} cannot validate advisory tools outside an Agent scope`,
      );
    }
    for (const name of names) {
      const definition = tools.get(name, agent);
      if (definition === undefined) {
        throw new ClawSpineDshError(
          "INVALID_AGENT_PLUGIN",
          `agent plugin ${JSON.stringify(pluginId)} advisory tool ${JSON.stringify(name)} is not visible in its DSH scope`,
        );
      }
      const record = this.#records.get(definition);
      if (record === undefined || record.name !== name) {
        throw new ClawSpineDshError(
          "INVALID_AGENT_PLUGIN",
          `agent plugin ${JSON.stringify(pluginId)} advisory tool ${JSON.stringify(name)} lacks provider-owned capability metadata`,
        );
      }
      if (record.classification !== "read" || record.exclusiveResources.length !== 0) {
        throw new ClawSpineDshError(
          "INVALID_AGENT_PLUGIN",
          `agent plugin ${JSON.stringify(pluginId)} advisory tool ${JSON.stringify(name)} must be classification read with no exclusive resources`,
        );
      }
    }
  }
}
