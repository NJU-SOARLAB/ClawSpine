import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("orders the offline provider before the real watchdog G1 target", async () => {
  const patch = parse(await readFile(resolve(root, "cordis.patch.yml"), "utf8"));
  assert.equal(patch.find((entry) => entry.id === "clawspine-dsh-adapter")?.disabled, true);
  assert.deepEqual(patch.find((entry) => entry.id === "agent-default-model")?.config, {
    provider: "clawspine-validation-offline",
    model: "scripted-g1-v1",
  });
  assert.equal(patch.find((entry) => entry.id === "clawspine-dsh-domain-tools")?.disabled, false);
  assert.equal(patch.find((entry) => entry.id === "clawspine-platform-g1-dsh")?.disabled, true);
  assert.deepEqual(patch.find((entry) => entry.id === "clawspine-dsh-ui")?.config, {
    ttlMs: 60_000,
    maxTtlMs: 60_000,
  });

  const rows = patch.flatMap((entry) => entry.insert ?? []);
  assert.deepEqual(rows.map(({ id }) => id), [
    "clawspine-platform-g1-dsh-validation",
    "clawspine-platform-g1-dsh-validation-target",
  ]);
  const validation = rows[0];
  const target = rows[1];
  assert.deepEqual(target.inject, ["clawspineG1PlatformFactory"]);
  assert.deepEqual(Object.keys(validation.config).sort(), [
    "autorun",
    "deadlineMs",
    "resultPath",
    "robotId",
    "sensorRefreshMs",
    "startupTimeoutMs",
    "turn",
    "useFakePlatform",
    "x",
    "y",
  ]);
  assert.equal(validation.config.useFakePlatform, false);
  assert.deepEqual(Object.keys(target.config).sort(), [
    "agents",
    "mode",
    "principals",
    "retainRawMedia",
    "safetyAgentPluginId",
    "watchdogSocketPath",
  ]);
  assert.equal(target.config.mode, "watchdog");
  assert.equal(target.config.watchdogSocketPath, "/tmp/clawspine-g1-watchdog.sock");
  assert.deepEqual(target.config.agents, [
    { pluginId: "mission-operator", mode: "restore-or-create" },
    { pluginId: "mission-agent", mode: "restore-or-create" },
    { pluginId: "hr-safeguard", mode: "restore-or-create" },
    { pluginId: "hr-maintenance", mode: "restore-or-create" },
    { pluginId: "hr-navigation", mode: "restore-or-create" },
    { pluginId: "vision-observer", mode: "restore-or-create" },
  ]);
  assert.deepEqual(target.config.principals, [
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
});

test("binds four roles to one credential-free text+image offline adapter", async () => {
  const source = await readFile(resolve(root, "cordis.patch.yml"), "utf8");
  assert.doesNotMatch(source, /api[_-]?key|credential|deepseek\.com|https?:\/\//i);
  const patch = parse(source);
  const runtime = patch.find((entry) => entry.id === "clawspine-dsh-runtime");
  assert.deepEqual(runtime.config.modelRoles, [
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
  const webDefault = patch.find((entry) => entry.id === "agent-default-model");
  assert.deepEqual(webDefault.config, {
    provider: "clawspine-validation-offline",
    model: "scripted-g1-v1",
  });
});

test("declares the full local overlay dependency closure", async () => {
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.deepEqual(manifest.dependencies, {
    "@clawspine/platform-g1-dsh": "workspace:*",
    "@clawspine/platform-g1-dsh-bundle": "workspace:*",
    "@clawspine/platform-g1-dsh-validation": "workspace:*",
    "rclnodejs": "2.1.1",
  });
  assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-base"], "0.2.2-rc.5");
});
