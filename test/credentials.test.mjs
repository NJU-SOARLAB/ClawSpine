import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { credentialPath, readCredential, storeCredential } from "../scripts/ai/credentials.mjs";

const fixtureKey = ["sk", "fixture-not-a-real-secret"].join("-");

test("empty XDG config uses the home default; relative paths cannot spill into a repository", () => {
  assert.ok(credentialPath({ XDG_CONFIG_HOME: "" }).endsWith("/.config/clawspine/deepseek.env"));
  assert.throws(() => credentialPath({ XDG_CONFIG_HOME: "relative" }), /absolute/u);
  assert.throws(() => credentialPath({ CLAWSPINE_DEEPSEEK_ENV_FILE: "" }), /absolute/u);
});

test("private environment roundtrip is owner-only and refuses accidental replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "clawspine-env-test-"));
  try {
    const file = join(root, "private/deepseek.env");
    storeCredential(fixtureKey, file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(join(root, "private")).mode & 0o777, 0o700);
    assert.equal(readCredential(file), fixtureKey);
    assert.throws(() => storeCredential(["sk", "fixture-replacement"].join("-"), file), { code: "EEXIST" });
    chmodSync(file, 0o644); assert.throws(() => readCredential(file), /owner-only/u);
    chmodSync(file, 0o600);
    writeFileSync(file, "export DEEPSEEK_API_KEY='$(execute something)'\n");
    assert.throws(() => readCredential(file), /invalid credential/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("symlinks and unsafe input cannot become sourced credential files", () => {
  const root = mkdtempSync(join(tmpdir(), "clawspine-env-test-"));
  try {
    const target = join(root, "target.env"), alias = join(root, "alias.env");
    storeCredential(fixtureKey, target); symlinkSync(target, alias);
    assert.throws(() => readCredential(alias));
    for (const key of ["", "sk-123\nexport OTHER=x", "sk-$(arbitrary)", "sk-whitespace key"]) assert.throws(() => storeCredential(key, join(root, "bad.env")));
    const check = spawnSync(process.execPath, ["scripts/ai/credentials.mjs", "check"], {
      cwd: new URL("../", import.meta.url), env: { ...process.env, CLAWSPINE_DEEPSEEK_ENV_FILE: target }, encoding: "utf8",
    });
    assert.equal(check.status, 0); assert.doesNotMatch(check.stdout + check.stderr, /sk-fixture/u);
    assert.match(readFileSync(target, "utf8"), /^export DEEPSEEK_API_KEY=/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("an owner-only FIFO is rejected promptly rather than blocking launch", () => {
  const root = mkdtempSync(join(tmpdir(), "clawspine-env-test-"));
  try {
    const file = join(root, "fifo.env");
    assert.equal(spawnSync("mkfifo", ["-m", "600", file]).status, 0);
    const result = spawnSync(process.execPath, ["scripts/ai/credentials.mjs", "check"], {
      cwd: new URL("../", import.meta.url), env: { ...process.env, CLAWSPINE_DEEPSEEK_ENV_FILE: file },
      encoding: "utf8", timeout: 2_000,
    });
    assert.equal(result.status, 1); assert.equal(result.signal, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
