#!/usr/bin/env node
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function fail(message) {
  process.stderr.write(`clawspine AI profile: ${message}\n`);
  process.exit(64);
}

const values = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  const key = process.argv[index];
  const value = process.argv[index + 1];
  if (!key?.startsWith("--") || value === undefined) fail(`invalid option '${key ?? ""}'`);
  values.set(key.slice(2), value);
}
const required = (key) => {
  const value = values.get(key);
  if (value === undefined || value.trim() === "") fail(`--${key} is required`);
  return value;
};

const outputInput = required("output");
const storeInput = required("mission-store");
const socketInput = required("watchdog-socket");
const mode = required("mode");
const provider = values.get("provider") ?? "qwen";
if (provider !== "qwen" && provider !== "deepseek") fail("--provider must be qwen or deepseek");
if (mode !== "shadow" && mode !== "watchdog") fail("--mode must be shadow or watchdog");
for (const [name, value] of [
  ["output", outputInput],
  ["mission-store", storeInput],
  ["watchdog-socket", socketInput],
]) {
  if (!isAbsolute(value)) fail(`--${name} must be an absolute path`);
}
const output = resolve(outputInput);
const missionStore = resolve(storeInput);
const watchdogSocket = resolve(socketInput);
const ownerMarkerInput = values.get("owner-marker");
if (ownerMarkerInput !== undefined) {
  if (!isAbsolute(ownerMarkerInput)) fail("--owner-marker must be an absolute path");
  const ownerMarker = resolve(ownerMarkerInput);
  if (dirname(ownerMarker) !== dirname(output)) {
    fail("--owner-marker must be beside the generated profile patch");
  }
  let marker;
  try {
    marker = readFileSync(ownerMarker, "utf8");
  } catch {
    fail(`launcher owner marker is unavailable: ${ownerMarker}`);
  }
  if (marker !== "clawspine-g1-ai-profile-v1\n") {
    fail(`launcher owner marker is invalid: ${ownerMarker}`);
  }
} else if (existsSync(output)) {
  fail(`refusing to overwrite existing profile patch: ${output}`);
}

// The Robot View's 3D link geometry is a host filesystem directory, so it can
// never be a published bundle default. An unset root leaves the 3D panel
// without a model and everything else live.
const modelAssetRootInput = values.get("model-asset-root");
let modelAssetRoot;
if (modelAssetRootInput !== undefined) {
  if (!isAbsolute(modelAssetRootInput)) fail("--model-asset-root must be an absolute path");
  modelAssetRoot = resolve(modelAssetRootInput);
  if (!existsSync(modelAssetRoot)) fail(`--model-asset-root does not exist: ${modelAssetRoot}`);
}
const pointCloud = values.get("point-cloud") === "true";
const controller = values.get("controller") ?? "cmd_vel";
if (controller !== "cmd_vel" && controller !== "sonic") {
  fail("--controller must be cmd_vel or sonic");
}

// JSON scalar syntax is valid YAML and keeps absolute paths unambiguous. This
// launcher-owned patch contains no credential value. An opt-in provider
// overlay may declare its public endpoint and credential reference only.
const yaml = [
  "# Generated for the launcher-owned persistent real-AI G1/Isaac profile.",
  `# Credentials are resolved only from ${provider === "deepseek" ? "DEEPSEEK_API_KEY" : "QWEN_TOKEN_PLAN_CN_API_KEY"} at request time.`,
  "- id: clawspine-mission-store-json",
  "  config:",
  `    path: ${JSON.stringify(missionStore)}`,
  "    completedRetention: 1000",
  "",
  "- id: clawspine-dsh-adapter",
  "  disabled: true",
  "",
  "- id: clawspine-dsh-domain-tools",
  "  disabled: false",
  "",
  "- id: clawspine-mission-operator",
  "  disabled: false",
  "",
  "- id: clawspine-platform-g1-dsh",
  "  config:",
  `    mode: ${mode}`,
  `    watchdogSocketPath: ${JSON.stringify(watchdogSocket)}`,
  "    agents:",
  "      - pluginId: mission-operator",
  "        mode: restore-or-create",
  "      - pluginId: mission-agent",
  "        mode: restore-or-create",
  "      - pluginId: hr-safeguard",
  "        mode: restore-or-create",
  "      - pluginId: hr-maintenance",
  "        mode: restore-or-create",
  "      - pluginId: hr-navigation",
  "        mode: restore-or-create",
  "      - pluginId: vision-observer",
  "        mode: restore-or-create",
  "    safetyAgentPluginId: hr-safeguard",
  // Cloud audit round trips do not share the local 1s HR heartbeat deadline.
  ...(provider === "deepseek" ? ["    safetyReviewTimeoutMs: 10000"] : []),
  "    principals:",
  "      - pluginId: hr-maintenance",
  "        principalId: agent:g1-maintenance",
  "        kind: agent",
  "        roles: [maintenance]",
  "        toolAllowlist: [read_health_metrics, idle_robot]",
  "        classifications: [read, emergency]",
  "        priorityTier: high-reflex",
  "      - pluginId: hr-navigation",
  "        principalId: agent:g1-navigation",
  "        kind: agent",
  "        roles: [navigation]",
  "        toolAllowlist: [read_camera, read_depth, read_pose, walk, turn, idle_robot]",
  "        classifications: [read, actuate, emergency]",
  "        priorityTier: high-reflex",
  "      - pluginId: vision-observer",
  "        principalId: agent:g1-vision-observer",
  "        kind: agent",
  "        roles: [vision]",
  "        toolAllowlist: [read_camera, read_depth, read_pose]",
  "        classifications: [read]",
  "        priorityTier: high-reflex",
  "    retainRawMedia: false",
  `    controller: ${controller}`,
  ...(modelAssetRoot === undefined ? [] : [
    `    robotModelAssetRoot: ${JSON.stringify(modelAssetRoot)}`,
    "    robotModelEntry: g1.urdf",
    // G1's URDF root is the pelvis; the legs reach ~0.793 m below it, so the
    // feet sit on the floor plane at zero joint angles.
    "    robotModelRootHeightM: 0.793",
  ]),
  ...(pointCloud ? [
    "    pointCloudEnabled: true",
    "    pointCloudIntervalMs: 500",
    "    pointCloudStride: 2",
    "    pointCloudMaxPoints: 60000",
  ] : []),
  "",
  ...(provider === "deepseek" ? [
    readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "profiles/deepseek.yml"), "utf8"),
  ] : []),
].join("\n");

const temporary = `${output}.${process.pid}.tmp`;
writeFileSync(temporary, yaml, { mode: 0o600, flag: "wx" });
const descriptor = openSync(temporary, "r");
try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
renameSync(temporary, output);
try {
  const directory = openSync(dirname(output), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
} catch {
  // Exclusive creation and atomic replacement remain guaranteed.
}
