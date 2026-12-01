import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const launcher = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../scripts/launch_dsh_isaac_ai.sh",
);
const orchestratorSource = readFileSync(
  resolve(dirname(launcher), "validate_dsh_isaac_navigation.sh"),
  "utf8",
);
const exitHandlerStart = orchestratorSource.indexOf("\non_exit() {\n");
const exitHandlerEnd = orchestratorSource.indexOf("\npreflight\n", exitHandlerStart);
assert.ok(exitHandlerStart >= 0 && exitHandlerEnd > exitHandlerStart,
  "cannot locate the production orchestrator exit handler and signal traps");
const productionExitHandler = orchestratorSource.slice(exitHandlerStart, exitHandlerEnd);
const delay = (milliseconds) => new Promise((done) => setTimeout(done, milliseconds));

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

async function waitFor(predicate, message, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message());
    await delay(10);
  }
}

function readPid(directory, name) {
  const pid = Number(readFileSync(join(directory, `${name}.pid`), "utf8"));
  assert.ok(Number.isSafeInteger(pid) && pid > 1, `invalid fixture ${name} PID`);
  return pid;
}

function tryLock(lock) {
  const result = spawnSync("flock", ["-n", "-E", "75", lock, "true"], {
    encoding: "utf8",
    timeout: 2_000,
  });
  assert.ifError(result.error);
  return result.status;
}

// Exercise the actual wrapper AND production exit handler/signal traps without
// importing host, simulator, model-provider, or browser dependencies. Only the
// owned-child cleanup implementation and uninitialized run state are faked.
const fakeOrchestrator = String.raw`#!/usr/bin/env bash
set -euo pipefail
fixture="$CLAWSPINE_SIGNAL_FIXTURE"
lock="$CLAWSPINE_AI_LOCK_PATH"
[[ "$CLAWSPINE_AI_LOCK_HOLDER_PID" == "$PPID" ]]
holder_has_lock=false
for descriptor in /proc/$PPID/fd/*; do
  if [[ "$(readlink -f "$descriptor" 2>/dev/null || true)" == "$lock" ]]; then
    holder_has_lock=true
  fi
done
[[ "$holder_has_lock" == true ]]
for descriptor in /proc/$$/fd/*; do
  [[ "$(readlink -f "$descriptor" 2>/dev/null || true)" != "$lock" ]]
done
printf '%s' "$PPID" >"$fixture/holder.pid"
printf '%s' "$$" >"$fixture/orchestrator.pid"
setsid sleep 60 </dev/null >/dev/null 2>&1 &
owned_a=$!
printf '%s' "$owned_a" >"$fixture/owned-a.pid"
setsid sleep 60 </dev/null >/dev/null 2>&1 &
owned_b=$!
printf '%s' "$owned_b" >"$fixture/owned-b.pid"
# This unmanaged, browser-like descendant deliberately outlives the launcher.
setsid sleep 60 </dev/null >/dev/null 2>&1 &
printf '%s' "$!" >"$fixture/browser.pid"
cleanup_all() {
  printf active >"$fixture/cleanup-active"
  kill -TERM -- "-$owned_a" "-$owned_b" 2>/dev/null
  wait "$owned_a" "$owned_b" 2>/dev/null
  # Keep cleanup observably in progress after owned children have been reaped.
  sleep 0.2
  printf done >"$fixture/cleanup-done"
  rm -- "$fixture/cleanup-active"
}
normal_success=false
run_state_initialized=false
final_result_file="$fixture/nonexistent"
log_dir="$fixture"
log() { :; }
${productionExitHandler}
printf ready >"$fixture/ready"
while true; do
  sleep 0.02
done
`;

for (const [name, status] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  for (const target of ["wrapper", "original process group"]) {
    test(`${name} to ${target} keeps the state lock until detached children finish cleanup`, {
      timeout: 12_000,
    }, async () => {
      const directory = mkdtempSync(join(tmpdir(), "clawspine-ai-signal-"));
      const scripts = join(directory, "scripts");
      const bin = join(directory, "bin");
      const state = join(directory, "state");
      mkdirSync(scripts);
      mkdirSync(bin);
      copyFileSync(launcher, join(scripts, "launch_dsh_isaac_ai.sh"));
      writeFileSync(join(scripts, "validate_dsh_isaac_navigation.sh"), fakeOrchestrator, {
        mode: 0o700,
      });
      // A real simulator elsewhere on the host must not skip or affect this
      // wholly fake launcher regression.
      writeFileSync(join(bin, "pgrep"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
      const env = {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        CLAWSPINE_SIGNAL_FIXTURE: directory,
        QWEN_TOKEN_PLAN_CN_API_KEY: "fixture-only-not-a-real-key",
      };
      delete env.DEEPSEEK_API_KEY;
      const child = spawn("bash", [join(scripts, "launch_dsh_isaac_ai.sh"), "--state-dir", state], {
        env,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      let result;
      let spawnError;
      child.once("error", (error) => { spawnError = error; });
      child.once("exit", (code, exitSignal) => {
        result = {
          code,
          signal: exitSignal,
          cleanupDone: existsSync(join(directory, "cleanup-done")),
          cleanupActive: existsSync(join(directory, "cleanup-active")),
          ownedChildrenAlive: ["owned-a", "owned-b"].some((owned) =>
            existsSync(join(directory, `${owned}.pid`)) && isAlive(readPid(directory, owned))),
        };
      });
      const diagnostics = () => `${name} to ${target}: ${JSON.stringify(result)} ${spawnError ?? ""}\n${output}`;
      try {
        await waitFor(() => existsSync(join(directory, "ready")) || result || spawnError, diagnostics);
        assert.ifError(spawnError);
        assert.equal(result, undefined, diagnostics());
        const lock = join(state, ".clawspine-ai-launch.lock");
        assert.equal(tryLock(lock), 75, "the running orchestrator must hold the state lock");
        const owned = [readPid(directory, "owned-a"), readPid(directory, "owned-b")];
        const browser = readPid(directory, "browser");
        for (const pid of [...owned, browser]) assert.equal(isAlive(pid), true);
        for (const descriptor of readdirSync(`/proc/${browser}/fd`)) {
          let destination;
          try {
            destination = readlinkSync(`/proc/${browser}/fd/${descriptor}`);
          } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
          }
          assert.notEqual(destination, lock, "browser-like descendant inherited the lock descriptor");
        }

        const signalTarget = target === "wrapper" ? child.pid : -child.pid;
        process.kill(signalTarget, name);
        await waitFor(() => existsSync(join(directory, "cleanup-active")) || result, diagnostics);
        assert.equal(result, undefined, `wrapper exited before cleanup finished: ${diagnostics()}`);
        assert.equal(existsSync(join(directory, "cleanup-active")), true, diagnostics());
        assert.equal(tryLock(lock), 75, "cleanup must retain the state lock");
        // A repeated signal interrupts Bash wait again; it must not release the
        // lock or kill the holder while the orchestrator is still cleaning up.
        process.kill(signalTarget, name);
        await delay(30);
        assert.equal(result, undefined, `repeated signal bypassed cleanup: ${diagnostics()}`);
        assert.equal(tryLock(lock), 75, "repeated signals must not release the cleanup lock");
        await waitFor(() => result !== undefined, diagnostics);
        assert.deepEqual(result, {
          code: status,
          signal: null,
          cleanupDone: true,
          cleanupActive: false,
          ownedChildrenAlive: false,
        }, diagnostics());
        for (const pid of owned) assert.equal(isAlive(pid), false, "owned child survived wrapper exit");
        assert.equal(isAlive(browser), true, "fixture browser must still be alive to test lock isolation");
        assert.equal(tryLock(lock), 0, "unmanaged browser must not retain the lock after wrapper exit");
      } finally {
        // Exact fixture PIDs only: failed assertions must never leave a fake
        // detached child or a lock holder behind on the developer's host.
        if (child.pid && !result) {
          signal(child.pid, "SIGTERM");
          await delay(300);
        }
        for (const owned of ["owned-a", "owned-b", "browser"]) {
          if (existsSync(join(directory, `${owned}.pid`))) {
            const pid = readPid(directory, owned);
            signal(-pid, "SIGKILL");
            signal(pid, "SIGKILL");
          }
        }
        for (const name of ["orchestrator", "holder"]) {
          if (existsSync(join(directory, `${name}.pid`))) signal(readPid(directory, name), "SIGKILL");
        }
        if (child.pid && !result) {
          signal(-child.pid, "SIGKILL");
          await waitFor(() => result !== undefined, diagnostics, 2_000);
        }
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
}
