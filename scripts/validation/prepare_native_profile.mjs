#!/usr/bin/env node
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";

const arguments_ = process.argv.slice(2);
const reuseExact = arguments_[0] === "--reuse-exact";
const outputArguments = reuseExact ? arguments_.slice(1) : arguments_;
const [outputArgument] = outputArguments;
if (!outputArgument || outputArguments.length !== 1) {
  process.stderr.write(
    "Usage: prepare_native_profile.mjs [--reuse-exact] PATH/pnpm-workspace.yaml\n",
  );
  process.exit(64);
}
const output = resolve(outputArgument);
const source = [
  "# Generated inside one isolated validation profile.",
  "packages: []",
  "allowBuilds:",
  "  rclnodejs: true",
  "  es5-ext: false",
  "",
].join("\n");
if (existsSync(output)) {
  if (!reuseExact) {
    process.stderr.write(`clawspine native profile: refusing to overwrite ${output}\n`);
    process.exit(73);
  }
  const stat = lstatSync(output);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== process.getuid?.()) {
    process.stderr.write(`clawspine native profile: existing file is not launcher-owned: ${output}\n`);
    process.exit(73);
  }
  if ((stat.mode & 0o077) !== 0 || readFileSync(output, "utf8") !== source) {
    process.stderr.write(`clawspine native profile: existing file differs from the exact managed profile: ${output}\n`);
    process.exit(73);
  }
  process.exit(0);
}
writeFileSync(output, source, { mode: 0o600, flag: "wx" });
const descriptor = openSync(output, "r");
try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
try {
  const directory = openSync(dirname(output), "r");
  try { fsyncSync(directory); } finally { closeSync(directory); }
} catch {
  // File durability and exclusive creation remain guaranteed.
}
