import { describe, expect, it, vi } from "vitest";
import type { Context, LlmResolvedModelInfo } from "../src/compat/index.js";
import { ClawSpineDshError } from "../src/errors.js";
import { ModelRoleRegistry } from "../src/model-roles.js";

function effectContext(): Context {
  return {
    effect(execute: () => unknown) {
      return execute();
    },
  } as unknown as Context;
}

function model(inputModalities?: readonly ("text" | "image")[]): LlmResolvedModelInfo {
  return {
    provider: "provider",
    id: "model",
    ...(inputModalities === undefined ? {} : { inputModalities }),
  } as LlmResolvedModelInfo;
}

describe("ModelRoleRegistry", () => {
  it("forces vision to text+image and fails before Agent creation", async () => {
    const registry = new ModelRoleRegistry(effectContext());
    registry.register({ role: "vision", provider: "provider", model: "model" });
    const resolver = vi.fn(async () => model(["text"]));

    await expect(registry.resolve("vision", [], resolver)).rejects.toMatchObject({
      code: "MODEL_MODALITY_UNSUPPORTED",
    });
    expect(resolver).toHaveBeenCalledOnce();
  });

  it("reserves embedding for external plugins", async () => {
    const registry = new ModelRoleRegistry(effectContext());
    registry.register({ role: "embedding", provider: "provider", model: "model" });
    const resolver = vi.fn(async () => model(["text"]));

    await expect(registry.resolve("embedding", [], resolver)).rejects.toBeInstanceOf(
      ClawSpineDshError,
    );
    expect(resolver).not.toHaveBeenCalled();
  });

  it("fails closed when an adapter omits modality metadata", async () => {
    const registry = new ModelRoleRegistry(effectContext());
    registry.register({ role: "reasoning", provider: "provider", model: "model" });
    await expect(registry.resolve("reasoning", [], async () => model())).rejects.toMatchObject({
      code: "MODEL_MODALITIES_UNKNOWN",
    });
  });

  it("resolves maintenance as an independent text conversation role", async () => {
    const registry = new ModelRoleRegistry(effectContext());
    registry.register({ role: "maintenance", provider: "provider", model: "model" });

    await expect(registry.resolve("maintenance", [], async () => model(["text"]))).resolves.toMatchObject({
      binding: {
        role: "maintenance",
        requiredModalities: ["text"],
      },
      requiredModalities: ["text"],
    });
  });
});
