import assert from "node:assert/strict";
import { readFile, realpath } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// One route, one model, every semantic role. The provider key names the route,
// not the model, so a model change must not rename what deployments refer to.
const provider = "dashscope-qwen";
const model = "qwen3.6-27b";

async function loadPatch() {
  const source = await readFile(resolve(root, "cordis.patch.yml"), "utf8");
  return { source, patch: parse(source) };
}

test("publishes an opt-in bundle with the pinned DSH dependency boundary", async () => {
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.deepEqual(manifest.dependencies, {
    "@clawspine/platform-g1-dsh-bundle": "workspace:*",
  });
  assert.deepEqual(manifest.peerDependencies, {
    "@deepseek-ai/dsh-base": "0.2.2-rc.5",
    "@deepseek-ai/dsh-llm-pi-ai": "0.2.2-rc.5",
  });
});

test("configures the single DashScope route without a literal credential", async () => {
  const { source, patch } = await loadPatch();
  assert.doesNotMatch(source, /sk-[A-Za-z0-9_.-]{12,}/);

  const llm = patch.find((entry) => entry.id === "llm-pi-ai");
  assert.deepEqual(Object.keys(llm.config.providers), [provider]);
  const profile = llm.config.providers[provider];
  assert.equal(profile.apiKeyEnv, "QWEN_TOKEN_PLAN_CN_API_KEY");
  assert.equal(profile.api, "openai-completions");
  assert.equal(profile.baseURL, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.equal(profile.compat.thinkingFormat, "qwen");
  // Only ever a reference to the credential, never the value under any spelling.
  for (const key of ["apiKey", "credential", "token", "authorization"]) {
    assert.equal(Object.hasOwn(profile, key), false, `provider must not carry ${key}`);
  }
  assert.deepEqual(profile.models, [
    { id: model, name: "Qwen3.6 27B", input: ["text", "image"] },
  ]);
  assert.equal(Object.hasOwn(profile.models[0], "contextWindow"), false);
  assert.equal(Object.hasOwn(profile.models[0], "maxTokens"), false);

  // The retired trusted-LAN Safeguard route must not linger anywhere.
  assert.doesNotMatch(source, /172[.]20[.]0[.]172/);
  assert.doesNotMatch(source, /35b-a3b-safe/);
  assert.doesNotMatch(source, /CLAWSPINE_LOCAL_QWEN_API_KEY/);
  // No role is bound to the Anthropic-compatible route, so none is declared.
  assert.doesNotMatch(source, /anthropic-messages/);
});

test("binds every semantic role to that one route and model", async () => {
  const { patch } = await loadPatch();
  assert.deepEqual(
    patch.find((entry) => entry.id === "agent-default-model")?.config,
    { provider, model },
  );
  const roles = patch.find((entry) => entry.id === "clawspine-dsh-runtime")?.config?.modelRoles;
  assert.deepEqual(roles, [
    { role: "reasoning", provider, model, requiredModalities: ["text"], maxTokens: 8_192 },
    { role: "vision", provider, model, requiredModalities: ["text", "image"], maxTokens: 4_096 },
    { role: "fast-safety", provider, model, requiredModalities: ["text"], maxTokens: 128 },
    { role: "maintenance", provider, model, requiredModalities: ["text"], maxTokens: 2_048 },
  ]);
  // fast-safety keeps the tight ceiling: a verdict is a tool call, not prose.
  assert.equal(roles.find(({ role }) => role === "fast-safety").maxTokens, 128);
  // Vision must keep declaring image input so a text-only binding fails loudly
  // instead of dropping an image later.
  assert.deepEqual(
    roles.find(({ role }) => role === "vision").requiredModalities,
    ["text", "image"],
  );
});

test("the installed DSH provider schema accepts the production route without credentials or requests", async () => {
  const { patch } = await loadPatch();
  // Resolve through the CLI that owns the composed profile. This exercises
  // the published adapter ABI, including compat and credential references.
  const host = createRequire(await realpath(resolve(root, "../../../node_modules/@deepseek-ai/dsh/package.json")));
  const { Config } = await import(host.resolve("@deepseek-ai/dsh-llm-pi-ai"));
  const declared = patch.find(({ id }) => id === "llm-pi-ai").config;
  const accepted = Config(declared);
  assert.equal(accepted.providers[provider].api, "openai-completions");
  assert.equal(accepted.providers[provider].apiKeyEnv, "QWEN_TOKEN_PLAN_CN_API_KEY");
  assert.equal(accepted.providers[provider].models[0].id, model);
});

test("changes model policy only and leaves platform authority deployment-owned", async () => {
  const { patch } = await loadPatch();
  assert.deepEqual(patch.map((entry) => entry.id), [
    "llm-pi-ai",
    "agent-default-model",
    "clawspine-dsh-runtime",
  ]);
  assert.equal(patch.some((entry) => entry.insert !== undefined), false);
  assert.equal(patch.some((entry) => entry.id?.includes("validation")), false);
  assert.equal(patch.some((entry) => entry.id === "clawspine-platform-g1-dsh"), false);
  assert.equal(patch.some((entry) => entry.id === "clawspine-mission-store-json"), false);
});
