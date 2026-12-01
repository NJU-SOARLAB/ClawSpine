#!/usr/bin/env node
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

function fail(message) {
  process.stderr.write(`clawspine validation patch: ${message}\n`);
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
  if (value === undefined) fail(`--${key} is required`);
  return value;
};
const finite = (key) => {
  const value = Number(required(key));
  if (!Number.isFinite(value)) fail(`--${key} must be finite`);
  return value;
};
const integer = (key) => {
  const value = Number(required(key));
  if (!Number.isSafeInteger(value)) fail(`--${key} must be an integer`);
  return value;
};

const optional = (key) => values.get(key);
const output = resolve(required("output"));
const resultPath = resolve(required("result-path"));
const missionStorePath = resolve(dirname(resultPath), "mission-store.json");
const socketPath = resolve(required("watchdog-socket"));
if (existsSync(output)) fail(`refusing to overwrite existing profile patch: ${output}`);
const config = {
  resultPath,
  x: finite("goal-x"),
  y: finite("goal-y"),
  turn: finite("goal-turn"),
  deadlineMs: integer("deadline-ms"),
  startupTimeoutMs: integer("startup-timeout-ms"),
};
if (config.deadlineMs < 1_000 || config.deadlineMs > 120_000) {
  fail("--deadline-ms must be within [1000, 120000]");
}
if (config.startupTimeoutMs < 1_000 || config.startupTimeoutMs > 120_000) {
  fail("--startup-timeout-ms must be within [1000, 120000]");
}
// The Robot View's 3D link geometry is a host filesystem directory, so it can
// never be a published bundle default. An unset root leaves the 3D panel
// without a model and everything else live.
const modelAssetRoot = optional("model-asset-root") === undefined
  ? undefined
  : resolve(optional("model-asset-root"));
if (modelAssetRoot !== undefined && !existsSync(modelAssetRoot)) {
  fail(`--model-asset-root does not exist: ${modelAssetRoot}`);
}
const pointCloud = optional("point-cloud") === "true";
const controller = optional("controller") ?? "cmd_vel";
if (controller !== "cmd_vel" && controller !== "sonic") {
  fail("--controller must be cmd_vel or sonic");
}

// JSON scalar syntax is valid YAML and keeps paths/strings unambiguous. The
// isolated profile patch is applied after all bundle patches, so these values
// override the static acceptance defaults without relying on env interpolation.
const yaml = [
  "# Generated for one isolated acceptance run. Do not reuse as a deployment profile.",
  "- id: clawspine-mission-store-json",
  "  config:",
  `    path: ${JSON.stringify(missionStorePath)}`,
  "    completedRetention: 1000",
  "",
  "- id: clawspine-platform-g1-dsh-validation",
  "  config:",
  "    autorun: true",
  "    robotId: g1-unit-01",
  "    useFakePlatform: false",
  `    resultPath: ${JSON.stringify(config.resultPath)}`,
  `    x: ${config.x}`,
  `    y: ${config.y}`,
  `    turn: ${config.turn}`,
  `    deadlineMs: ${config.deadlineMs}`,
  `    startupTimeoutMs: ${config.startupTimeoutMs}`,
  "    sensorRefreshMs: 50",
  "",
  "- id: clawspine-platform-g1-dsh-validation-target",
  "  config:",
  "    mode: watchdog",
  `    watchdogSocketPath: ${JSON.stringify(socketPath)}`,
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
  // Atomic replacement still holds on filesystems that reject directory fsync.
}
