#!/usr/bin/env node
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const KEY_ENV = "DEEPSEEK_API_KEY";
export function credentialPath(env = process.env) {
  const base = env.XDG_CONFIG_HOME || join(homedir(), ".config");
  const selected = env.CLAWSPINE_DEEPSEEK_ENV_FILE ?? join(base, "clawspine", "deepseek.env");
  if (!isAbsolute(selected)) throw new Error("private credential path must be absolute");
  return resolve(selected);
}
function requirePrivate(stat, directory = false) {
  if (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0
    || !(directory ? stat.isDirectory() : stat.isFile())) throw new Error("credential path must be owner-only with the correct file type");
}
export function readCredential(file = credentialPath()) {
  requirePrivate(lstatSync(dirname(file)), true);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd); requirePrivate(stat);
    if (stat.size > 1024) throw new Error("invalid credential file");
    const match = /^export DEEPSEEK_API_KEY='(sk-[A-Za-z0-9_.-]{10,512})'\n$/u.exec(readFileSync(fd, "utf8"));
    if (!match) throw new Error("invalid credential file; executable shell syntax is not accepted");
    return match[1];
  } finally { closeSync(fd); }
}
export function storeCredential(key, file = credentialPath()) {
  if (!/^sk-[A-Za-z0-9_.-]{10,512}$/u.test(key)) throw new Error("invalid DeepSeek credential format");
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  requirePrivate(lstatSync(dirname(file)), true);
  // No overwrite: changing an existing credential is an explicit user operation.
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, `export ${KEY_ENV}='${key}'\n`); } finally { closeSync(fd); }
}
async function main() {
  const command = process.argv[2];
  if (process.argv.length !== 3 || !["store", "read", "check"].includes(command)) throw new Error("Usage: credentials.mjs store|read|check (key only via stdin; path via CLAWSPINE_DEEPSEEK_ENV_FILE)");
  if (command === "store") {
    let input = "";
    for await (const chunk of process.stdin) {
      input += chunk;
      if (input.length > 1024) throw new Error("credential input too long");
    }
    storeCredential(input.replace(/\r?\n$/u, ""));
    process.stdout.write("Private DeepSeek environment saved (owner-only).\n");
  } else {
    const value = readCredential();
    // `read` is exclusively for a tracing-disabled launcher command substitution.
    process.stdout.write(command === "read" ? value : "Private DeepSeek environment is valid.\n");
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    const safe = error?.code === "EEXIST" ? "credential file already exists; refusing replacement"
      : error?.code === "ENOENT" ? "credential file is absent"
      : "credential operation failed; check file ownership, permissions, and format";
    process.stderr.write(`clawspine: ${safe}\n`); process.exitCode = 1;
  });
}
