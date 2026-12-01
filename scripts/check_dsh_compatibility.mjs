import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const requireYaml = createRequire(join(repo, "packages/dsh-bundle/package.json"));
const { parse } = requireYaml("yaml");
const root = readJson(join(repo, "package.json"));
const version = root.devDependencies["@deepseek-ai/dsh"];
assert.match(version, /^\d+\.\d+\.\d+(?:-[a-z]+\.\d+)?$/u, "Harness must use an exact release");
const workspace = parse(readFileSync(join(repo, "pnpm-workspace.yaml"), "utf8"));
const lock = parse(readFileSync(join(repo, "pnpm-lock.yaml"), "utf8"));

// Auto-installed peer contracts can remain at the old release even when every
// direct dependency was upgraded. Check the resolved graph, not just manifests.
let contracts = 0;
for (const key of Object.keys(lock.packages ?? {})) {
  const match = /^(@deepseek-ai\/dsh(?:-[^@]+)?)@([^()]+)/u.exec(key);
  if (match === null) continue;
  contracts++;
  assert.equal(match[2], version, `Mixed Harness ABI in lockfile: ${key}`);
}
assert.ok(contracts > 0, "Harness dependency graph is missing");

const manifests = [join(repo, "package.json"), ...readdirSync(join(repo, "packages"))
  .map((name) => join(repo, "packages", name, "package.json"))];
for (const manifestPath of manifests) {
  const manifest = readJson(manifestPath);
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    for (const [name, declared] of Object.entries(manifest[field] ?? {})) {
      if (!/^@deepseek-ai\/dsh(?:-|$)/u.test(name)) continue;
      const resolved = declared === "catalog:" ? workspace.catalog[name] : declared;
      assert.equal(resolved, version, `${manifest.name} ${field}.${name} must match the tested Harness`);
    }
  }
}
console.log(`DSH ${version}: ${contracts} resolved packages and all plugin manifests share one ABI.`);

function readJson(path) { return JSON.parse(readFileSync(path, "utf8")); }
