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
const expectedGoal = {
  x: Number(required("goal-x")),
  y: Number(required("goal-y")),
  turn: Number(required("goal-turn")),
};
const expectedResult = resolve(required("result-path"));
const expectedMissionStore = resolve(dirname(expectedResult), "mission-store.json");
const expectedSocket = resolve(required("watchdog-socket"));
const expectedController = options.get("controller") ?? "cmd_vel";
if (expectedController !== "cmd_vel" && expectedController !== "sonic") {
  throw new Error("--controller must be cmd_vel or sonic");
}
const document = parseDocument(readFileSync(resolve(required("config")), "utf8"));
assert.deepEqual(document.errors, [], "DSH config must be valid YAML");
const rows = document.toJS();
assert.ok(Array.isArray(rows), "DSH config must compose to a row array");
const byId = new Map(rows.map((row) => [row.id, row]));
const row = (id) => {
  assert.ok(byId.has(id), `missing DSH row ${id}`);
  return byId.get(id);
};

assert.equal(row("clawspine-dsh-adapter").disabled, true, "remote adapter must remain disabled");
assert.equal(row("clawspine-dsh-domain-tools").disabled, false, "in-process domain tools required");
const missionStore = row("clawspine-mission-store-json");
assert.equal(missionStore.name, "@clawspine/mission-store-json");
assert.equal(resolve(missionStore.config?.path), expectedMissionStore);
assert.equal(missionStore.config?.completedRetention, 1_000);
for (const [id, name] of [
  ["clawspine-hr-safeguard", "@clawspine/hr-safeguard"],
  ["clawspine-hr-maintenance", "@clawspine/hr-maintenance"],
  ["clawspine-hr-navigation", "@clawspine/hr-navigation"],
  ["clawspine-mission-agent", "@clawspine/mission-agent"],
  ["clawspine-mission-operator", "@clawspine/mission-operator"],
]) {
  assert.equal(row(id).name, name);
  assert.notEqual(row(id).disabled, true, `${name} must be active`);
}
assert.equal(row("clawspine-platform-g1-dsh").disabled, true, "base shadow G1 row must be disabled");
assert.equal(row("llm-deepseek").disabled, true, "DeepSeek model route must remain disabled");
assert.deepEqual(row("llm-pi-ai").config?.providers, {}, "no external provider may be configured");
assert.equal(
  rows.some(({ id, name }) => /openclaw/i.test(`${id ?? ""} ${name ?? ""}`)),
  false,
  "OpenClaw must not be installed in the validation composition",
);

const roles = row("clawspine-dsh-runtime").config?.modelRoles;
assert.deepEqual(roles, [
  {
    role: "reasoning",
    provider: "clawspine-validation-offline",
    model: "scripted-g1-v1",
    requiredModalities: ["text"],
  },
  {
    role: "maintenance",
    provider: "clawspine-validation-offline",
    model: "scripted-g1-v1",
    requiredModalities: ["text"],
  },
  {
    role: "vision",
    provider: "clawspine-validation-offline",
    model: "scripted-g1-v1",
    requiredModalities: ["text", "image"],
  },
  {
    role: "fast-safety",
    provider: "clawspine-validation-offline",
    model: "scripted-g1-v1",
    requiredModalities: ["text"],
  },
]);
const ui = row("clawspine-dsh-ui");
assert.equal(ui.name, "@clawspine/dsh-ui");
assert.notEqual(ui.disabled, true, "Robot View Host must be active");
assert.equal(ui.config?.ttlMs, 60_000, "terminal media TTL must survive external verification");
assert.equal(ui.config?.maxTtlMs, 60_000);
assert.equal(row("ui-conversation").name, "@deepseek-ai/dsh-client-ui-conversation");
assert.notEqual(row("ui-conversation").disabled, true, "DSH Chat view must be active");
assert.equal(row("ui-trajectory").name, "@deepseek-ai/dsh-client-ui-trajectory");
assert.notEqual(row("ui-trajectory").disabled, true, "DSH Trajectory view must be active");

const validation = row("clawspine-platform-g1-dsh-validation");
assert.equal(validation.name, "@clawspine/platform-g1-dsh-validation");
assert.notEqual(validation.disabled, true);
assert.equal(validation.config?.autorun, true);
assert.equal(validation.config?.robotId, "g1-unit-01");
assert.equal(validation.config?.useFakePlatform, false);
assert.equal(resolve(validation.config?.resultPath), expectedResult);
assert.equal(validation.config?.x, expectedGoal.x);
assert.equal(validation.config?.y, expectedGoal.y);
assert.equal(validation.config?.turn, expectedGoal.turn);
assert.ok(validation.config?.startupTimeoutMs >= 60_000);
assert.equal(validation.config?.sensorRefreshMs, 50);

const target = row("clawspine-platform-g1-dsh-validation-target");
assert.equal(target.name, "@clawspine/platform-g1-dsh");
assert.notEqual(target.disabled, true);
assert.equal(target.config?.mode, "watchdog");
assert.equal(resolve(target.config?.watchdogSocketPath), expectedSocket);
assert.equal(target.config?.safetyAgentPluginId, "hr-safeguard");
assert.equal(target.config?.retainRawMedia, false);
// Exactly one low-level controller. The watchdog process is started with the
// same value, so the composed profile and the single publisher cannot disagree.
const controller = target.config?.controller ?? "cmd_vel";
assert.ok(
  controller === "cmd_vel" || controller === expectedController,
  `composed controller ${controller} does not match the requested ${expectedController}`,
);
assert.equal(controller, expectedController);
assert.deepEqual(target.config?.agents, [
  { pluginId: "mission-operator", mode: "restore-or-create" },
  { pluginId: "mission-agent", mode: "restore-or-create" },
  { pluginId: "hr-safeguard", mode: "restore-or-create" },
  { pluginId: "hr-maintenance", mode: "restore-or-create" },
  { pluginId: "hr-navigation", mode: "restore-or-create" },
  { pluginId: "vision-observer", mode: "restore-or-create" },
]);
assert.deepEqual(target.config?.principals, [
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
  target.config.principals.map(({ pluginId }) => pluginId),
  ["hr-maintenance", "hr-navigation", "vision-observer"],
  "Mission and Safeguard terminal Agents must not receive a G1 physical principal",
);

const activeG1Rows = rows.filter(({ name, disabled }) =>
  name === "@clawspine/platform-g1-dsh" && disabled !== true);
assert.equal(activeG1Rows.length, 1, "exactly one active in-process G1 runtime is required");
assert.equal(activeG1Rows[0].id, "clawspine-platform-g1-dsh-validation-target");
assert.ok(
  rows.indexOf(missionStore) < rows.indexOf(row("clawspine-dsh-domain-tools"))
    && rows.indexOf(row("clawspine-dsh-domain-tools")) < rows.indexOf(row("clawspine-mission-operator"))
    && rows.indexOf(row("clawspine-mission-operator")) < rows.indexOf(validation)
    && rows.indexOf(validation) < rows.indexOf(target),
  "Mission Store, domain tools, Mission Operator, validation provider, and actuator target must load in authority order",
);
for (const pluginRowId of [
  "clawspine-hr-safeguard",
  "clawspine-hr-maintenance",
  "clawspine-hr-navigation",
  "clawspine-mission-agent",
  "clawspine-mission-operator",
]) {
  assert.ok(
    rows.indexOf(row(pluginRowId)) < rows.indexOf(target),
    `${pluginRowId} must register before the G1 target restores its Session`,
  );
}

process.stdout.write(`${JSON.stringify({
  ok: true,
  activeG1Row: target.id,
  resultPath: expectedResult,
  missionStorePath: expectedMissionStore,
  watchdogSocketPath: expectedSocket,
  goal: expectedGoal,
  controller,
  modelProvider: "clawspine-validation-offline",
}, null, 2)}\n`);
