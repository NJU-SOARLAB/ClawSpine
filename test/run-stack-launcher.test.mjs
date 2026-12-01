import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const launcher = resolve(repoDir, "scripts/run_stack.sh");
const source = readFileSync(launcher, "utf8");

function run(args, environment = {}) {
  const env = { ...process.env, ...environment };
  delete env.QWEN_TOKEN_PLAN_CN_API_KEY;
  return spawnSync("bash", [launcher, ...args], {
    cwd: repoDir,
    env,
    encoding: "utf8",
    timeout: 20_000,
  });
}

test("the launcher exists, parses, and is registered as pnpm stack", () => {
  assert.ok(existsSync(launcher), "scripts/run_stack.sh must exist");
  const parsed = spawnSync("bash", ["-n", launcher], { encoding: "utf8" });
  assert.equal(parsed.status, 0, parsed.stderr);
  const manifest = JSON.parse(readFileSync(resolve(repoDir, "package.json"), "utf8"));
  assert.equal(manifest.scripts.stack, "bash scripts/run_stack.sh");
});

test("help states that the operator is the only source of motion", () => {
  const result = run(["--help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /No robot command is issued by this script/);
  assert.match(result.stdout, /you drive the robot from the Web UI/);
  assert.match(result.stdout, /--controller cmd_vel\|sonic/);
  assert.match(result.stdout, /--shadow/);
  // The credential policy must be restated here, not only in the delegate.
  assert.match(result.stdout, /never accepted as a command-line argument/);
});

test("every scripted-goal option is refused rather than forwarded", () => {
  for (const option of ["--goal", "--goal-x", "--goal-y", "--goal-turn"]) {
    const result = run([option, "0.5"]);
    assert.equal(result.status, 64, `${option} must be rejected: ${result.stderr}`);
    assert.match(result.stderr, /never issues a robot command/);
    assert.match(result.stderr, /validate_dsh_isaac_navigation\.sh/);
  }
});

test("credentials are never accepted on the command line", () => {
  for (const option of ["--api-key", "--key=secret", "--token", "--credential"]) {
    const result = run([option, "unused"]);
    assert.equal(result.status, 64, `${option} must be rejected`);
    assert.match(result.stderr, /credentials are never accepted on the command line/);
  }
});

test("--enable-actuation is refused because authority is the default here", () => {
  const result = run(["--enable-actuation"]);
  assert.equal(result.status, 64);
  assert.match(result.stderr, /--shadow to run read-only/);
});

test("an unsupported controller fails closed", () => {
  const result = run(["--controller", "mujoco"]);
  assert.equal(result.status, 64);
  assert.match(result.stderr, /--controller must be cmd_vel or sonic/);
  const missing = run(["--controller"]);
  assert.equal(missing.status, 64);
  assert.match(missing.stderr, /requires a value/);
});

test("the dry run grants actuator authority and injects no goal", () => {
  const result = run(["--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /authority:\s+watchdog actuator authority/);
  assert.match(output, /commands:\s+none injected/);
  assert.match(output, /authority mode:\s+watchdog/);
  assert.doesNotMatch(output, /--goal/);
});

test("--shadow reaches the delegate as a read-only plan", () => {
  const result = run(["--dry-run", "--shadow"]);
  assert.equal(result.status, 0, result.stderr);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /authority:\s+shadow \(read-only\)/);
  assert.match(output, /authority mode:\s+shadow/);
});

test("the selected controller reaches the delegate plan", () => {
  const velocity = run(["--dry-run"]);
  assert.match(`${velocity.stdout}${velocity.stderr}`, /controller:\s+cmd_vel/);
  const sonic = run(["--dry-run", "--controller", "sonic"]);
  assert.equal(sonic.status, 0, sonic.stderr);
  const output = `${sonic.stdout}${sonic.stderr}`;
  assert.match(output, /controller:\s+sonic/);
});

test("a dry run reports missing SONIC prerequisites instead of exiting early", () => {
  // The whole point of --dry-run is one pass that names everything missing, so
  // an unbuilt SONIC must not short-circuit the rest of the plan.
  const result = run(["--dry-run", "--controller", "sonic"]);
  assert.equal(result.status, 0, result.stderr);
  const output = `${result.stdout}${result.stderr}`;
  if (/WOULD FAIL/.test(output)) {
    assert.match(output, /SONIC/);
    assert.match(output, /input-type ros2|not built|is missing/);
  }
  // Either way the delegate plan is still printed.
  assert.match(output, /Ordered gates \(no processes are started in --dry-run\)/);
});

test("a dry run starts nothing and touches neither GPU nor network", () => {
  const result = run(["--dry-run"]);
  const output = `${result.stdout}${result.stderr}`;
  assert.match(output, /no GPU is freed, no preflight network call is made, nothing starts/);
  assert.match(output, /no processes are started in --dry-run/);
});

test("the live path gates VRAM, the Isaac environment, and the Safeguard endpoint", () => {
  // These gates must run before the delegate prompts for a credential;
  // asserting on the source keeps the ordering guarantee under test without
  // starting Isaac.
  const liveBlock = source.slice(source.indexOf('if [[ "$dry_run" == true ]]'));
  const order = ["release_ollama", "check_gpu", "check_isaac_env", "check_sonic", "check_safeguard_endpoint"];
  let cursor = -1;
  for (const gate of order) {
    const at = liveBlock.indexOf(`${gate}\n`);
    assert.ok(at > cursor, `${gate} must run, in order, on the live path`);
    cursor = at;
  }
  const delegateAt = liveBlock.indexOf('exec "$ai_launcher"', cursor);
  assert.ok(delegateAt > cursor, "the delegate must be exec'd only after every gate");
});

test("the VRAM gate refuses to start instead of letting Isaac fail late", () => {
  const result = run(["--min-free-gpu", "99999999", "--keep-gpu"]);
  // Exit 75 (EX_TEMPFAIL) when the host simply lacks headroom right now.
  assert.equal(result.status, 75, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /MiB VRAM free/);
  assert.match(result.stderr, /lower --min-free-gpu/);
  const bad = run(["--min-free-gpu", "lots"]);
  assert.equal(bad.status, 64);
  assert.match(bad.stderr, /--min-free-gpu must be an integer/);
});

const modelProbe = source.slice(
  source.indexOf("check_safeguard_endpoint() {"),
  source.indexOf("check_sonic() {"),
);

test("a failing probe reports its gate instead of tripping set -e", () => {
  // Regression: `response="$(curl ...)"` as a bare statement made `set -e` exit
  // the script with curl's status before the gate could print anything, so an
  // operator saw a silent failure where a remedy belonged.
  assert.match(source, /^set -euo pipefail$/m);
  assert.ok(modelProbe.length > 0, "check_safeguard_endpoint must exist");
  assert.match(modelProbe, /if response="\$\(curl/, "the probe assignment must be an if condition");
  assert.doesNotMatch(
    modelProbe,
    /^\s*response="\$\(curl[^\n]*\)"\s*$/m,
    "a bare failing assignment would exit before the gate speaks",
  );
  assert.match(modelProbe, /fails closed without it/);
  assert.match(modelProbe, /in --shadow as well/);
});

test("the model route is read from the canary, never restated", () => {
  // A preflight that can disagree with the authoritative canary is worse than
  // no preflight, so the endpoint, model id and credential env name must have
  // exactly one definition.
  assert.match(source, /DASHSCOPE_QWEN_ENDPOINT/);
  assert.match(source, /DASHSCOPE_QWEN_MODEL/);
  assert.match(source, /QWEN_TOKEN_PLAN_KEY_ENV/);
  assert.match(source, /scripts\/ai\/qwen_openai_canary\.mjs/);
  assert.doesNotMatch(source, /qwen3\.\d+-\d+b/, "no hardcoded model id belongs here");
  assert.doesNotMatch(
    source,
    /https:\/\/dashscope[^\n]*compatible-mode/,
    "no hardcoded endpoint belongs here",
  );
  // The resolver must fail closed rather than probing an empty URL.
  assert.match(source, /missing export \$\{name\}|missing export/);
  assert.match(source, /cannot read the model route/);
});

test("reading the canary's constants must not execute its CLI", () => {
  // Regression: the resolver passed the module path as argv[1], which is exactly
  // what the canary's self-execution guard compares against, so merely reading
  // three constants ran the live credentialed canary. With a key in the
  // environment that polluted stdout; without one it exited non-zero. Either
  // way the launcher reported "cannot read the model route".
  const resolver = source.slice(
    source.indexOf("resolve_model_route() {"),
    source.indexOf("model_endpoint="),
  );
  assert.match(resolver, /CLAWSPINE_CANARY_MODULE=/, "the path must travel in the environment");
  assert.match(resolver, /process\.env\.CLAWSPINE_CANARY_MODULE/);
  assert.doesNotMatch(resolver, /process\.argv\[1\]/, "argv[1] would trip the self-exec guard");
  assert.doesNotMatch(
    resolver,
    /' +"\$repo_dir\/scripts\/ai\/qwen_openai_canary\.mjs"/,
    "the module path must not be a positional argument to node -e",
  );

  // And prove it against the real module, with and without a credential.
  const module = resolve(repoDir, "scripts/ai/qwen_openai_canary.mjs");
  const read = (extraEnv) => {
    const env = { ...process.env, CLAWSPINE_CANARY_MODULE: module, ...extraEnv };
    if (extraEnv.QWEN_TOKEN_PLAN_CN_API_KEY === undefined) delete env.QWEN_TOKEN_PLAN_CN_API_KEY;
    return spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      'const m = await import(process.env.CLAWSPINE_CANARY_MODULE);'
      + 'process.stdout.write(`${m.DASHSCOPE_QWEN_ENDPOINT}\\n${m.DASHSCOPE_QWEN_MODEL}\\n${m.QWEN_TOKEN_PLAN_KEY_ENV}\\n`);',
    ], { env, encoding: "utf8", timeout: 20_000 });
  };
  for (const extraEnv of [{}, { QWEN_TOKEN_PLAN_CN_API_KEY: "not-a-real-key-and-never-used" }]) {
    const result = read(extraEnv);
    assert.equal(result.status, 0, `importing the canary must not fail: ${result.stderr}`);
    const lines = result.stdout.trim().split("\n");
    assert.equal(lines.length, 3, `expected exactly three constants, got: ${result.stdout}`);
    assert.match(lines[0], /^https:\/\//u);
    assert.equal(lines[2], "QWEN_TOKEN_PLAN_CN_API_KEY");
    // No canary receipt, so no network call was made on import.
    assert.doesNotMatch(result.stdout, /"protocol"|"checks"/u);
  }
});

test("a rejected credential is diagnosed separately from an unreachable route", () => {
  // These are entirely different remedies; blurring them sends the operator to
  // debug the network when the key is simply wrong.
  assert.match(modelProbe, /401\|403\)/, "401/403 needs its own branch");
  assert.match(modelProbe, /rejected the credential in \$key_env/);
  assert.match(modelProbe, /this is the key itself, not the network/);
  assert.match(modelProbe, /did not answer its model catalog/);
});

test("a catalog missing the bound model fails before Isaac boots", () => {
  assert.match(modelProbe, /catalog.*\$model_id|\$model_id.*catalog/su);
  assert.match(modelProbe, /does not list \$model_id/);
  assert.match(modelProbe, /every semantic model role is bound to/);
});

test("the probe is skipped, not faked, when the credential is absent", () => {
  // The delegate owns the hidden prompt; guessing here would either leak a
  // prompt into this script or report a pass it cannot know.
  assert.match(modelProbe, /model route check deferred/);
  assert.match(modelProbe, /hidden prompt owns it/);
});

test("every hard gate names a remedy, not just a symptom", () => {
  const messages = [...source.matchAll(/gate 69 "([^"]+)"/g)].map(([, message]) => message);
  assert.ok(messages.length >= 2, "expected the SONIC and Safeguard gates");
  for (const message of messages) {
    assert.ok(message.length > 60, `gate message is too terse to act on: ${message}`);
    assert.match(
      message,
      /then retry|Build it|See ClawSpinePlayground/,
      `gate message states no remedy: ${message}`,
    );
  }
});

test("Ollama models are unloaded rather than the daemon stopped", () => {
  assert.match(source, /ollama stop/);
  assert.doesNotMatch(source, /systemctl\s+(stop|disable)\s+ollama/);
  assert.doesNotMatch(source, /pkill[^\n]*ollama/);
  assert.match(source, /Ollama reloads on its next request/);
});
