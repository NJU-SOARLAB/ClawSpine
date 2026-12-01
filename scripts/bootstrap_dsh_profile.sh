#!/usr/bin/env bash
set -euo pipefail

repo_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
profile="${CLAWSPINE_DSH_PROFILE:-clawspine}"

if [[ ! "$profile" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] \
  || [[ "$profile" == "." || "$profile" == ".." || "$profile" == "node_modules" ]]; then
  echo "clawspine: invalid DSH profile name: $profile" >&2
  exit 64
fi

command -v node >/dev/null 2>&1 || {
  echo "clawspine: Node.js is required to bootstrap the DSH profile" >&2
  exit 69
}
command -v corepack >/dev/null 2>&1 || {
  echo "clawspine: Corepack is required for pinned pnpm 11.7.0" >&2
  exit 69
}

# Use the workspace's exact DSH ABI, never an unrelated global installation.
# Keep the pin in package.json so launchers and package resolution cannot drift.
dsh_version="$(node --input-type=module - "$repo_dir" <<'NODE'
import { readFileSync } from "node:fs";
import { join } from "node:path";

const [repoDir] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(join(repoDir, "package.json"), "utf8"));
const expected = manifest.devDependencies?.["@deepseek-ai/dsh"];
if (typeof expected !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(expected)) {
  console.error("clawspine: package.json must pin an exact @deepseek-ai/dsh version");
  process.exit(65);
}
let installed;
try {
  installed = JSON.parse(readFileSync(join(repoDir, "node_modules/@deepseek-ai/dsh/package.json"), "utf8")).version;
} catch { /* Emit the same actionable message for an absent installation. */ }
if (installed !== expected) {
  console.error(`clawspine: DSH ${expected} is required; installed: ${installed ?? "missing"}. Run corepack pnpm@11.7.0 install --frozen-lockfile in ${repoDir}`);
  process.exit(69);
}
process.stdout.write(expected);
NODE
)"

# Match DSH_HOME rules without ever treating an empty value as cwd.
resolved_dsh_home="$(node --input-type=module - <<'NODE'
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const configured = process.env.DSH_HOME;
let value = configured !== undefined && configured.trim().length > 0
  ? configured
  : join(homedir(), ".dsh");
if (value === "~") value = homedir();
else if (value.startsWith("~/") || value.startsWith("~\\")) {
  value = join(homedir(), value.slice(2));
}
process.stdout.write(resolve(value));
NODE
)"

export DSH_HOME="$resolved_dsh_home"
export PATH="$repo_dir/scripts/dsh-bin:${PATH:-/usr/bin:/bin}"

profiles_dir="$resolved_dsh_home/profiles"
profile_dir="$profiles_dir/$profile"
manifest_path="$profile_dir/package.json"
bootstrap_state_path="$profile_dir/.clawspine-bootstrap.json"
lock_dir="$profiles_dir/.${profile}.clawspine-bootstrap.lock"

mkdir -p "$profiles_dir"
if ! mkdir "$lock_dir" 2>/dev/null; then
  echo "clawspine: profile bootstrap is already running for $profile" >&2
  exit 75
fi
release_lock() {
  rmdir "$lock_dir" 2>/dev/null || true
}
trap release_lock EXIT

# A named custom profile is initialized by DSH from dsh-base. ClawSpine's
# supported surface is the Harness Web UI, so keep the official web-app layer
# immediately after base while preserving every user-owned layer and patch.
ensure_web_surface() {
  [[ -f "$manifest_path" ]] || return 0
  node --input-type=module - "$manifest_path" <<'NODE'
import {
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";

const [manifestPath] = process.argv.slice(2);
let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch (error) {
  console.error(`clawspine: cannot parse DSH profile manifest: ${error.message}`);
  process.exit(65);
}

const bundles = manifest?.dsh?.profile?.bundles;
const base = "@deepseek-ai/dsh-base";
const web = "@deepseek-ai/dsh-web-app";
if (!Array.isArray(bundles) || bundles.filter((name) => name === base).length !== 1) {
  console.error(`clawspine: DSH profile must contain exactly one ${base} bundle layer`);
  process.exit(65);
}

const baseIndex = bundles.indexOf(base);
const alreadyCanonical = bundles[baseIndex + 1] === web
  && bundles.filter((name) => name === web).length === 1;
if (alreadyCanonical) process.exit(0);

const normalized = bundles.filter((name) => name !== web);
normalized.splice(normalized.indexOf(base) + 1, 0, web);
manifest.dsh.profile.bundles = normalized;

const temporaryPath = `${manifestPath}.clawspine-${process.pid}.tmp`;
writeFileSync(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, {
  mode: statSync(manifestPath).mode & 0o777,
});
renameSync(temporaryPath, manifestPath);
NODE
}

profile_is_ready() {
  [[ -f "$manifest_path" ]] || return 1
  node --input-type=module - "$manifest_path" "$repo_dir" <<'NODE'
import {
  existsSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";

const [manifestPath, repoDir] = process.argv.slice(2);
const expected = new Map([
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

let manifest;
try {
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
} catch {
  process.exit(1);
}
const bundles = manifest?.dsh?.profile?.bundles;
const baseIndex = Array.isArray(bundles) ? bundles.indexOf("@deepseek-ai/dsh-base") : -1;
const webIndex = Array.isArray(bundles) ? bundles.indexOf("@deepseek-ai/dsh-web-app") : -1;
const clawSpineIndex = Array.isArray(bundles) ? bundles.indexOf("@clawspine/dsh-bundle") : -1;
if (!Array.isArray(bundles)
  || baseIndex < 0
  || webIndex !== baseIndex + 1
  || clawSpineIndex <= webIndex) {
  process.exit(1);
}

const profileDir = dirname(manifestPath);
for (const [name, relativeDir] of expected) {
  const specifier = manifest.dependencies?.[name];
  const match = typeof specifier === "string" ? /^(?:link|file):(.*)$/.exec(specifier) : null;
  if (match?.[1] === undefined) process.exit(1);
  const expectedDir = resolve(repoDir, relativeDir);
  const declaredDir = resolve(profileDir, match[1]);
  const installedDir = join(profileDir, "node_modules", ...name.split("/"));
  if (declaredDir !== expectedDir || !existsSync(join(installedDir, "package.json"))) process.exit(1);
  try {
    if (realpathSync(installedDir) !== realpathSync(expectedDir)) process.exit(1);
  } catch {
    process.exit(1);
  }
}
NODE
}

ensure_web_surface

profile_has_current_abi() {
  node --input-type=module - "$bootstrap_state_path" "$dsh_version" <<'NODE'
import { readFileSync } from "node:fs";
const [path, version] = process.argv.slice(2);
try {
  const state = JSON.parse(readFileSync(path, "utf8"));
  process.exit(state.schemaVersion === 1 && state.dshVersion === version ? 0 : 1);
} catch { process.exit(1); }
NODE
}

if ! profile_is_ready || ! profile_has_current_abi; then
  echo "clawspine: installing the local bundle into DSH profile '$profile'" >&2
  (
    cd "$repo_dir"
    corepack pnpm@11.7.0 exec dsh plugin --profile "$profile" add \
      "$repo_dir/packages/dsh-bundle" \
      "$repo_dir/packages/dsh-runtime" \
      "$repo_dir/packages/dsh-domain-tools" \
      "$repo_dir/packages/hr-safeguard" \
      "$repo_dir/packages/hr-maintenance" \
      "$repo_dir/packages/hr-navigation" \
      "$repo_dir/packages/mission-agent" \
      "$repo_dir/packages/mission-operator" \
      "$repo_dir/packages/mission-store-json" \
      "$repo_dir/packages/dsh-adapter" \
      "$repo_dir/packages/dsh-ui"
  )
fi

# `dsh plugin add` initializes a missing named profile with dsh-base and then
# appends the local bundle. Insert the official browser surface between those
# layers after that first initialization (and repair older ClawSpine profiles).
ensure_web_surface

if ! profile_is_ready; then
  echo "clawspine: DSH profile bootstrap did not produce the expected local bundle closure" >&2
  exit 70
fi

# DSH's profile resolver has a separate dependency closure. Install the exact
# workspace-patched native packages through the official plugin manager so
# both their host and browser exports use the tracked fix in every profile.
node "$repo_dir/scripts/dsh/profile-patches.mjs" \
  "$repo_dir" "$profile_dir" "$profile" "$dsh_version"

# DSH heals its shared fallback on boot, but deliberately leaves explicit
# profile dependencies authoritative. Detect an old pinned package that would
# otherwise shadow that fallback and mix two incompatible DSH generations.
node --input-type=module - "$manifest_path" "$dsh_version" "$profile" <<'NODE'
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [path, version, profile] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(path, "utf8"));
const incompatible = [];
for (const name of Object.keys({
  ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies,
})) {
  if (name !== "@deepseek-ai/dsh" && !name.startsWith("@deepseek-ai/dsh-")) continue;
  let installed;
  try {
    installed = JSON.parse(readFileSync(join(dirname(path), "node_modules", name, "package.json"), "utf8")).version;
  } catch {}
  if (installed !== version) incompatible.push(name);
}
if (incompatible.length > 0) {
  console.error(`clawspine: profile '${profile}' explicitly installs incompatible DSH packages: ${incompatible.join(", ")}`);
  const retired = new Set(["@deepseek-ai/dsh-client-runtime", "@deepseek-ai/dsh-host-apiproxy"]);
  const supported = incompatible.filter((name) => !retired.has(name));
  if (supported.length > 0) {
    console.error(`clawspine: review these user-owned dependencies; update supported packages with: corepack pnpm@11.7.0 exec dsh plugin --profile ${profile} add --save-exact ${supported.map((name) => `${name}@${version}`).join(" ")}`);
  }
  if (incompatible.some((name) => retired.has(name))) {
    console.error("clawspine: dsh-client-runtime and dsh-host-apiproxy were retired; remove their old profile declarations and migrate custom consumers to Session Controller / UI Conversation / Connection. No matching release exists to install.");
  }
  process.exit(70);
}
NODE

# Never rewrite user patch layers; fail on an invalid composition before
# reporting the profile as ready. The official launcher heals its shared
# module fallback against the current installation when the profile boots.
(
  cd "$repo_dir"
  corepack pnpm@11.7.0 exec dsh --profile "$profile" --dump-config >/dev/null
) || {
  echo "clawspine: DSH profile '$profile' failed configuration composition" >&2
  exit 70
}

node --input-type=module - "$bootstrap_state_path" "$dsh_version" <<'NODE'
import { readFileSync, renameSync, writeFileSync } from "node:fs";
const [path, version] = process.argv.slice(2);
let previous = {};
try { previous = JSON.parse(readFileSync(path, "utf8")); } catch {}
const source = `${JSON.stringify({ ...previous, schemaVersion: 1, dshVersion: version }, null, 2)}\n`;
try { if (readFileSync(path, "utf8") === source) process.exit(0); } catch {}
const temporary = `${path}.${process.pid}.tmp`;
writeFileSync(temporary, source, { mode: 0o600 });
renameSync(temporary, path);
NODE

echo "clawspine: DSH $dsh_version profile '$profile' is ready at $profile_dir" >&2
