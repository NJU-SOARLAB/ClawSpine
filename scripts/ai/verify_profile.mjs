#!/usr/bin/env node
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const helperDir = dirname(fileURLToPath(import.meta.url));
const repoDir = resolve(helperDir, "../..");
const require = createRequire(resolve(repoDir, "packages/dsh-bundle/package.json"));
const { parseDocument } = require("yaml");

const options = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith("--") || value === undefined) throw new Error(`invalid option '${key}'`);
  options.set(key.slice(2), value);
}
const required = (key) => {
  const value = options.get(key);
  if (value === undefined) throw new Error(`--${key} is required`);
  return value;
};
const expectedStore = resolve(required("mission-store"));
const expectedSocket = resolve(required("watchdog-socket"));
const expectedMode = required("mode");
const expectedProvider = options.get("provider") ?? "qwen";
assert.ok(expectedProvider === "qwen" || expectedProvider === "deepseek", "--provider must be qwen or deepseek");
const selectedRoute = expectedProvider === "deepseek" ? "deepseek-official" : "dashscope-qwen";
const selectedModel = expectedProvider === "deepseek" ? "deepseek-flash" : "qwen3.6-27b";
const expectedController = options.get("controller") ?? "cmd_vel";
if (expectedController !== "cmd_vel" && expectedController !== "sonic") {
  throw new Error("--controller must be cmd_vel or sonic");
}
assert.ok(expectedMode === "shadow" || expectedMode === "watchdog", "invalid expected mode");

const document = parseDocument(readFileSync(resolve(required("config")), "utf8"));
assert.deepEqual(document.errors, [], "DSH config must be valid YAML");
const rows = document.toJS();
assert.ok(Array.isArray(rows), "DSH config must compose to a row array");
const byId = new Map(rows.map((row) => [row.id, row]));
assert.equal(byId.size, rows.length, "duplicate DSH row ids are not permitted");
const row = (id) => {
  assert.ok(byId.has(id), `missing DSH row ${id}`);
  return byId.get(id);
};

function containsPlaintextCredential(value) {
  if (Array.isArray(value)) return value.some(containsPlaintextCredential);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(([key, entry]) =>
      (/^(?:api[_-]?key|token|password|secret|authorization)$/iu.test(key)
        && typeof entry === "string" && entry.length > 0)
      || containsPlaintextCredential(entry));
  }
  return typeof value === "string" && /^(?:sk-[A-Za-z0-9_.-]{12,}|Bearer\s+\S+)$/iu.test(value);
}

assert.equal(containsPlaintextCredential(rows), false, "composed profile contains a plaintext credential");
assert.equal(row("clawspine-dsh-adapter").disabled, true, "remote adapter must remain disabled");
assert.equal(row("clawspine-dsh-domain-tools").disabled, false, "in-process domain tools required");
assert.notEqual(row("clawspine-mission-operator").disabled, true, "Mission Operator must be active");
if (expectedProvider === "deepseek") {
  assert.equal(row("llm-pi-ai").disabled, true, "non-selected pi-ai routes must remain disabled");
  assert.equal(row("llm-deepseek").disabled, false, "selected DeepSeek adapter must be active");
  const provider = row("llm-deepseek").config;
  assert.equal(provider.apiKeyEnv, "DEEPSEEK_API_KEY");
  assert.equal(provider.baseURL, "https://api.deepseek.com");
  assert.equal(provider.thinking, "disabled", "DeepSeek thinking must be locked off");
  assert.equal(provider.reasoningEffort, "off");
  assert.equal(provider.maxTokens, 8192);
  assert.equal(provider.defaultContextWindow, 1000000);
  assert.equal(provider.streamIdleTimeoutMs, 30000);
  assert.equal(provider.filesApiTimeoutMs, 1500);
  assert.equal(provider.retryPolicy?.mode, "normal");
  assert.equal(provider.retryPolicy?.maxRetries, 0);
  assert.deepEqual(
    provider.models.map(({ id, inputModalities, contextWindow }) => ({ id, inputModalities, contextWindow })),
    [{ id: "deepseek-flash", inputModalities: ["text", "image"], contextWindow: 1000000 }],
  );
} else {
  assert.equal(row("llm-deepseek").disabled, true, "built-in DeepSeek route must remain disabled");
  assert.notEqual(row("llm-pi-ai").disabled, true, "selected Qwen adapter must be active");
  const providers = row("llm-pi-ai").config?.providers;
  assert.deepEqual(Object.keys(providers ?? {}), ["dashscope-qwen"]);
  const provider = providers["dashscope-qwen"];
  assert.equal(provider.apiKeyEnv, "QWEN_TOKEN_PLAN_CN_API_KEY");
  assert.equal(provider.api, "openai-completions");
  assert.equal(provider.baseURL, "https://dashscope.aliyuncs.com/compatible-mode/v1");
  assert.deepEqual(
    provider.models.map(({ id, input }) => ({ id, input })),
    [{ id: "qwen3.6-27b", input: ["text", "image"] }],
  );
}
assert.deepEqual(row("agent-default-model").config, {
  provider: selectedRoute,
  model: selectedModel,
});
assert.deepEqual(row("clawspine-dsh-runtime").config?.modelRoles, [
  {
    role: "reasoning",
    provider: selectedRoute,
    model: selectedModel,
    requiredModalities: ["text"],
    maxTokens: 8_192,
  },
  {
    role: "vision",
    provider: selectedRoute,
    model: selectedModel,
    requiredModalities: ["text", "image"],
    maxTokens: 4_096,
  },
  {
    role: "fast-safety",
    provider: selectedRoute,
    model: selectedModel,
    requiredModalities: ["text"],
    maxTokens: expectedProvider === "deepseek" ? 512 : 128,
  },
  {
    role: "maintenance",
    provider: selectedRoute,
    model: selectedModel,
    requiredModalities: ["text"],
    maxTokens: 2_048,
  },
]);

const missionStore = row("clawspine-mission-store-json");
assert.equal(resolve(missionStore.config?.path), expectedStore);
assert.equal(missionStore.config?.completedRetention, 1_000);
const platform = row("clawspine-platform-g1-dsh");
assert.equal(platform.name, "@clawspine/platform-g1-dsh");
assert.notEqual(platform.disabled, true);
assert.equal(platform.config?.mode, expectedMode);
assert.equal(resolve(platform.config?.watchdogSocketPath), expectedSocket);
assert.equal(platform.config?.safetyAgentPluginId, "hr-safeguard");
assert.equal(platform.config?.safetyReviewTimeoutMs ?? 1000, expectedProvider === "deepseek" ? 10000 : 1000);
assert.equal(platform.config?.safetyHrLivenessTimeoutMs ?? 1000, 1000, "local HR heartbeat timeout must remain unchanged");
assert.equal(platform.config?.retainRawMedia, false);
// Exactly one low-level controller, matching the watchdog process's own flag.
assert.equal(platform.config?.controller ?? "cmd_vel", expectedController);
assert.deepEqual(platform.config?.agents, [
  { pluginId: "mission-operator", mode: "restore-or-create" },
  { pluginId: "mission-agent", mode: "restore-or-create" },
  { pluginId: "hr-safeguard", mode: "restore-or-create" },
  { pluginId: "hr-maintenance", mode: "restore-or-create" },
  { pluginId: "hr-navigation", mode: "restore-or-create" },
  { pluginId: "vision-observer", mode: "restore-or-create" },
]);
assert.deepEqual(platform.config?.principals, [
  {
    pluginId: "hr-maintenance",
    principalId: "agent:g1-maintenance",
    kind: "agent",
    roles: ["maintenance"],
    toolAllowlist: ["read_health_metrics", "idle_robot"],
    classifications: ["read", "emergency"],
    priorityTier: "high-reflex",
  },
  {
    pluginId: "hr-navigation",
    principalId: "agent:g1-navigation",
    kind: "agent",
    roles: ["navigation"],
    toolAllowlist: ["read_camera", "read_depth", "read_pose", "walk", "turn", "idle_robot"],
    classifications: ["read", "actuate", "emergency"],
    priorityTier: "high-reflex",
  },
  {
    pluginId: "vision-observer",
    principalId: "agent:g1-vision-observer",
    kind: "agent",
    roles: ["vision"],
    toolAllowlist: ["read_camera", "read_depth", "read_pose"],
    classifications: ["read"],
    priorityTier: "high-reflex",
  },
]);
assert.deepEqual(
  platform.config.principals.map(({ pluginId }) => pluginId),
  ["hr-maintenance", "hr-navigation", "vision-observer"],
  "Mission and Safeguard terminal agents must not receive physical principals",
);

const activePlatforms = rows.filter(({ name, disabled }) =>
  name === "@clawspine/platform-g1-dsh" && disabled !== true);
assert.equal(activePlatforms.length, 1, "exactly one active G1 runtime is required");
assert.equal(
  rows.some(({ id, name }) => /validation|openclaw/i.test(`${id ?? ""} ${name ?? ""}`)),
  false,
  "production profile must not include validation or OpenClaw rows",
);

process.stdout.write(`${JSON.stringify({
  ok: true,
  mode: expectedMode,
  modelProviders: [selectedRoute],
  models: [selectedModel],
  missionStore: expectedStore,
  watchdogSocket: expectedSocket,
}, null, 2)}\n`);
