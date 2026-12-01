import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const playgroundDir = resolve(repoDir, "playground");
const writer = resolve(repoDir, "scripts/ai/write_profile_patch.mjs");
const verifier = resolve(repoDir, "scripts/ai/verify_profile.mjs");
const require = createRequire(resolve(repoDir, "packages/dsh-bundle/package.json"));
const { parse, stringify } = require("yaml");
const temporary = mkdtempSync(join(tmpdir(), "clawspine-ai-profile-"));

after(() => rmSync(temporary, { recursive: true, force: true }));

function run(script, args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function writePatch(mode = "shadow", provider = "qwen") {
  const output = join(temporary, `${mode}-${Date.now()}-${Math.random()}.patch.yml`);
  const missionStore = join(temporary, "state", "missions.json");
  const watchdogSocket = join(temporary, "watchdog.sock");
  const result = run(writer, [
    "--output", output,
    "--mission-store", missionStore,
    "--watchdog-socket", watchdogSocket,
    "--mode", mode,
    "--provider", provider,
  ]);
  assert.equal(result.status, 0, result.stderr);
  return { output, missionStore, watchdogSocket };
}

test("writes a credential-free 0600 launcher patch and refuses replacement", () => {
  const paths = writePatch("watchdog");
  assert.equal(statSync(paths.output).mode & 0o077, 0);
  const source = readFileSync(paths.output, "utf8");
  assert.doesNotMatch(source, /https?:\/\//u);
  assert.doesNotMatch(source, /apiKey\s*:/u);
  const rows = parse(source);
  assert.equal(rows.find(({ id }) => id === "clawspine-platform-g1-dsh").config.mode, "watchdog");
  assert.equal(
    rows.find(({ id }) => id === "clawspine-mission-store-json").config.path,
    paths.missionStore,
  );

  const sentinel = readFileSync(paths.output, "utf8");
  const second = run(writer, [
    "--output", paths.output,
    "--mission-store", paths.missionStore,
    "--watchdog-socket", paths.watchdogSocket,
    "--mode", "shadow",
  ]);
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /refusing to overwrite/u);
  assert.equal(readFileSync(paths.output, "utf8"), sentinel);
});

test("replaces only a patch beside the exact launcher owner marker", () => {
  const paths = writePatch("shadow");
  const ownerMarker = join(dirname(paths.output), ".clawspine-g1-ai-owner");
  writeFileSync(ownerMarker, "clawspine-g1-ai-profile-v1\n", { mode: 0o600 });
  const replacement = run(writer, [
    "--output", paths.output,
    "--mission-store", paths.missionStore,
    "--watchdog-socket", paths.watchdogSocket,
    "--mode", "watchdog",
    "--owner-marker", ownerMarker,
  ]);
  assert.equal(replacement.status, 0, replacement.stderr);
  const rows = parse(readFileSync(paths.output, "utf8"));
  assert.equal(rows.find(({ id }) => id === "clawspine-platform-g1-dsh").config.mode, "watchdog");

  writeFileSync(ownerMarker, "not-owned-by-clawspine\n", { mode: 0o600 });
  const rejected = run(writer, [
    "--output", paths.output,
    "--mission-store", paths.missionStore,
    "--watchdog-socket", paths.watchdogSocket,
    "--mode", "shadow",
    "--owner-marker", ownerMarker,
  ]);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /owner marker is invalid/u);
});

test("verifies the exact opt-in model routes and least-privilege shadow composition", () => {
  const paths = writePatch("shadow");
  const dynamicRows = parse(readFileSync(paths.output, "utf8"));
  const aiRows = parse(readFileSync(resolve(
    playgroundDir,
    "packages/platform-g1-dsh-ai-bundle/cordis.patch.yml",
  ), "utf8"));
  const platform = dynamicRows.find(({ id }) => id === "clawspine-platform-g1-dsh");
  platform.name = "@clawspine/platform-g1-dsh";
  const rows = [
    { id: "llm-deepseek", disabled: true },
    { id: "clawspine-dsh-adapter", disabled: true },
    { id: "clawspine-dsh-domain-tools", disabled: false },
    { id: "clawspine-mission-operator", disabled: false },
    { id: "clawspine-mission-store-json", ...dynamicRows.find(
      ({ id }) => id === "clawspine-mission-store-json",
    ) },
    ...aiRows,
    platform,
  ];
  const config = join(temporary, "composed.yml");
  writeFileSync(config, stringify(rows), { mode: 0o600 });
  const result = run(verifier, [
    "--config", config,
    "--mission-store", paths.missionStore,
    "--watchdog-socket", paths.watchdogSocket,
    "--mode", "shadow",
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ok, true);
});

test("profile verification rejects a plaintext credential without echoing it", () => {
  const paths = writePatch("shadow");
  const dynamicRows = parse(readFileSync(paths.output, "utf8"));
  const aiRows = parse(readFileSync(resolve(
    playgroundDir,
    "packages/platform-g1-dsh-ai-bundle/cordis.patch.yml",
  ), "utf8"));
  const platform = dynamicRows.find(({ id }) => id === "clawspine-platform-g1-dsh");
  platform.name = "@clawspine/platform-g1-dsh";
  const leaked = `s${"k-"}${"x".repeat(24)}`;
  const rows = [
    { id: "llm-deepseek", disabled: true },
    { id: "clawspine-dsh-adapter", disabled: true },
    { id: "clawspine-dsh-domain-tools", disabled: false },
    { id: "clawspine-mission-operator", disabled: false },
    dynamicRows.find(({ id }) => id === "clawspine-mission-store-json"),
    ...aiRows,
    platform,
  ];
  rows.find(({ id }) => id === "llm-pi-ai").config.accidental = leaked;
  const config = join(temporary, "leaked.yml");
  writeFileSync(config, stringify(rows), { mode: 0o600 });
  const result = run(verifier, [
    "--config", config,
    "--mission-store", paths.missionStore,
    "--watchdog-socket", paths.watchdogSocket,
    "--mode", "shadow",
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plaintext credential/u);
  assert.equal(result.stderr.includes(leaked), false);
});

function deepseekComposition() {
  const paths = writePatch("shadow", "deepseek");
  const rows = parse(readFileSync(paths.output, "utf8"));
  rows.find(({ id }) => id === "clawspine-platform-g1-dsh").name = "@clawspine/platform-g1-dsh";
  // The disabled Qwen route remains in the upstream bundle after patch merge.
  rows.find(({ id }) => id === "llm-pi-ai").config = { providers: { "dashscope-qwen": { apiKeyEnv: "QWEN_TOKEN_PLAN_CN_API_KEY" } } };
  const config = join(temporary, `deepseek-${Math.random()}.yml`);
  const verify = () => {
    writeFileSync(config, stringify(rows), { mode: 0o600 });
    return run(verifier, ["--provider", "deepseek", "--config", config,
      "--mission-store", paths.missionStore, "--watchdog-socket", paths.watchdogSocket, "--mode", "shadow"]);
  };
  return { paths, rows, verify };
}

test("DeepSeek profile selects the exact native multimodal nonthinking model with bounded role outputs", () => {
  const { paths, rows, verify } = deepseekComposition();
  assert.equal(statSync(paths.output).mode & 0o077, 0);
  const provider = rows.find(({ id }) => id === "llm-deepseek").config;
  assert.equal(provider.apiKeyEnv, "DEEPSEEK_API_KEY");
  assert.equal(provider.thinking, "disabled");
  assert.equal(provider.reasoningEffort, "off");
  assert.deepEqual(provider.models[0].inputModalities, ["text", "image"]);
  assert.equal(rows.find(({ id }) => id === "clawspine-dsh-runtime").config.modelRoles
    .find(({ role }) => role === "fast-safety").maxTokens, 512);
  const platform = rows.find(({ id }) => id === "clawspine-platform-g1-dsh").config;
  assert.equal(platform.safetyReviewTimeoutMs, 10000);
  assert.equal(platform.safetyHrLivenessTimeoutMs, undefined);
  const result = verify();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).modelProviders, ["deepseek-official"]);
  assert.deepEqual(JSON.parse(result.stdout).models, ["deepseek-flash"]);
});

test("DeepSeek verification rejects route, thinking, image capability, budget, and authority drift", () => {
  for (const mutate of [
    (byId) => { byId.get("llm-pi-ai").disabled = false; },
    (byId) => { byId.get("llm-deepseek").config.thinking = "enabled"; },
    (byId) => { byId.get("llm-deepseek").config.models[0].inputModalities = ["text"]; },
    (byId) => { byId.get("llm-deepseek").config.models[0].id = "deepseek-v4.1-flash"; },
    (byId) => { byId.get("llm-deepseek").config.baseURL = "https://unapproved.example"; },
    (byId) => { byId.get("clawspine-dsh-runtime").config.modelRoles[2].maxTokens = 8192; },
    (byId) => { byId.get("clawspine-dsh-runtime").config.modelRoles[2].maxTokens = 128; },
    (byId) => { byId.get("clawspine-platform-g1-dsh").config.safetyReviewTimeoutMs = 1000; },
    (byId) => { byId.get("clawspine-platform-g1-dsh").config.safetyHrLivenessTimeoutMs = 10000; },
  ]) {
    const { rows, verify } = deepseekComposition();
    mutate(new Map(rows.map((row) => [row.id, row])));
    assert.notEqual(verify().status, 0);
  }
});

test("DeepSeek profile rejects duplicate rows and any plaintext credential field without echoing its value", () => {
  const duplicate = deepseekComposition();
  duplicate.rows.push({ ...duplicate.rows.find(({ id }) => id === "llm-deepseek") });
  assert.match(duplicate.verify().stderr, /duplicate DSH row/u);
  const secret = deepseekComposition();
  secret.rows.find(({ id }) => id === "llm-deepseek").config.apiKey = "must-never-be-printed";
  const result = secret.verify();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plaintext credential/u);
  assert.doesNotMatch(result.stderr + result.stdout, /must-never-be-printed/u);
});
