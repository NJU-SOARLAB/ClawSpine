import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { after, test } from "node:test";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = resolve(repoDir, "scripts/validate_dsh_isaac_navigation.sh");
const rosProbe = resolve(repoDir, "scripts/validation/ros_probe.py");
const authorityCleanupGuard = resolve(
  repoDir,
  "scripts/validation/authority_cleanup_guard.sh",
);
const temporary = mkdtempSync(join(tmpdir(), "clawspine-isaac-launcher-test-"));
const require = createRequire(resolve(repoDir, "packages/dsh-bundle/package.json"));
const { parse } = require("yaml");

after(() => rmSync(temporary, { recursive: true, force: true }));

function run(args) {
  return spawnSync("bash", [launcher, ...args], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 10_000,
    env: { ...process.env, TZ: "UTC" },
  });
}

test("help documents the isolated safe acceptance surface", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--dry-run/);
  assert.match(result.stdout, /--ros-domain-id/);
  assert.match(result.stdout, /--checkpoint/);
  assert.match(result.stdout, /DeepSeek Harness is only the provider-neutral Agent framework/);
  assert.match(result.stdout, /validation-result[.]json/);
});

test("help documents the selectable low-level controller", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--controller KIND/);
  assert.match(result.stdout, /NVIDIA GEAR SONIC/);
  assert.match(result.stdout, /--sonic-deploy-dir/);
});

test("real camera launch does not silently inject demo obstacles into the chosen USD", () => {
  const source = readFileSync(launcher, "utf8");
  assert.match(source, /for required_flag in --camera --no-scene --env-usd --real-time;/);
  assert.match(source, /isaac_args=\([\s\S]*?--camera\n\s+--no-scene\n\s+--real-time/);
});

test("clear_room selects the self-contained floor-level navigation fixture", () => {
  const result = run(["--dry-run", "--env", "clear_room"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /playground\/test\/fixtures\/clear-navigation-room[.]usda/);
});

test("rejects an unsupported controller before any process starts", () => {
  const result = run(["--controller", "mujoco", "--dry-run"]);
  assert.equal(result.status, 64);
  assert.match(result.stderr, /--controller must be cmd_vel or sonic/);
});

test("the SONIC dry-run plan states the real actuator surface and stop condition", () => {
  const result = run(["--dry-run", "--controller", "sonic"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /controller:\s+sonic/);
  assert.match(result.stdout, /actuator surface: ControlPolicy\/upper_body_pose/);
  assert.match(result.stdout, /require zero publishers on ControlPolicy\/upper_body_pose/);
  assert.match(result.stdout, /--controller sonic\) and require one unique publisher/);
  assert.match(result.stdout, /zero navigate_cmd goal inside the WALK height band/);
  // The velocity-controller surface must not appear on the SONIC plan at all.
  assert.doesNotMatch(result.stdout, /require zero publishers on \/g1\/cmd_vel/);
});

test("the default plan keeps the validated velocity-controller surface", () => {
  const result = run(["--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /controller:\s+cmd_vel/);
  assert.match(result.stdout, /require zero publishers on \/g1\/cmd_vel and \/g1\/joint_cmd/);
  assert.doesNotMatch(result.stdout, /ControlPolicy\/upper_body_pose/);
});

test("SONIC preflight gates the policy, planner and Isaac runner artifacts", () => {
  const source = readFileSync(launcher, "utf8");
  const preflight = source.indexOf("sonic_preflight() {");
  const gate = source.indexOf('if [[ "$controller" == sonic ]]; then\n    sonic_preflight');

  assert.ok(preflight > 0, "sonic_preflight must exist");
  assert.ok(gate > preflight, "preflight must call sonic_preflight before any process");
  for (const artifact of [
    "model_encoder.onnx model_decoder.onnx observation_config.yaml",
    "planner/target_vel",
    "tools/sonic_isaac/sonic_isaac/isaac_runner.py",
  ]) {
    assert.ok(source.includes(artifact), `sonic preflight must require ${artifact}`);
  }
});

test("SONIC preflight fails fast on an unbuilt or ROS 2-less deployment binary", () => {
  const source = readFileSync(launcher, "utf8");
  const preflight = source.indexOf("sonic_preflight() {");
  const body = source.slice(preflight, source.indexOf("\n}", preflight));

  // Without the SDK the Isaac runner cannot open rt/lowcmd, and without ROS 2
  // linked in the binary there is no consumer for the goals ClawSpine publishes.
  // Both must stop the run in preflight instead of surfacing as a late timeout.
  assert.match(body, /import unitree_sdk2py/);
  assert.match(body, /target\/release\/g1_deploy_onnx_ref/);
  assert.match(body, /grep -qa "ControlPolicy\/upper_body_pose"/);
});

test("every actuator authority probe receives the selected controller", () => {
  const source = readFileSync(launcher, "utf8");
  // Direct invocations plus the long-lived guard, which is built as an args array.
  const direct = source.match(/\$ros_probe" (publishers|wait-safe-stop)/g) ?? [];
  const guard = source.match(/^\s*watch-publishers$/gm) ?? [];
  const probeSites = direct.length + guard.length;
  const controllerArgs = source.match(/--controller "\$controller"/g) ?? [];

  assert.ok(probeSites >= 7, `expected the full probe set, found ${probeSites}`);
  // A probe without the controller would police the wrong topic and let a
  // second publisher onto the real actuator surface unnoticed.
  assert.ok(
    controllerArgs.length >= probeSites,
    `${probeSites} probe sites but only ${controllerArgs.length} controller arguments`,
  );
});

test("pins nested pnpm and the golden G1 checkpoint before starting Isaac", () => {
  const source = readFileSync(launcher, "utf8");
  const pathPin = source.indexOf('export PATH="$pinned_tool_bin:${PATH:-/usr/bin:/bin}"');
  const preflightCall = source.indexOf("\npreflight\n");
  const build = source.indexOf('corepack pnpm@11.7.0 --dir "$repo_dir" build');
  const explicitRun = source.indexOf('--load_run "^${checkpoint_run}$"');
  const explicitCheckpoint = source.indexOf('--checkpoint "^model_${checkpoint_iteration}[.]pt$"');
  const loadedReceipt = source.indexOf(
    'grep -Fq -- "[INFO] Loaded checkpoint: $checkpoint_path"',
  );

  assert.ok(pathPin >= 0 && pathPin < preflightCall, "pinned pnpm must precede preflight/build");
  assert.ok(build > preflightCall, "workspace build must remain an acceptance gate");
  assert.match(source, /2026-02-28_04-28-44\/model_3100[.]pt/);
  assert.match(source, /30e9e8621adca56c902d3c44f1e94cc6c678cf3ed215e86f2f929a8af19177bc/);
  assert.ok(explicitRun > build, "Isaac must receive the pinned run");
  assert.ok(explicitCheckpoint > explicitRun, "Isaac must receive the pinned checkpoint");
  assert.ok(loadedReceipt > explicitCheckpoint, "launcher must verify the runtime load receipt");
});

test("dry-run prints every authority gate without creating its log directory", () => {
  const logDir = join(temporary, "dry-run-must-not-exist");
  const result = run([
    "--dry-run",
    "--ci",
    "--skip-gpu-check",
    "--goal", "0.5,0,30",
    "--env", "simple_room",
    "--ros-domain-id", "142",
    "--log-dir", logDir,
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ROS_DOMAIN_ID:\s+142/);
  assert.match(result.stdout, /require zero publishers/);
  assert.match(result.stdout, /one unique publisher/);
  assert.match(result.stdout, /exact cleanup-probe DDS\/GID match/);
  assert.match(result.stdout, /observe zero Twist \+ stand/);
  assert.match(result.stdout, /Explicit exclusions: Python bridge, legacy Agent core, iPlanner, OpenClaw/);
  assert.equal(existsSync(logDir), false, "dry-run must not create artifacts");
});

test("cleanup establishes exact DDS endpoint discovery before terminating DSH", () => {
  const source = readFileSync(launcher, "utf8");
  const probeStart = source.indexOf("start_process safe-stop");
  const exactMatch = source.indexOf('--match-file "$publishers_dsh_file"', probeStart);
  const readyHandshake = source.indexOf(
    'wait_for_probe_ready_guarded safe-stop "$safe_stop_ready_file"',
    exactMatch,
  );
  const dshStop = source.indexOf("stop_process_guarded dsh 10", readyHandshake);

  assert.ok(probeStart >= 0, "safe-stop observer must start before shutdown");
  assert.ok(exactMatch > probeStart, "observer must require exact watchdog endpoint GIDs");
  assert.ok(readyHandshake > exactMatch, "launcher must await the observer discovery handshake");
  assert.ok(dshStop > readyHandshake, "DSH must remain alive until DDS discovery is stable");

  const probeSource = readFileSync(rosProbe, "utf8");
  const observationWindow = probeSource.indexOf(
    "accept_after_monotonic_ns = time.monotonic_ns()",
  );
  const readyWrite = probeSource.indexOf(
    "atomic_write_json(args.ready_output, discovery)",
    observationWindow,
  );
  assert.ok(observationWindow >= 0, "probe must discard commands received during discovery");
  assert.ok(readyWrite > observationWindow, "observation window must open before READY is published");
  assert.match(probeSource, /received_at_monotonic_ns < accept_after_monotonic_ns/);
});

test("cleanup gives Isaac RTX teardown a bounded natural-exit window", () => {
  const source = readFileSync(launcher, "utf8");
  assert.match(source, /stop_process isaac 60/);
  assert.match(source, /a SIGKILL after 60 seconds still fails cleanup/);
});

test("a long-lived exact-GID guard covers navigation and interactive inspection", () => {
  const source = readFileSync(launcher, "utf8");
  const dshSnapshot = source.indexOf("attach_observation publishersWithDsh");
  const guardStart = source.indexOf("start_process authority-guard", dshSnapshot);
  const guardReady = source.indexOf(
    "wait_for_probe_ready authority-guard",
    guardStart,
  );
  const interactive = source.indexOf("wait_for_operator_stop", guardReady);
  const cleanupStop = source.indexOf("stop_process authority-guard 3");

  assert.ok(dshSnapshot >= 0 && guardStart > dshSnapshot);
  assert.ok(guardReady > guardStart, "interactive use must wait for stable exact endpoints");
  assert.ok(interactive > guardReady, "operator wait must start only after the guard is live");
  assert.ok(cleanupStop > 0, "cleanup must stop its owned read-only guard");
  assert.match(source, /require_authority_guard_alive[\s\S]*signal_authority_drift_emergency/u);

  const cleanupStart = source.indexOf("cleanup_all() {");
  const safeStopStart = source.indexOf("start_process safe-stop", cleanupStart);
  const guardedReady = source.indexOf("wait_for_probe_ready_guarded safe-stop", safeStopStart);
  const guardedDshStop = source.indexOf("stop_process_guarded dsh", guardedReady);
  const guardedObservation = source.indexOf("wait_for_process_guarded safe-stop", guardedDshStop);
  assert.ok(safeStopStart > cleanupStart);
  assert.ok(guardedReady > safeStopStart, "safe-stop discovery wait must poll the guard");
  assert.ok(guardedDshStop > guardedReady, "DSH shutdown must remain guard-aware");
  assert.ok(guardedObservation > guardedDshStop, "safe-stop observation must poll the guard");
  assert.match(source, /sleep 0[.]05/u);

  const probeSource = readFileSync(rosProbe, "utf8");
  assert.match(probeSource, /def watch_publishers\(/u);
  assert.match(probeSource, /"status": "authority-drift"/u);
  assert.match(probeSource, /--match-file/u);
});

test("guard drift during the cleanup safe-stop wait aborts DSH and Isaac without touching watchdog", () => {
  const directory = join(temporary, "guarded-cleanup-drift");
  mkdirSync(directory);
  const harness = String.raw`
set -euo pipefail
source "$1"
probe_dir="$2"

start_managed() {
  local marker="$1"
  setsid bash -c '
    marker="$1"
    trap '\''printf term >"$marker"; exit 0'\'' TERM
    while true; do sleep 0.05; done
  ' clawspine-managed "$marker" >/dev/null 2>&1 &
  printf '%s' "$!"
}

safe_pid="$(start_managed "$probe_dir/safe-stop.term")"
dsh_pid="$(start_managed "$probe_dir/dsh.term")"
isaac_pid="$(start_managed "$probe_dir/isaac.term")"
watchdog_pid="$(start_managed "$probe_dir/watchdog.term")"

( sleep 0.20; exit 23 ) &
guard_pid="$!"
started_ms="$(date +%s%3N)"
status=0
while true; do
  if clawspine_abort_groups_if_guard_exited \
    "$guard_pid" \
    "$safe_pid" "$safe_pid" \
    "$dsh_pid" "$dsh_pid" \
    "$isaac_pid" "$isaac_pid"; then
    sleep 0.02
  else
    status=$?
    break
  fi
done
elapsed_ms=$(( $(date +%s%3N) - started_ms ))

deadline=$((SECONDS + 2))
while ((SECONDS <= deadline)); do
  [[ -f "$probe_dir/safe-stop.term" \
    && -f "$probe_dir/dsh.term" \
    && -f "$probe_dir/isaac.term" ]] && break
  sleep 0.02
done

[[ "$status" -eq 125 ]]
[[ "$elapsed_ms" -lt 1500 ]]
[[ -f "$probe_dir/safe-stop.term" ]]
[[ -f "$probe_dir/dsh.term" ]]
[[ -f "$probe_dir/isaac.term" ]]
kill -0 "$watchdog_pid"
[[ ! -f "$probe_dir/watchdog.term" ]]
kill -TERM -- "-$watchdog_pid"
wait "$watchdog_pid" 2>/dev/null || true
printf 'abort_ms=%s watchdog_last=true\n' "$elapsed_ms"
`;
  const result = spawnSync(
    "bash",
    ["-c", harness, "clawspine-cleanup-test", authorityCleanupGuard, directory],
    { cwd: repoDir, encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /abort_ms=[0-9]+ watchdog_last=true/u);
});

test("accepts pnpm's forwarded argument delimiter", () => {
  const logDir = join(temporary, "delimited-dry-run-must-not-exist");
  const result = run(["--", "--dry-run", "--log-dir", logDir]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /ClawSpine DSH \+ Isaac navigation validation plan/);
  assert.equal(existsSync(logDir), false, "delimited dry-run must not create artifacts");
});

test("bounded acceptance rejects an oversized body-relative goal before preflight", () => {
  const result = run(["--dry-run", "--goal", "0.8,0,0"]);
  assert.equal(result.status, 64);
  assert.match(result.stderr, /goal exceeds acceptance bounds/);
});

test("non-empty log directory is rejected before GPU or ROS preflight", () => {
  const logDir = join(temporary, "occupied");
  mkdirSync(logDir);
  writeFileSync(join(logDir, "user-owned.txt"), "sentinel\n");
  const result = run([
    "--preflight-only",
    "--skip-gpu-check",
    "--no-browser",
    "--log-dir", logDir,
  ]);
  assert.equal(result.status, 73);
  assert.match(result.stderr, /--log-dir must be new or empty/);
  assert.equal(
    existsSync(join(logDir, "user-owned.txt")),
    true,
    "launcher must preserve user-owned log contents",
  );
});

test("a preflight failure does not claim a nonexistent result artifact", () => {
  const logDir = join(temporary, "failed-preflight");
  const result = run([
    "--preflight-only",
    "--skip-gpu-check",
    "--ci",
    "--legged-lab-dir", join(temporary, "missing-legged-lab"),
    "--log-dir", logDir,
  ]);
  assert.notEqual(result.status, 0);
  assert.equal(existsSync(join(logDir, "result.json")), false);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /result=.*result[.]json/);
  assert.match(`${result.stdout}\n${result.stderr}`, /FAIL before result initialization/);
});

test("dynamic profile patch and dump verifier preserve the complete watchdog authority", () => {
  const directory = join(temporary, "profile-contract");
  mkdirSync(directory);
  const patchPath = join(directory, "cordis.patch.yml");
  const resultPath = join(directory, "navigation-result.json");
  const socketPath = join(directory, "watchdog.sock");
  const writePatch = spawnSync("node", [
    resolve(repoDir, "scripts/validation/write_profile_patch.mjs"),
    "--output", patchPath,
    "--result-path", resultPath,
    "--watchdog-socket", socketPath,
    "--goal-x", "0.5",
    "--goal-y", "0",
    "--goal-turn", "30",
    "--deadline-ms", "120000",
    "--startup-timeout-ms", "120000",
  ], { cwd: repoDir, encoding: "utf8" });
  assert.equal(writePatch.status, 0, writePatch.stderr);
  const patch = parse(readFileSync(patchPath, "utf8"));
  const validation = patch.find(({ id }) => id === "clawspine-platform-g1-dsh-validation");
  const target = patch.find(({ id }) => id === "clawspine-platform-g1-dsh-validation-target");
  const missionStore = patch.find(({ id }) => id === "clawspine-mission-store-json");
  assert.equal(missionStore.config.path, join(directory, "mission-store.json"));
  assert.equal(missionStore.config.completedRetention, 1_000);
  assert.equal(validation.config.robotId, "g1-unit-01");
  assert.equal(validation.config.sensorRefreshMs, 50);
  assert.equal(target.config.mode, "watchdog");
  assert.equal(target.config.safetyAgentPluginId, "hr-safeguard");
  assert.deepEqual(target.config.agents, [
    { pluginId: "mission-operator", mode: "restore-or-create" },
    { pluginId: "mission-agent", mode: "restore-or-create" },
    { pluginId: "hr-safeguard", mode: "restore-or-create" },
    { pluginId: "hr-maintenance", mode: "restore-or-create" },
    { pluginId: "hr-navigation", mode: "restore-or-create" },
    { pluginId: "vision-observer", mode: "restore-or-create" },
  ]);
  assert.equal(target.config.principals.length, 3);
  assert.deepEqual(target.config.principals[0].toolAllowlist, [
    "read_health_metrics", "idle_robot",
  ]);
  assert.deepEqual(target.config.principals[1].toolAllowlist, [
    "read_camera", "read_depth", "read_pose", "walk", "turn", "idle_robot",
  ]);
  assert.deepEqual(target.config.principals[2].toolAllowlist, [
    "read_camera", "read_depth", "read_pose",
  ]);

  const composed = [
    { id: "clawspine-dsh-adapter", disabled: true },
    { id: "clawspine-hr-safeguard", name: "@clawspine/hr-safeguard" },
    { id: "clawspine-hr-maintenance", name: "@clawspine/hr-maintenance" },
    { id: "clawspine-hr-navigation", name: "@clawspine/hr-navigation" },
    { id: "clawspine-mission-agent", name: "@clawspine/mission-agent" },
    {
      id: "clawspine-mission-store-json",
      name: "@clawspine/mission-store-json",
      config: missionStore.config,
    },
    { id: "clawspine-dsh-domain-tools", disabled: false },
    {
      id: "clawspine-mission-operator",
      name: "@clawspine/mission-operator",
      disabled: false,
    },
    { id: "clawspine-platform-g1-dsh", name: "@clawspine/platform-g1-dsh", disabled: true },
    { id: "llm-deepseek", disabled: true },
    { id: "llm-pi-ai", config: { providers: {} } },
    { id: "ui-conversation", name: "@deepseek-ai/dsh-client-ui-conversation" },
    { id: "ui-trajectory", name: "@deepseek-ai/dsh-client-ui-trajectory" },
    {
      id: "clawspine-dsh-ui",
      name: "@clawspine/dsh-ui",
      config: { ttlMs: 60_000, maxTtlMs: 60_000 },
    },
    {
      id: "clawspine-dsh-runtime",
      config: {
        modelRoles: [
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
        ],
      },
    },
    { ...validation, name: "@clawspine/platform-g1-dsh-validation" },
    { ...target, name: "@clawspine/platform-g1-dsh" },
  ];
  const dumpPath = join(directory, "dsh-config.yml");
  writeFileSync(dumpPath, `${JSON.stringify(composed, null, 2)}\n`);
  const verifyArguments = [
    resolve(repoDir, "scripts/validation/verify_profile.mjs"),
    "--config", dumpPath,
    "--result-path", resultPath,
    "--watchdog-socket", socketPath,
    "--goal-x", "0.5",
    "--goal-y", "0",
    "--goal-turn", "30",
  ];
  const valid = spawnSync("node", verifyArguments, { cwd: repoDir, encoding: "utf8" });
  assert.equal(valid.status, 0, valid.stderr);

  composed.at(-1).config = { watchdogSocketPath: socketPath };
  writeFileSync(dumpPath, `${JSON.stringify(composed, null, 2)}\n`);
  const incomplete = spawnSync("node", verifyArguments, { cwd: repoDir, encoding: "utf8" });
  assert.notEqual(incomplete.status, 0, "partial target config must fail closed");
});
