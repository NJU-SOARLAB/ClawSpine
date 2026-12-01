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
import { dirname, resolve } from "node:path";

function usage(message) {
  if (message) process.stderr.write(`clawspine result state: ${message}\n`);
  process.stderr.write(
    "Usage: result_state.mjs FILE init|stage|attach|finish [options]\n",
  );
  process.exit(64);
}

const [fileArgument, command, ...arguments_] = process.argv.slice(2);
if (!fileArgument || !command) usage();
const file = resolve(fileArgument);

function options(values) {
  const parsed = new Map();
  for (let index = 0; index < values.length; index += 2) {
    const key = values[index];
    const value = values[index + 1];
    if (!key?.startsWith("--") || value === undefined) usage(`invalid option '${key ?? ""}'`);
    parsed.set(key.slice(2), value);
  }
  return parsed;
}

function requireOption(parsed, key) {
  const value = parsed.get(key);
  if (value === undefined) usage(`--${key} is required for ${command}`);
  return value;
}

function readState() {
  if (!existsSync(file)) usage(`${file} does not exist`);
  return JSON.parse(readFileSync(file, "utf8"));
}

function writeState(value) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  const descriptor = openSync(temporary, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(temporary, file);
  try {
    const directory = openSync(dirname(file), "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } catch {
    // Some filesystems do not allow fsync on a directory. The file itself is
    // still durable and atomically replaced.
  }
}

const parsed = options(arguments_);
const now = new Date().toISOString();

if (command === "init") {
  const goal = {
    x: Number(requireOption(parsed, "goal-x")),
    y: Number(requireOption(parsed, "goal-y")),
    turnDegrees: Number(requireOption(parsed, "goal-turn")),
  };
  if (Object.values(goal).some((value) => !Number.isFinite(value))) {
    usage("goal values must be finite numbers");
  }
  writeState({
    schemaVersion: 1,
    runId: requireOption(parsed, "run-id"),
    status: "running",
    stage: "preflight",
    startedAt: now,
    finishedAt: null,
    environment: requireOption(parsed, "environment"),
    rosDomainId: Number(requireOption(parsed, "ros-domain-id")),
    goal,
    dshHome: requireOption(parsed, "dsh-home"),
    profile: requireOption(parsed, "profile"),
    webUrl: null,
    observations: {},
    cleanup: {
      attempted: false,
      dshStopped: false,
      safeStopObserved: false,
      isaacStopped: false,
      watchdogStopped: false,
    },
    message: null,
  });
} else if (command === "stage") {
  const state = readState();
  state.stage = requireOption(parsed, "name");
  if (parsed.has("message")) state.message = parsed.get("message");
  if (parsed.has("web-url")) state.webUrl = parsed.get("web-url");
  state.updatedAt = now;
  writeState(state);
} else if (command === "attach") {
  const state = readState();
  const name = requireOption(parsed, "name");
  const source = resolve(requireOption(parsed, "file"));
  state.observations[name] = JSON.parse(readFileSync(source, "utf8"));
  state.updatedAt = now;
  writeState(state);
} else if (command === "finish") {
  const state = readState();
  state.status = requireOption(parsed, "status");
  state.stage = requireOption(parsed, "stage");
  state.message = parsed.get("message") ?? null;
  state.finishedAt = now;
  if (parsed.has("cleanup-json")) {
    state.cleanup = JSON.parse(parsed.get("cleanup-json"));
  }
  writeState(state);
} else {
  usage(`unknown command '${command}'`);
}
