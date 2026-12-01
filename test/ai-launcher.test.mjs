import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = resolve(repoDir, "scripts/launch_dsh_isaac_ai.sh");
const orchestrator = resolve(repoDir, "scripts/validate_dsh_isaac_navigation.sh");
const prepareNativeProfile = resolve(
  repoDir,
  "scripts/validation/prepare_native_profile.mjs",
);

function run(args, environment = {}) {
  const env = { ...process.env, CLAWSPINE_DEEPSEEK_ENV_FILE: "/nonexistent-clawspine-test-private-env", ...environment };
  delete env.QWEN_TOKEN_PLAN_CN_API_KEY;
  delete env.DEEPSEEK_API_KEY;
  return spawnSync(launcher, args, {
    cwd: repoDir,
    env,
    encoding: "utf8",
    timeout: 10_000,
  });
}

function runPnpm(args) {
  const env = { ...process.env, CLAWSPINE_DEEPSEEK_ENV_FILE: "/nonexistent-clawspine-test-private-env" };
  delete env.QWEN_TOKEN_PLAN_CN_API_KEY;
  delete env.DEEPSEEK_API_KEY;
  return spawnSync(
    "corepack",
    ["pnpm@11.7.0", "run", "dsh:isaac-ai", "--", ...args],
    {
      cwd: repoDir,
      env,
      encoding: "utf8",
      timeout: 15_000,
    },
  );
}

test("help documents model routing, hidden credentials, shadow default, and opt-in authority", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  // One route, one model, every semantic role. The help text must not still
  // advertise the retired multi-endpoint layout.
  assert.match(result.stdout, /qwen3[.]6-27b/u);
  assert.match(result.stdout, /DashScope/u);
  assert.match(result.stdout, /--provider qwen\|deepseek/u);
  assert.match(result.stdout, /deepseek-flash/u);
  assert.match(result.stdout, /DEEPSEEK_API_KEY/u);
  assert.doesNotMatch(result.stdout, /qwen3[.]8-max|qwen3[.]6-flash|35b-a3b-safe/u);
  assert.doesNotMatch(result.stdout, /trusted LAN(?! Safeguard\nendpoint is no longer)/u);
  assert.match(result.stdout, /--enable-actuation/u);
  assert.match(result.stdout, /hidden prompt/u);
  assert.match(result.stdout, /10000ms/u);
  // The startup canary must not be confused with the run-time liveness budget.
  assert.match(result.stdout, /startup canary budget/u);
  assert.match(result.stdout, /not synchronously invoked for each actuator command/u);
});

test("dry-run needs no credential and preserves shadow/watchdog authority plans", () => {
  const shadow = run(["--dry-run", "--headless", "--env", "office"]);
  assert.equal(shadow.status, 0, shadow.stderr);
  assert.match(shadow.stdout, /authority mode:\s+shadow/u);
  assert.match(shadow.stdout, /continuously require zero actuator publishers/u);
  assert.doesNotMatch(shadow.stdout + shadow.stderr, /sk-[A-Za-z0-9_.-]+/u);

  const watchdog = run(["--dry-run", "--enable-actuation", "--env", "office"]);
  assert.equal(watchdog.status, 0, watchdog.stderr);
  assert.match(watchdog.stdout, /authority mode:\s+watchdog/u);
  assert.match(watchdog.stdout, /Safe-model HR liveness canary <= 10000ms/u);
});

test("pnpm's forwarded delimiter preserves wrapper-owned dry-run and actuation options", () => {
  const shadow = runPnpm(["--dry-run", "--env", "office"]);
  assert.equal(shadow.status, 0, shadow.stderr);
  assert.match(shadow.stdout, /authority mode:\s+shadow/u);
  assert.doesNotMatch(shadow.stdout + shadow.stderr, /QWEN_TOKEN_PLAN_CN_API_KEY is required/u);

  const watchdog = runPnpm([
    "--dry-run",
    "--enable-actuation",
    "--env",
    "office",
  ]);
  assert.equal(watchdog.status, 0, watchdog.stderr);
  assert.match(watchdog.stdout, /authority mode:\s+watchdog/u);
  assert.match(watchdog.stdout, /Safe-model HR liveness canary <= 10000ms/u);
});

test("non-interactive real launch fails before preflight when the named credential is absent", () => {
  const result = run(["--preflight-only", "--skip-gpu-check"]);
  assert.equal(result.status, 64);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /QWEN_TOKEN_PLAN_CN_API_KEY is required/u);
});

test("DeepSeek is opt-in, advertises only its selected route, and requires its own key", () => {
  const result = run(["--provider", "deepseek", "--dry-run", "--enable-actuation"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /provider\s+deepseek-official\s+https:\/\/api[.]deepseek[.]com/u);
  assert.match(result.stdout, /model\s+deepseek-flash\s+declared text\+image/u);
  assert.match(result.stdout, /credential:\s+DEEPSEEK_API_KEY/u);
  assert.doesNotMatch(result.stdout, /dashscope|qwen3[.]6|QWEN_TOKEN_PLAN_CN_API_KEY/u);
  assert.match(result.stdout, /authority mode:\s+watchdog/u);
  const missing = run(["--provider", "deepseek", "--preflight-only"]);
  assert.equal(missing.status, 64);
  assert.match(missing.stderr, /DEEPSEEK_API_KEY is required/u);
  assert.equal(missing.stdout, "");
  const invalid = run(["--provider", "unknown", "--dry-run"]);
  assert.equal(invalid.status, 64);
  assert.match(invalid.stderr, /--provider must be qwen or deepseek/u);
});

test("traced DeepSeek dry-run never prints either inherited provider credential", () => {
  const result = spawnSync("bash", ["-x", launcher, "--provider", "deepseek", "--dry-run"], {
    cwd: repoDir,
    env: { ...process.env, DEEPSEEK_API_KEY: "fake-deepseek-not-public", QWEN_TOKEN_PLAN_CN_API_KEY: "fake-qwen-not-public" },
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /fake-deepseek-not-public|fake-qwen-not-public/u);
});

test("source contract keeps the credential away from Isaac/build children and gates actuation", () => {
  const wrapper = readFileSync(launcher, "utf8");
  const source = readFileSync(orchestrator, "utf8");
  assert.match(wrapper, /CLAWSPINE_LAUNCH_KIND=ai/u);
  assert.match(wrapper, /CLAWSPINE_AI_ENABLE_ACTUATION/u);
  assert.match(source, /unset QWEN_TOKEN_PLAN_CN_API_KEY/u);
  assert.match(source, /export "\$ai_key_env=\$ai_api_key"[\s\S]*start_process dsh/u);
  assert.match(source, /start_process dsh[\s\S]*unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY/u);
  assert.match(wrapper, /unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY/u);
  assert.match(source, /scripts\/ai\/write_profile_patch[.]mjs"\s+\\\s+--provider "\$ai_provider"/u);
  assert.match(source, /scripts\/ai\/verify_profile[.]mjs"\s+\\\s+--provider "\$ai_provider"/u);
  assert.match(source, /safety_canary_ms[\s\S]*-gt 10000[\s\S]*refusing actuator authority/u);
  assert.match(source, /Number[.]isSafeInteger\(check\?\.durationMs\)/u);
  assert.ok(source.indexOf("unset QWEN_TOKEN_PLAN_CN_API_KEY DEEPSEEK_API_KEY") < source.indexOf('repo_dir="$(cd'),
    "credentials must be stripped before even the initial dirname process");
  assert.match(source, /profile_owner_marker[\s\S]*refusing to claim non-empty unowned profile directory/u);
  assert.match(wrapper, /set \+x/u);
  assert.match(source, /set \+x/u);
  assert.match(source, /watch-publishers[\s\S]*authority_guard_started=true/u);
  assert.match(source, /require_authority_guard_alive[\s\S]*signal_authority_drift_emergency/u);
  assert.match(wrapper, /flock -n -E 75 --close "\$ai_state_lock"/u);
  assert.match(source, /CLAWSPINE_AI_LOCK_HOLDER_PID[\s\S]*wrapper lock holder/u);
  assert.match(source, /state lock descriptor leaked into orchestrator/u);
  assert.match(source, /signal_authority_drift_emergency[\s\S]*safe-stop dsh isaac/u);

  const guardReady = source.indexOf("attach_observation authorityGuardReady");
  const browserOpen = source.indexOf('xdg-open "$web_url"');
  assert.ok(guardReady >= 0 && browserOpen > guardReady, "browser must open only after the guard is ready");
});

test("outer --close lock is released while a browser-like descendant remains alive", () => {
  const directory = mkdtempSync(join(tmpdir(), "clawspine-ai-lock-close-"));
  const lock = join(directory, "state.lock");
  const childPidFile = join(directory, "descendant.pid");
  let childPid;
  try {
    const holder = spawnSync(
      "flock",
      [
        "-n",
        "-E",
        "75",
        "--close",
        lock,
        "bash",
        "-c",
        `
          set -euo pipefail
          lock="$1"
          child_pid_file="$2"
          holder_has_lock=false
          for descriptor in /proc/$PPID/fd/*; do
            [[ "$(readlink -f "$descriptor" 2>/dev/null || true)" == "$lock" ]] \
              && holder_has_lock=true
          done
          [[ "$holder_has_lock" == true ]]
          for descriptor in /proc/$$/fd/*; do
            [[ "$(readlink -f "$descriptor" 2>/dev/null || true)" != "$lock" ]]
          done
          sleep 30 >/dev/null 2>&1 &
          printf "%s" "$!" >"$child_pid_file"
        `,
        "clawspine-lock-test",
        lock,
        childPidFile,
      ],
      { encoding: "utf8", stdio: "ignore", timeout: 5_000 },
    );
    assert.equal(holder.status, 0);
    childPid = Number.parseInt(readFileSync(childPidFile, "utf8"), 10);
    assert.ok(Number.isSafeInteger(childPid) && childPid > 1);
    process.kill(childPid, 0);

    const reacquired = spawnSync("flock", ["-n", lock, "true"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(reacquired.status, 0, "unmanaged descendant must not retain the state lock");
  } finally {
    if (Number.isSafeInteger(childPid)) {
      try {
        process.kill(childPid, "SIGTERM");
      } catch {}
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("one full-session state lock excludes a concurrent AI launcher", async (t) => {
  // The launcher refuses a launch for several reasons, all exit 75, and the
  // "a LeggedLab sim is already running" guard runs *before* the state lock on
  // purpose. With a live stack on this host that earlier guard answers first, so
  // this assertion cannot observe what it is about, and a plain failure would
  // look like a regression in the lock.
  const simRunning = spawnSync("pgrep", ["-f", "[l]egged_lab/scripts/play_ros[.]py"], {
    encoding: "utf8",
  }).status === 0;
  if (simRunning) {
    t.skip("a LeggedLab play_ros process is running; its earlier exit-75 guard pre-empts the state lock");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "clawspine-ai-lock-"));
  const lock = join(directory, ".clawspine-ai-launch.lock");
  const ready = join(directory, "holder-ready");
  const holder = spawn(
    "flock",
    ["-n", lock, "bash", "-c", 'printf ready >"$1"; sleep 2', "_", ready],
    { stdio: "ignore" },
  );
  try {
    for (let attempt = 0; attempt < 100 && !existsSync(ready); attempt += 1) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    assert.equal(existsSync(ready), true, "test lock holder did not become ready");
    const result = spawnSync(
      launcher,
      ["--state-dir", directory, "--preflight-only", "--skip-gpu-check"],
      {
        cwd: repoDir,
        env: { ...process.env, QWEN_TOKEN_PLAN_CN_API_KEY: "test-only-not-a-real-key" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.equal(result.status, 75);
    assert.match(result.stderr, /another launch owns the persistent state/u);
    assert.doesNotMatch(result.stdout + result.stderr, /test-only-not-a-real-key/u);
  } finally {
    if (holder.exitCode === null) {
      const exited = new Promise((resolvePromise) => holder.once("exit", resolvePromise));
      holder.kill("SIGTERM");
      await exited;
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("credential-like arguments are rejected without echoing their values, even after --", () => {
  for (const args of [
    ["--token=must-not-appear"],
    ["--", "--api-key=must-not-appear"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 64);
    assert.match(result.stderr, /credentials are never accepted/u);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /must-not-appear/u);
  }

  const traced = spawnSync("bash", ["-x", launcher, "--token=trace-must-not-appear"], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(traced.status, 64);
  assert.doesNotMatch(`${traced.stdout}\n${traced.stderr}`, /trace-must-not-appear/u);
});

test("launcher-owned native profile is reusable only when its exact secure contents remain intact", () => {
  const directory = mkdtempSync(join(tmpdir(), "clawspine-native-profile-"));
  const workspace = join(directory, "pnpm-workspace.yaml");
  try {
    const first = spawnSync("node", [prepareNativeProfile, workspace], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);

    const second = spawnSync(
      "node",
      [prepareNativeProfile, "--reuse-exact", workspace],
      { encoding: "utf8" },
    );
    assert.equal(second.status, 0, second.stderr);

    chmodSync(workspace, 0o644);
    const unsafeMode = spawnSync(
      "node",
      [prepareNativeProfile, "--reuse-exact", workspace],
      { encoding: "utf8" },
    );
    assert.equal(unsafeMode.status, 73);

    chmodSync(workspace, 0o600);
    writeFileSync(workspace, "packages: ['unexpected']\n", { mode: 0o600 });
    const drifted = spawnSync(
      "node",
      [prepareNativeProfile, "--reuse-exact", workspace],
      { encoding: "utf8" },
    );
    assert.equal(drifted.status, 73);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
