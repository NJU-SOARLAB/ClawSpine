import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { connectDshWeb, dshWebUrlFromOutput, redactDshWebTokens } from "../../scripts/dsh/web-auth.mjs";

const playgroundDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mainRepoDir = resolve(playgroundDir, "..");
const validationBundleDir = resolve(
  playgroundDir,
  "packages/platform-g1-dsh-validation-bundle",
);
const bundleRequire = createRequire(join(validationBundleDir, "package.json"));
const { parseDocument } = bundleRequire("yaml");

const WEB_ROWS = new Map([
  ["web-startup", "@deepseek-ai/dsh-web-app/startup"],
  ["webserver", "@deepseek-ai/dsh-host-webserver"],
  ["web-runtime", "@deepseek-ai/dsh-web-app"],
  ["modules", "@deepseek-ai/dsh-client-modules"],
  ["connection", "@deepseek-ai/dsh-client-connection"],
  ["api-remotes", "@deepseek-ai/dsh-api-remotes"],
  ["cordis-client-runner", "@deepseek-ai/dsh-cordis-client-runner"],
  ["ui-layout", "@deepseek-ai/dsh-client-ui-layout"],
  ["ui-session", "@deepseek-ai/dsh-client-ui-session"],
  ["ui-sidebar", "@deepseek-ai/dsh-client-ui-sidebar"],
  ["ui-conversation", "@deepseek-ai/dsh-client-ui-conversation"],
  ["ui-trajectory", "@deepseek-ai/dsh-client-ui-trajectory"],
]);
const G1_TOPIC_NAMES = [
  "/g1/joint_states",
  "/g1/imu",
  "/g1/battery",
  "/odin1/image_undistort/image_raw",
  "/odin1/depth_img_competetion/image_raw",
  "/odin1/image_undistort/camera_info",
  "/odin1/odometry",
];

test("boots the validation bundle offline with one authority and emits a fetchable terminal result", {
  timeout: 300_000,
}, async () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), "clawspine-validation-smoke-"));
  const dshHome = join(temporaryRoot, "dsh-home");
  const profile = "clawspine-validation-smoke";
  const resultPath = join(temporaryRoot, "navigation-result.json");
  const smokePatch = join(temporaryRoot, "smoke.patch.yml");
  const keepArtifacts = process.env.CLAWSPINE_VALIDATION_SMOKE_KEEP === "1";
  const pinnedPath = `${resolve(mainRepoDir, "scripts/dsh-bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const environment = {
    ...process.env,
    PATH: pinnedPath,
    DSH_HOME: dshHome,
    CLAWSPINE_DSH_PROFILE: profile,
    DSH_TELEMETRY_DISABLED: "1",
  };
  let child;
  let stdout = "";
  let stderr = "";
  let succeeded = false;

  try {
    // Profile packages load their built entrypoints. Build both workspaces so
    // this smoke always exercises the current sources, not stale dist files.
    run("corepack", ["pnpm@11.7.0", "build"], mainRepoDir, environment, 120_000);
    run("corepack", ["pnpm@11.7.0", "build"], playgroundDir, environment, 120_000);

    run("bash", ["scripts/bootstrap_dsh_profile.sh"], mainRepoDir, environment, 120_000);
    addProfilePackages(environment, profile, [
      resolve(playgroundDir, "packages/platform-g1"),
      resolve(playgroundDir, "packages/platform-g1-dsh"),
    ]);
    addProfilePackages(environment, profile, [
      resolve(playgroundDir, "packages/platform-g1-dsh-bundle"),
    ]);
    addProfilePackages(environment, profile, [
      resolve(playgroundDir, "packages/platform-g1-dsh-validation"),
    ]);
    addProfilePackages(environment, profile, [validationBundleDir]);

    const defaultRows = dumpedRows(environment, profile);
    const defaultValidation = defaultRows.find(
      ({ id }) => id === "clawspine-platform-g1-dsh-validation",
    );
    assert.equal(
      defaultValidation?.config?.useFakePlatform,
      false,
      "the installed acceptance bundle must default to the real ROS platform",
    );

    writeFileSync(smokePatch, `# Portable test-only override: never use on a robot.\n\
- id: clawspine-platform-g1-dsh-validation\n\
  config:\n\
    autorun: true\n\
    robotId: g1-unit-01\n\
    resultPath: ${JSON.stringify(resultPath)}\n\
    x: 0.1\n\
    y: 0\n\
    turn: 5\n\
    deadlineMs: 30000\n\
    startupTimeoutMs: 120000\n\
    sensorRefreshMs: 25\n\
    useFakePlatform: true\n\
- id: clawspine-mission-store-json\n\
  config:\n\
    path: ${JSON.stringify(join(temporaryRoot, "mission-store.json"))}\n`);

    const rows = dumpedRows(environment, profile, smokePatch);
    assertProfileComposition(rows);

    const dshManifestPath = realpathSync(join(mainRepoDir, "node_modules/@deepseek-ai/dsh/package.json"));
    const dshManifest = JSON.parse(readFileSync(dshManifestPath, "utf8"));
    const dshBin = typeof dshManifest.bin === "string" ? dshManifest.bin : dshManifest.bin.dsh;
    child = spawn(
      process.execPath,
      [
        join(dirname(dshManifestPath), dshBin),
        "--profile",
        profile,
        "--patch",
        smokePatch,
        "--port",
        "0",
        "--no-open",
      ],
      {
        cwd: mainRepoDir,
        env: {
          ...environment,
          // Deployed ROS profiles use an explicit rclnodejs lookup anchor;
          // Harness and native write leases use normal physical resolution.
          NODE_OPTIONS: (environment.NODE_OPTIONS ?? "")
            .replaceAll("--preserve-symlinks-main", "").replaceAll("--preserve-symlinks", ""),
        },
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout = appendBounded(stdout, chunk); });
    child.stderr.on("data", (chunk) => { stderr = appendBounded(stderr, chunk); });

    const webUrl = await eventually(() => {
      return dshWebUrlFromOutput(stdout);
    }, 90_000, () => processFailure(child, stdout, stderr, "DSH Web URL"));
    const result = await eventually(() => readJsonWhenComplete(resultPath), 150_000, () =>
      processFailure(child, stdout, stderr, "validation result"));

    assertValidationResult(result);
    assert.match(stdout, /clawspine\.validation\.operator-ready/);
    assert.match(stdout, /clawspine\.validation\.command-submitted/);
    assert.match(stdout, /clawspine\.validation\.result/);
    assert.equal(statSync(resultPath).mode & 0o077, 0, "result must not be group/world-readable");

    const authenticatedWeb = await connectDshWeb(webUrl);
    const rootResponse = authenticatedWeb.response;
    assert.equal(rootResponse.status, 200);
    assert.match(rootResponse.headers.get("content-type") ?? "", /text\/html/i);
    const rootHtml = await rootResponse.text();
    writeFileSync(join(temporaryRoot, "dsh-root.html"), redactDshWebTokens(rootHtml), { mode: 0o600 });
    await assertClawSpineUiBoot(rootHtml, webUrl, authenticatedWeb.fetch);

    for (const kind of ["rgb", "depth"]) {
      const path = result.mediaUrls?.[kind];
      assert.equal(typeof path, "string", `${kind} Robot View URL must be present`);
      assert.match(path, /^\/clawspine\/media\/[A-Za-z0-9_-]{43}$/);
      const response = await authenticatedWeb.fetch(new URL(path, webUrl), {
        signal: AbortSignal.timeout(10_000),
      });
      assert.equal(response.status, 200, `${kind} media must be fetchable`);
      assert.equal(response.headers.get("content-type"), "image/png");
      assert.match(response.headers.get("cache-control") ?? "", /no-store/);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.equal(Number(response.headers.get("content-length")), bytes.byteLength);
      assert.deepEqual([...bytes.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
    }
    if (process.env.CLAWSPINE_BROWSER_TEST === "1") {
      const { verifyDshBrowser } = await import("./dsh-web-browser.mjs");
      await verifyDshBrowser({ webUrl, artifactDir: temporaryRoot });
    }
    succeeded = true;
  } finally {
    await stopProcessGroup(child);
    if (keepArtifacts || !succeeded) {
      writeFileSync(join(temporaryRoot, "dsh.stdout.log"), redactDshWebTokens(stdout), { mode: 0o600 });
      writeFileSync(join(temporaryRoot, "dsh.stderr.log"), redactDshWebTokens(stderr), { mode: 0o600 });
      console.error(`validation smoke artifacts retained at ${temporaryRoot}`);
    } else {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }
});

async function assertClawSpineUiBoot(rootHtml, webUrl, authenticatedFetch) {
  const encoded = /<script>globalThis\["__DSH_BOOT__"\]\s*=\s*([^<]+)<\/script>/.exec(rootHtml)?.[1];
  assert.equal(typeof encoded, "string", "DSH Web root must embed a client boot manifest");
  const boot = JSON.parse(encoded);
  assert.ok(Array.isArray(boot.entries), "DSH client boot graph must contain entries");
  const clawspineUi = boot.entries.find(({ id }) => id === "@clawspine/dsh-ui");
  assert.ok(clawspineUi, "@clawspine/dsh-ui must be present in the live client boot graph");
  assert.equal(typeof clawspineUi.rev, "string");
  assert.ok(clawspineUi.rev.length > 0, "client revision is an opaque nonempty version");
  assert.match(clawspineUi.url ?? "", /^\/plugins\/\?\?@clawspine\/dsh-ui\/client\.js&rev=/);
  assert.equal(new URL(clawspineUi.url, webUrl).searchParams.get("rev"), clawspineUi.rev);
  const response = await authenticatedFetch(new URL(clawspineUi.url, webUrl), {
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200, "ClawSpine UI client module must be served");
  assert.match(response.headers.get("content-type") ?? "", /javascript/i);
  const bundle = await response.text();
  assert.match(bundle, /clawspine-dsh-ui-client/);
  for (const marker of [
    "data-clawspine-robot-agent-picker",
    "clawspine.robot-agent-tree",
    "clawspine.split-dashboard-toggle",
    "clawspine.dashboard",
    "data-clawspine-robot-entity",
    "data-clawspine-split-toggle",
    "data-clawspine-dashboard-mode",
    "sidebarRightTabs.register",
    "sidebar.right.pane.tab",
  ]) {
    assert.ok(bundle.includes(marker), `served client is missing ${marker}`);
  }
  for (const removed of [
    "clawspine.robot-view",
    "clawspine.agent-workspace",
    "shell.overlay",
    "Toggle ClawSpine Agent Workspace",
    "Toggle ClawSpine Robot View",
  ]) {
    assert.ok(!bundle.includes(removed), `served client must not restore the removed ${removed} overlay`);
  }
  assert.match(bundle, /Trajectory/, "served client must explain the native Trajectory view");
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function addProfilePackages(environment, profile, packages) {
  run(
    "corepack",
    ["pnpm@11.7.0", "exec", "dsh", "plugin", "--profile", profile, "add", ...packages],
    mainRepoDir,
    environment,
    120_000,
  );
}

function dumpedRows(environment, profile, patch) {
  const dumped = run(
    "corepack",
    [
      "pnpm@11.7.0",
      "exec",
      "dsh",
      "--profile",
      profile,
      ...(patch === undefined ? [] : ["--patch", patch]),
      "--dump-config",
    ],
    mainRepoDir,
    environment,
    60_000,
  );
  const document = parseDocument(dumped.stdout);
  assert.deepEqual(document.errors, [], document.errors.map(String).join("\n"));
  const rows = document.toJS();
  assert.ok(Array.isArray(rows), "DSH dump must be a patch row array");
  return rows;
}

function assertProfileComposition(rows) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  for (const [id, packageName] of WEB_ROWS) {
    assert.equal(byId.get(id)?.name, packageName, `missing Harness Web row ${id}`);
    assert.notEqual(byId.get(id)?.disabled, true, `${id} must be enabled`);
  }
  assert.equal(byId.get("clawspine-dsh-ui")?.name, "@clawspine/dsh-ui");
  assert.notEqual(byId.get("clawspine-dsh-ui")?.disabled, true, "Robot View must be enabled");
  assert.equal(byId.get("clawspine-dsh-adapter")?.disabled, true);
  assert.notEqual(byId.get("clawspine-dsh-domain-tools")?.disabled, true);

  const providerIndex = rows.findIndex(({ id }) => id === "clawspine-platform-g1-dsh-validation");
  const targetIndex = rows.findIndex(({ id }) => id === "clawspine-platform-g1-dsh-validation-target");
  assert.ok(providerIndex >= 0, "validation provider row is missing");
  assert.ok(targetIndex > providerIndex, "validation provider must load before the G1 target");
  assert.equal(rows[providerIndex].config?.useFakePlatform, true);
  assert.equal(rows[targetIndex].name, "@clawspine/platform-g1-dsh");
  assert.deepEqual(
    rows[targetIndex].inject,
    ["clawspineG1PlatformFactory"],
    "the G1 target must wait for the validation-selected platform factory",
  );
  assert.equal(rows[targetIndex].config?.mode, "watchdog");

  const activeAuthorities = rows.filter((row) => row.disabled !== true && (
    row.name === "@clawspine/dsh-adapter"
      || row.name === "@clawspine/platform-g1-dsh"
  ));
  assert.deepEqual(
    activeAuthorities.map(({ id }) => id),
    ["clawspine-platform-g1-dsh-validation-target"],
    "the offline profile must contain exactly one active robot authority",
  );
  assert.equal(
    rows.some((row) => /openclaw/i.test(`${row.id ?? ""} ${row.name ?? ""}`)),
    false,
    "OpenClaw must not enter the validation profile",
  );
}

function assertValidationResult(result) {
  assert.equal(result.protocol, "clawspine.navigation-validation.result.v1");
  assert.equal(
    result.ok,
    true,
    JSON.stringify({
      status: result.status,
      error: result.error,
      navigation: result.navigation,
      safety: result.telemetry?.state?.safety,
    }),
  );
  assert.equal(result.status, "arrived");
  assert.equal(result.robotId, "g1-unit-01");
  assert.equal(result.operator?.pluginId, "validation-operator");
  assert.equal(result.operator?.preset, "clawspine-validation-operator");
  assert.match(result.operator?.sessionId ?? "", /^clawspine:/);
  assert.match(result.request?.commandId ?? "", /^validation-command:/);
  assert.match(result.request?.runId ?? "", /^validation-navigation:/);
  assert.deepEqual(
    { x: result.request?.x, y: result.request?.y, turn: result.request?.turn },
    { x: 0.1, y: 0, turn: 5 },
  );
  assert.equal(result.navigation?.eventType, "navigation.completed");
  assert.equal(result.navigation?.executionStatus, "succeeded");
  assert.equal(result.navigation?.canonical?.status, "arrived");
  assert.equal(result.navigation?.canonical?.runId, result.request?.runId);
  for (const coordinate of ["x", "y", "yaw"]) {
    assert.ok(
      Number.isFinite(result.navigation?.canonical?.finalPose?.[coordinate]),
      `terminal finalPose.${coordinate} must be finite`,
    );
  }
  assert.equal(result.telemetry?.robotId, "g1-unit-01");
  assert.equal(result.telemetry?.synchronized, true);
  assert.equal(result.telemetry?.state?.safety?.state, "ACTIVE");
  const topicHealth = result.telemetry?.state?.topicHealth;
  assert.ok(Array.isArray(topicHealth), "telemetry topicHealth must be an array");
  assert.deepEqual(topicHealth.map(({ name }) => name).sort(), [...G1_TOPIC_NAMES].sort());
  for (const topic of topicHealth) {
    assert.equal(topic.status, "healthy", `${topic.name} must be healthy`);
    assert.ok(Number.isFinite(topic.ageMs) && topic.ageMs >= 0, `${topic.name} age must be current`);
    assert.ok(Number.isFinite(topic.lastMessageAtMs), `${topic.name} receipt time must be present`);
  }
  assert.deepEqual(result.telemetry?.state?.activeInvocations, []);
  assert.deepEqual(result.telemetry?.state?.resourceLocks, []);
  assert.equal(result.telemetry?.state?.media?.rgb?.url, result.mediaUrls?.rgb);
  assert.equal(result.telemetry?.state?.media?.depth?.url, result.mediaUrls?.depth);
  const toolNames = new Set(
    result.telemetry?.state?.invocations?.history?.map(({ toolName }) => toolName) ?? [],
  );
  for (const toolName of ["get_camera_rgb", "get_camera_depth", "get_pose", "turn_to", "walk_to"]) {
    assert.ok(toolNames.has(toolName), `telemetry history is missing ${toolName}`);
  }
}

function run(command, args, cwd, environment, timeout) {
  const outcome = spawnSync(command, args, {
    cwd,
    env: environment,
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(
    outcome.status,
    0,
    `${command} ${args.join(" ")} failed\nstdout:\n${outcome.stdout}\nstderr:\n${outcome.stderr}`,
  );
  return outcome;
}

function readJsonWhenComplete(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function processFailure(child, stdout, stderr, awaited) {
  return child.exitCode === null && child.signalCode === null
    ? undefined
    : new Error(redactDshWebTokens(
      `DSH exited before ${awaited} (code=${child.exitCode}, signal=${child.signalCode})\n`
      + `stdout:\n${stdout}\nstderr:\n${stderr}`,
    ));
}

async function eventually(read, timeoutMs, failure) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    const error = failure();
    if (error !== undefined) throw error;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw failure() ?? new Error(`timed out after ${timeoutMs}ms`);
}

async function stopProcessGroup(child) {
  if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
  const graceful = await Promise.race([
    exited.then(() => true),
    new Promise((resolveDelay) => setTimeout(() => resolveDelay(false), 15_000)),
  ]);
  if (graceful) return;
  try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  await exited;
}

function appendBounded(current, chunk) {
  const combined = `${current}${chunk}`;
  return combined.length <= 2_000_000 ? combined : combined.slice(-2_000_000);
}
