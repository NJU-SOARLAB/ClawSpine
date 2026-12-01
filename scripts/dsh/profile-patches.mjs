#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const [repoDir, profileDir, profileName, dshVersion] = process.argv.slice(2);
if (!repoDir || !profileDir || !profileName || !dshVersion) {
  throw new Error("Usage: profile-patches.mjs REPO_DIR PROFILE_DIR PROFILE VERSION");
}
const statePath = join(profileDir, ".clawspine-bootstrap.json");
const manifestPath = join(profileDir, "package.json");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const yamlRequire = createRequire(join(repoDir, "packages/dsh-bundle/package.json"));
const workspace = yamlRequire("yaml").parse(readFileSync(join(repoDir, "pnpm-workspace.yaml"), "utf8"));
const hostRequire = createRequire(realpathSync(join(repoDir, "node_modules/@deepseek-ai/dsh/package.json")));
let state = existsSync(statePath) ? readJson(statePath) : {};
const owned = new Map((state.upstreamPatches ?? []).map((entry) => [entry.name, entry]));
const accepted = [];

for (const [selector, patchFile] of Object.entries(workspace.patchedDependencies ?? {})) {
  const match = /^(@deepseek-ai\/dsh(?:-[^@]+)?)@(.+)$/.exec(selector);
  if (!match) continue;
  const [, name, version] = match;
  if (version !== dshVersion) throw new Error(`DSH profile patch ${selector} does not match installed ${dshVersion}`);
  if (typeof patchFile !== "string") throw new Error(`DSH patch ${selector} must name a tracked patch file`);
  // Resolve through the CLI's installed dependency closure, where pnpm has
  // applied patchedDependencies. Never copy or rewrite installed package code.
  let directory = dirname(realpathSync(hostRequire.resolve(name)));
  while (!existsSync(join(directory, "package.json")) || readJson(join(directory, "package.json")).name !== name) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Cannot find installed patched package ${name}`);
    directory = parent;
  }
  if (readJson(join(directory, "package.json")).version !== version) {
    throw new Error(`Installed patched package ${name} is not ${version}; reinstall the workspace`);
  }
  const manifest = readJson(manifestPath);
  const declared = manifest.dependencies?.[name];
  const installedPath = join(profileDir, "node_modules", name);
  const current = existsSync(installedPath) && realpathSync(installedPath) === directory;
  let managed = owned.get(name)?.managed === true;
  if (!current) {
    const previous = owned.get(name);
    const ownedDeclaration = previous?.managed === true && declared === `link:${previous.directory}`;
    if (declared !== undefined && !ownedDeclaration) {
      throw new Error(`Profile '${profileName}' has a user-owned override for patched ${name}; review it and use dsh plugin --profile ${profileName} add ${directory}`);
    }
    const child = spawnSync("corepack", [
      "pnpm@11.7.0", "exec", "dsh", "plugin", "--profile", profileName, "add", directory,
    ], { cwd: repoDir, env: process.env, stdio: "inherit" });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(`Failed to install tracked DSH profile patch ${selector}`);
    if (!existsSync(installedPath) || realpathSync(installedPath) !== directory) {
      throw new Error(`Profile ${name} did not resolve to the workspace's patched installation`);
    }
    managed = true;
  }
  accepted.push({
    name, version, directory, managed,
    patchSha256: createHash("sha256").update(readFileSync(resolve(repoDir, patchFile))).digest("hex"),
  });
}

// When the supported DSH release no longer needs a patch, remove only the
// exact bootstrap-owned link. The new CLI then supplies its official package
// through the standard fallback; a user-changed dependency is never removed.
for (const [name, previous] of owned) {
  if (accepted.some((entry) => entry.name === name) || previous.managed !== true) continue;
  if (readJson(manifestPath).dependencies?.[name] !== `link:${previous.directory}`) continue;
  const child = spawnSync("corepack", [
    "pnpm@11.7.0", "exec", "dsh", "plugin", "--profile", profileName, "remove", name,
  ], { cwd: repoDir, env: process.env, stdio: "inherit" });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`Failed to retire tracked DSH profile patch ${name}`);
}

// Only the bootstrap-owned metadata changes. User YAML and pnpm workspace
// policy stay intact; every linked package is still installed by the DSH CLI.
if (JSON.stringify(state.upstreamPatches ?? []) !== JSON.stringify(accepted)) {
  state = { ...state, upstreamPatches: accepted };
  const temporary = `${statePath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, statePath);
}
