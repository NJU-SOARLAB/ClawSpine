import type {
  Context,
  LlmResolvedModelInfo,
  ModelModality,
} from "./compat/index.js";
import { ClawSpineDshError } from "./errors.js";
import { assertNonEmptyIdentifier } from "./json.js";

/** Declaration-merge this map when a deployment adds another semantic role. */
export interface ModelRoleMap {
  reasoning: { readonly interaction: "conversation" };
  maintenance: { readonly interaction: "conversation" };
  vision: { readonly interaction: "conversation" };
  "fast-safety": { readonly interaction: "conversation" };
  embedding: { readonly interaction: "external" };
}

export type ModelRole = Extract<keyof ModelRoleMap, string>;

export interface ModelRoleBinding<R extends ModelRole = ModelRole> {
  readonly role: R;
  readonly provider: string;
  readonly model: string;
  /** Must include text for a conversational agent. Defaults to `["text"]`. */
  readonly requiredModalities?: readonly ModelModality[];
  /** Optional per-request output ceiling inherited by agents using this role. */
  readonly maxTokens?: number;
}

export interface ResolvedModelRole<R extends ModelRole = ModelRole> {
  readonly binding: Readonly<Required<Pick<ModelRoleBinding<R>, "role" | "provider" | "model" | "requiredModalities">>
    & Pick<ModelRoleBinding<R>, "maxTokens">>;
  readonly modelInfo: LlmResolvedModelInfo;
  readonly requiredModalities: readonly ModelModality[];
}

function uniqueModalities(modalities: readonly ModelModality[], label: string): readonly ModelModality[] {
  const result: ModelModality[] = [];
  const seen = new Set<ModelModality>();
  for (const modality of modalities) {
    if (modality !== "text" && modality !== "image") {
      throw new ClawSpineDshError(
        "INVALID_MODEL_ROLE",
        `${label} contains unsupported DSH rc.6 modality ${JSON.stringify(modality)}`,
      );
    }
    if (!seen.has(modality)) {
      seen.add(modality);
      result.push(modality);
    }
  }
  return Object.freeze(result);
}

function normalizeBinding<R extends ModelRole>(binding: ModelRoleBinding<R>): ResolvedModelRole<R>["binding"] {
  try {
    assertNonEmptyIdentifier(binding.role, "model role");
  } catch (error) {
    throw new ClawSpineDshError("INVALID_MODEL_ROLE", String(error), { cause: error });
  }
  if (binding.provider.trim() === "" || binding.model.trim() === "") {
    throw new ClawSpineDshError(
      "INVALID_MODEL_ROLE",
      `model role ${JSON.stringify(binding.role)} requires non-empty provider and model`,
    );
  }
  if (binding.maxTokens !== undefined
    && (!Number.isSafeInteger(binding.maxTokens) || binding.maxTokens <= 0)) {
    throw new ClawSpineDshError(
      "INVALID_MODEL_ROLE",
      `model role ${JSON.stringify(binding.role)} maxTokens must be a positive safe integer`,
    );
  }
  const baseline: readonly ModelModality[] = binding.role === "embedding"
    ? []
    : binding.role === "vision"
      ? ["text", "image"]
      : ["text"];
  const requiredModalities = uniqueModalities(
    [...baseline, ...(binding.requiredModalities ?? [])],
    `model role ${JSON.stringify(binding.role)} requiredModalities`,
  );
  if (binding.role !== "embedding" && !requiredModalities.includes("text")) {
    throw new ClawSpineDshError(
      "INVALID_MODEL_ROLE",
      `model role ${JSON.stringify(binding.role)} must require the text modality`,
    );
  }
  return Object.freeze({
    role: binding.role,
    provider: binding.provider,
    model: binding.model,
    requiredModalities,
    ...(binding.maxTokens === undefined ? {} : { maxTokens: binding.maxTokens }),
  });
}

export type ExactModelResolver = (
  provider: string,
  model: string,
  signal?: AbortSignal,
) => Promise<LlmResolvedModelInfo>;

/** Deployment-owned semantic role → exact DSH provider/model policy. */
export class ModelRoleRegistry {
  private readonly bindings = new Map<ModelRole, ResolvedModelRole["binding"]>();

  constructor(private readonly ctx: Context) {}

  register<R extends ModelRole>(binding: ModelRoleBinding<R>): () => void {
    const normalized = normalizeBinding(binding);
    return this.ctx.effect(() => {
      if (this.bindings.has(normalized.role)) {
        throw new ClawSpineDshError(
          "DUPLICATE_MODEL_ROLE",
          `model role ${JSON.stringify(normalized.role)} is already registered`,
        );
      }
      this.bindings.set(normalized.role, normalized);
      return () => {
        if (this.bindings.get(normalized.role) === normalized) this.bindings.delete(normalized.role);
      };
    });
  }

  get<R extends ModelRole>(role: R): ResolvedModelRole<R>["binding"] | undefined {
    return this.bindings.get(role) as ResolvedModelRole<R>["binding"] | undefined;
  }

  list(): readonly ResolvedModelRole["binding"][] {
    return Object.freeze([...this.bindings.values()]);
  }

  async resolve<R extends ModelRole>(
    role: R,
    agentModalities: readonly ModelModality[],
    resolver: ExactModelResolver,
    signal?: AbortSignal,
  ): Promise<ResolvedModelRole<R>> {
    if (role === "embedding") {
      throw new ClawSpineDshError(
        "INVALID_MODEL_ROLE",
        "model role \"embedding\" is reserved for external embedding plugins and cannot create a DSH conversational Agent",
      );
    }
    const binding = this.get(role);
    if (binding === undefined) {
      throw new ClawSpineDshError(
        "UNKNOWN_MODEL_ROLE",
        `no model route is registered for role ${JSON.stringify(role)}`,
      );
    }
    const requiredModalities = uniqueModalities(
      [...binding.requiredModalities, ...agentModalities],
      `agent role ${JSON.stringify(role)} requiredModalities`,
    );
    const modelInfo = await resolver(binding.provider, binding.model, signal);
    if (modelInfo.provider !== binding.provider || modelInfo.id !== binding.model) {
      throw new ClawSpineDshError(
        "MODEL_ROUTE_MISMATCH",
        `DSH resolved ${modelInfo.provider}/${modelInfo.id} for requested ${binding.provider}/${binding.model}`,
      );
    }
    if (requiredModalities.length > 0 && modelInfo.inputModalities === undefined) {
      throw new ClawSpineDshError(
        "MODEL_MODALITIES_UNKNOWN",
        `DSH adapter did not declare input modalities for ${binding.provider}/${binding.model}`,
      );
    }
    const available = new Set(modelInfo.inputModalities ?? []);
    for (const modality of requiredModalities) {
      if (!available.has(modality)) {
        throw new ClawSpineDshError(
          "MODEL_MODALITY_UNSUPPORTED",
          `${binding.provider}/${binding.model} does not support required ${modality} input for role ${role}`,
        );
      }
    }
    return Object.freeze({ binding, modelInfo, requiredModalities });
  }
}
