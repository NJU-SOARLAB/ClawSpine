import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { after, test } from "node:test";
import { connectDshWeb, dshWebUrlFromOutput, redactDshWebTokens } from "../scripts/dsh/web-auth.mjs";

const repoDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const harnessVersion = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8")).devDependencies["@deepseek-ai/dsh"];
const profileName = "clawspine-integration";
const isolatedDshHome = mkdtempSync(join(tmpdir(), "clawspine-dsh-profile-"));
const profileDir = join(isolatedDshHome, "profiles", profileName);
const manifestPath = join(profileDir, "package.json");
const patchPath = join(profileDir, "cordis.patch.yml");
const bundleRequire = createRequire(join(repoDir, "packages/dsh-bundle/package.json"));
const { parseDocument } = bundleRequire("yaml");

after(() => {
  rmSync(isolatedDshHome, { recursive: true, force: true });
});

function run(command, args, extraEnv = {}) {
  const result = spawnSync(command, args, {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      ...extraEnv,
      PATH: `${join(repoDir, "scripts/dsh-bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      DSH_HOME: isolatedDshHome,
      CLAWSPINE_DSH_PROFILE: profileName,
    },
  });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result;
}

function manifest() {
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

function collectCredentialKeys(value, path = [], found = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => collectCredentialKeys(item, [...path, String(index)], found));
    return found;
  }
  if (value === null || typeof value !== "object") return found;
  const forbidden = /^(?:apiKey|apiKeyEnv|token|tokenEnv|credential|credentialRef|password|secret)$/i;
  for (const [key, nested] of Object.entries(value)) {
    if (forbidden.test(key)) found.push([...path, key].join("."));
    collectCredentialKeys(nested, [...path, key], found);
  }
  return found;
}

test("preserves the native Web login token and redacts it from diagnostics", () => {
  const output = "dsh web: http://127.0.0.1:32123/?token=private-launch-token (LAN: http://192.0.2.1:32123/?token=private-launch-token)\n";
  assert.equal(dshWebUrlFromOutput(output), "http://127.0.0.1:32123/?token=private-launch-token");
  assert.doesNotMatch(redactDshWebTokens(output), /private-launch-token/);
  assert.throws(() => dshWebUrlFromOutput("dsh web: http://127.0.0.1:32123/\n"), /authenticated loopback URL/);
});

test("Web probe exchanges the native cookie and never forwards it across origins or redirects", async () => {
  const requests = [];
  const connected = await connectDshWeb("http://127.0.0.1:32123/?token=private-launch-token", {
    fetchImpl: async (url, init) => {
      requests.push({ url: String(url), init });
      return requests.length === 1
        ? new Response(null, { status: 303, headers: { location: "/", "set-cookie": "dsh-auth-test=signed; HttpOnly; SameSite=Strict; Path=/" } })
        : new Response("<html></html>", { status: 200 });
    },
  });
  assert.equal(requests[1].url, "http://127.0.0.1:32123/");
  assert.equal(requests[1].init.headers.get("cookie"), "dsh-auth-test=signed");
  assert.equal(requests[1].init.redirect, "manual");
  await assert.rejects(() => connected.fetch("http://192.0.2.1/media"), /own origin/);
  assert.equal(requests.length, 2);
  await assert.rejects(() => connectDshWeb("http://127.0.0.1:32123/?token=private-launch-token", {
    fetchImpl: async () => new Response(null, { status: 303, headers: { location: "http://192.0.2.1/", "set-cookie": "dsh-auth-test=signed" } }),
  }), /outside its clean root/);
});

test("bootstraps an isolated local ClawSpine profile idempotently", () => {
  const wrapper = run(resolve(repoDir, "scripts/dsh-bin/pnpm"), ["--version"]);
  assert.equal(wrapper.stdout.trim(), "11.7.0");

  const userPatch = `# user-owned sentinel; bootstrap must never replace this file
- id: clawspine-dsh-runtime
  config:
    modelRoles: []
    completedRunCapacity: 37
`;
  // Exercise recovery from a partially prepared profile directory: DSH owns
  // the missing manifest, while this patch already belongs to the user.
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(patchPath, userPatch);

  const first = run("bash", ["scripts/bootstrap_dsh_profile.sh"]);
  assert.match(`${first.stdout}\n${first.stderr}`, /pnpm v11\.7\.0/);
  assert.equal(readFileSync(patchPath, "utf8"), userPatch);

  const initialManifest = manifest();
  assert.deepEqual(initialManifest.dsh.profile.bundles, [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@clawspine/dsh-bundle",
  ]);

  const localPackages = new Map([
    ["@clawspine/dsh-bundle", "packages/dsh-bundle"],
    ["@clawspine/dsh-runtime", "packages/dsh-runtime"],
    ["@clawspine/dsh-domain-tools", "packages/dsh-domain-tools"],
    ["@clawspine/hr-safeguard", "packages/hr-safeguard"],
    ["@clawspine/hr-maintenance", "packages/hr-maintenance"],
    ["@clawspine/hr-navigation", "packages/hr-navigation"],
    ["@clawspine/mission-agent", "packages/mission-agent"],
    ["@clawspine/mission-operator", "packages/mission-operator"],
    ["@clawspine/mission-store-json", "packages/mission-store-json"],
    ["@clawspine/dsh-adapter", "packages/dsh-adapter"],
    ["@clawspine/dsh-ui", "packages/dsh-ui"],
  ]);
  for (const [name, relativePath] of localPackages) {
    assert.match(initialManifest.dependencies[name], /^link:/);
    const installed = join(profileDir, "node_modules", ...name.split("/"));
    assert.equal(realpathSync(installed), realpathSync(resolve(repoDir, relativePath)));
  }

  const manifestBeforeSecondRun = readFileSync(manifestPath, "utf8");
  const second = run("bash", ["scripts/bootstrap_dsh_profile.sh"]);
  assert.doesNotMatch(`${second.stdout}\n${second.stderr}`, /pnpm v11\.7\.0/);
  assert.equal(readFileSync(manifestPath, "utf8"), manifestBeforeSecondRun);
  assert.equal(readFileSync(patchPath, "utf8"), userPatch);

  // Simulate an rc.6 profile retained across a workspace upgrade. A custom
  // user bundle, patchReload setting and patch file must survive reinstall.
  const userBundleDir = join(isolatedDshHome, "user-bundle");
  mkdirSync(userBundleDir);
  writeFileSync(join(userBundleDir, "package.json"), JSON.stringify({
    name: "@example/user-bundle",
    version: "1.0.0",
    private: true,
    dsh: { bundle: { patch: "./cordis.patch.yml" } },
  }));
  writeFileSync(join(userBundleDir, "cordis.patch.yml"), "[]\n");
  run("corepack", ["pnpm@11.7.0", "exec", "dsh", "plugin", "--profile", profileName, "add", userBundleDir]);
  const oldManifest = manifest();
  oldManifest.dsh.profile.patchReload = "startup";
  oldManifest.dsh.profile.bundles = oldManifest.dsh.profile.bundles
    .filter((name) => name !== "@deepseek-ai/dsh-web-app");
  oldManifest.dsh.profile.bundles.push("@deepseek-ai/dsh-web-app");
  writeFileSync(manifestPath, `${JSON.stringify(oldManifest, null, 2)}\n`);
  writeFileSync(join(profileDir, ".clawspine-bootstrap.json"), JSON.stringify({
    schemaVersion: 1,
    dshVersion: "0.1.0-rc.6",
  }));
  const upgrade = run("bash", ["scripts/bootstrap_dsh_profile.sh"]);
  assert.match(`${upgrade.stdout}\n${upgrade.stderr}`, /pnpm v11\.7\.0/);
  assert.deepEqual(manifest().dsh.profile.bundles, [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-web-app",
    "@clawspine/dsh-bundle",
    "@example/user-bundle",
  ]);
  assert.equal(manifest().dsh.profile.patchReload, "startup");
  assert.equal(manifest().dependencies["@example/user-bundle"], oldManifest.dependencies["@example/user-bundle"]);
  assert.equal(readFileSync(patchPath, "utf8"), userPatch);
  const bootstrapStatePath = join(profileDir, ".clawspine-bootstrap.json");
  const upgradedState = JSON.parse(readFileSync(bootstrapStatePath, "utf8"));
  assert.equal(upgradedState.schemaVersion, 1);
  assert.equal(upgradedState.dshVersion, harnessVersion);
  const patchedName = "@deepseek-ai/dsh-api-session-controller";
  const patched = upgradedState.upstreamPatches.find(({ name }) => name === patchedName);
  assert.ok(patched, "isolated profiles must carry the tracked native history patch");
  assert.match(patched.patchSha256, /^[a-f0-9]{64}$/);
  assert.equal(realpathSync(join(profileDir, "node_modules", patchedName)), patched.directory);
  const profileRequire = createRequire(manifestPath);
  const installedController = profileRequire.resolve(patchedName);
  assert.match(readFileSync(installedController, "utf8"), /observation\.header\.cwd === void 0 && !live/);
  const patchedLayoutName = "@deepseek-ai/dsh-client-ui-layout";
  const patchedLayout = upgradedState.upstreamPatches.find(({ name }) => name === patchedLayoutName);
  assert.equal(patchedLayout, undefined, "alpha's native right sidebar must not inherit the obsolete rc layout patch");

  // A same-version pnpm patch replacement changes its installed package path.
  // The bootstrap may refresh its own old link while retaining user overlays.
  const oldPatchDir = join(isolatedDshHome, "old-controller-patch");
  mkdirSync(oldPatchDir);
  writeFileSync(join(oldPatchDir, "package.json"), JSON.stringify({
    name: patchedName, version: harnessVersion, private: true,
  }));
  run("corepack", ["pnpm@11.7.0", "exec", "dsh", "plugin", "--profile", profileName, "add", oldPatchDir]);
  patched.directory = oldPatchDir;
  patched.managed = true;
  writeFileSync(bootstrapStatePath, JSON.stringify(upgradedState));
  const refresh = run("bash", ["scripts/bootstrap_dsh_profile.sh"]);
  assert.match(`${refresh.stdout}\n${refresh.stderr}`, /pnpm v11\.7\.0/);
  const refreshedPatch = JSON.parse(readFileSync(bootstrapStatePath, "utf8")).upstreamPatches.find(({ name }) => name === patchedName);
  assert.notEqual(refreshedPatch.directory, oldPatchDir);
  assert.equal(refreshedPatch.managed, true);
  assert.equal(realpathSync(join(profileDir, "node_modules", patchedName)), refreshedPatch.directory);
  assert.equal(readFileSync(patchPath, "utf8"), userPatch);
  const repeated = run("bash", ["scripts/bootstrap_dsh_profile.sh"]);
  assert.doesNotMatch(`${repeated.stdout}\n${repeated.stderr}`, /pnpm v11\.7\.0/);

  const dumped = run("corepack", ["pnpm@11.7.0", "exec", "dsh", "--profile", profileName, "--dump-config"]);
  const document = parseDocument(dumped.stdout);
  assert.deepEqual(document.errors, []);
  const rows = document.toJS();
  assert.ok(Array.isArray(rows));
  const byId = new Map(rows.map((row) => [row.id, row]));
  const webRows = new Map([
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
  for (const [id, name] of webRows) {
    assert.ok(byId.has(id), `missing composed Harness Web UI row ${id}`);
    assert.equal(byId.get(id)?.name, name, `${id} must resolve to the supported Web UI plugin`);
    assert.notEqual(byId.get(id)?.disabled, true, `${id} must remain active`);
  }
  for (const id of [
    "clawspine-dsh-runtime",
    "clawspine-dsh-domain-tools",
    "clawspine-hr-safeguard",
    "clawspine-hr-maintenance",
    "clawspine-hr-navigation",
    "clawspine-mission-agent",
    "clawspine-mission-operator",
    "clawspine-mission-store-json",
    "clawspine-dsh-adapter",
    "clawspine-dsh-ui",
  ]) {
    assert.ok(byId.has(id), `missing composed ClawSpine row ${id}`);
  }
  assert.notEqual(byId.get("clawspine-dsh-ui")?.disabled, true);
  assert.equal(
    byId.get("clawspine-dsh-domain-tools")?.disabled,
    true,
    "the in-process domain tool provider must remain dormant outside an overlay",
  );
  assert.equal(
    byId.get("clawspine-mission-operator")?.disabled,
    true,
    "Web Mission command ingress must remain dormant outside an in-process overlay",
  );
  assert.equal(
    byId.get("clawspine-dsh-adapter")?.disabled,
    true,
    "the remote Protocol adapter must remain unloaded until a Stage 3 profile enables it",
  );

  assert.deepEqual(byId.get("llm-pi-ai")?.config?.providers, {});
  assert.notEqual(byId.get("agent-default-model")?.disabled, true);
  assert.deepEqual(byId.get("agent-default-model")?.config, {
    provider: "clawspine-unconfigured",
    model: "clawspine-unconfigured",
  });
  assert.equal(
    rows.some((row) => row.id !== "agent-default-model"
      && (row.config?.provider === "clawspine-unconfigured"
        || row.config?.model === "clawspine-unconfigured")),
    false,
    "the inert Web control-plane selection must not register an LLM route",
  );
  for (const id of [
    "llm-deepseek",
    "web-search-deepseek",
    "web-fetch-http",
    "tool-web",
  ]) {
    assert.equal(byId.get(id)?.disabled, true, `${id} must not register a default route`);
  }
  assert.equal(byId.get("web")?.disabled, false, "native coding presets need the provider-neutral Web registry");
  assert.deepEqual(byId.get("web")?.config, {});
  assert.deepEqual(byId.get("web-search-deepseek")?.config, {});
  assert.deepEqual(byId.get("tool-web")?.config, {});
  assert.deepEqual(collectCredentialKeys(rows), []);
  assert.equal(readFileSync(patchPath, "utf8"), userPatch);

  // A profile-owned dependency wins over DSH's auto-healed shared fallback.
  // Refuse an old user pin explicitly instead of claiming a mixed ABI ready.
  const oldSessionDir = join(profileDir, "node_modules/@deepseek-ai/dsh-session");
  mkdirSync(oldSessionDir, { recursive: true });
  writeFileSync(join(oldSessionDir, "package.json"), JSON.stringify({
    name: "@deepseek-ai/dsh-session", version: "0.1.0-rc.6",
  }));
  const mixedManifest = manifest();
  mixedManifest.dependencies["@deepseek-ai/dsh-session"] = "0.1.0-rc.6";
  const mixedSource = `${JSON.stringify(mixedManifest, null, 2)}\n`;
  writeFileSync(manifestPath, mixedSource);
  const rejected = spawnSync("bash", ["scripts/bootstrap_dsh_profile.sh"], {
    cwd: repoDir,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, DSH_HOME: isolatedDshHome, CLAWSPINE_DSH_PROFILE: profileName },
  });
  assert.equal(rejected.status, 70);
  assert.match(rejected.stderr, /incompatible DSH packages: @deepseek-ai\/dsh-session/);
  assert.ok(rejected.stderr.includes(`add --save-exact @deepseek-ai/dsh-session@${harnessVersion}`));
  assert.equal(readFileSync(manifestPath, "utf8"), mixedSource);
  assert.equal(readFileSync(patchPath, "utf8"), userPatch);
});

test("boots the pinned real DSH Web surface and terminates cleanly", async () => {
  const bootHome = mkdtempSync(join(tmpdir(), "clawspine-dsh-boot-"));
  const controller = new AbortController();
  let child;
  let stdout = "";
  let stderr = "";
  try {
    const nativePresetProbe = join(bootHome, "standard-preset-probe.mjs");
    const nativePresetPatch = join(bootHome, "standard-preset.patch.yml");
    writeFileSync(nativePresetProbe, `
export const name = "clawspine-standard-preset-probe";
export const inject = ["agents", "agentLoop", "agentPresets"];
export async function apply(ctx) {
  const handle = await ctx.agents.create({
    sessionId: "clawspine-standard-preset-smoke",
    meta: { agentPreset: "standard", cwd: ${JSON.stringify(bootHome)} },
  });
  if (handle.agent.session.header.agentPreset !== "standard") throw new Error("native coding preset was not preserved");
  if (handle.agent.session.snapshotEvents().some(({ type }) => type === "llm/request")) throw new Error("native preset probe must not call a model");
  await handle.dispose();
  console.log("clawspine.standard-preset-ready");
}
`, { mode: 0o600 });
    writeFileSync(nativePresetPatch, `- insert:\n    - id: standard-preset-smoke\n      name: ${JSON.stringify(nativePresetProbe)}\n`, { mode: 0o600 });
    child = spawn("bash", ["scripts/launch_dsh.sh", "--patch", nativePresetPatch, "--port", "0", "--no-open"], {
      cwd: repoDir,
      env: {
        ...process.env,
        DSH_HOME: bootHome,
        CLAWSPINE_DSH_PROFILE: "clawspine-boot-smoke",
        DSH_TELEMETRY_DISABLED: "1",
        // The launcher build must strip this flag so esbuild can resolve its
        // pnpm-managed native package before linked plugins load through DSH.
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --preserve-symlinks`,
      },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");

    const webUrl = await new Promise((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(new Error(redactDshWebTokens(`timed out waiting for DSH Web listen\nstdout:\n${stdout}\nstderr:\n${stderr}`)));
      }, 90_000);
      const inspect = () => {
        const launchUrl = dshWebUrlFromOutput(stdout);
        if (launchUrl !== undefined) {
          clearTimeout(timer);
          resolveUrl(launchUrl);
        }
      };
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        inspect();
      });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        rejectUrl(new Error(redactDshWebTokens(
          `DSH exited before Web listen (code=${code}, signal=${signal})\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        )));
      });
      controller.signal.addEventListener("abort", () => {
        clearTimeout(timer);
        rejectUrl(controller.signal.reason);
      }, { once: true });
    });

    const unauthenticated = await fetch(new URL("/", webUrl), { signal: AbortSignal.timeout(10_000) });
    assert.equal(unauthenticated.status, 401, "the native DSH authentication boundary must remain enabled");
    const authenticatedWeb = await connectDshWeb(webUrl);
    const response = authenticatedWeb.response;
    assert.match(stdout, /clawspine\.standard-preset-ready/, "ordinary coding Agents must still mount beside ClawSpine");
    assert.equal(response.status, 200, `DSH Web root returned ${response.status}`);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/i);
    const rootHtml = await response.text();
    const bootGraph = JSON.parse(/<script>globalThis\["__DSH_BOOT__"\]\s*=\s*([^<]+)<\/script>/.exec(rootHtml)?.[1] ?? "null");
    const layoutEntry = bootGraph?.entries?.find(({ id }) => id === "@deepseek-ai/dsh-client-ui-layout");
    assert.ok(layoutEntry, "the live browser must include the native layout plugin");
    const layoutResponse = await authenticatedWeb.fetch(layoutEntry.url);
    assert.equal(layoutResponse.status, 200);
    assert.match(await layoutResponse.text(), /openRightbar/, "the actually served alpha layout must expose native rightbar control");
    assert.ok(bootGraph.entries.some(({ id }) => id === "@deepseek-ai/dsh-client-ui-sidebar-right"),
      "the native docking sidebar must be installed alongside ClawSpine");
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 250));
    assert.equal(child.exitCode, null, redactDshWebTokens(`DSH died after listen\nstdout:\n${stdout}\nstderr:\n${stderr}`));

    const exited = new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(
        () => rejectExit(new Error("DSH did not terminate within 10 seconds of SIGTERM")),
        10_000,
      );
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
    });
    process.kill(-child.pid, "SIGTERM");
    const outcome = await exited;
    assert.ok(
      outcome.code === 0 || outcome.signal === "SIGTERM",
      redactDshWebTokens(`unexpected DSH shutdown outcome ${JSON.stringify(outcome)}\nstdout:\n${stdout}\nstderr:\n${stderr}`),
    );
  } finally {
    controller.abort(new Error("boot smoke finished"));
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
    }
    rmSync(bootHome, { recursive: true, force: true });
  }
});
