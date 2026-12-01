import { execFileSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Build the flattened dependency view used by the isolated native ROS profile. */
function linkDependencies(source: string, target: string): void {
  mkdirSync(target, { recursive: true });
  for (const name of readdirSync(source)) {
    if (name.startsWith(".")) continue;
    const from = join(source, name);
    const to = join(target, name);
    if (name.startsWith("@")) linkDependencies(from, to);
    else if (!existsSync(to)) symlinkSync(from, to, "dir");
  }
}

it("creates then restores a real Session in separate Node processes with production symlink flags", () => {
  const root = mkdtempSync(join(tmpdir(), "clawspine-native-symlinks-"));
  const require = createRequire(import.meta.url);
  const { NODE_OPTIONS: _inheritedNodeOptions, ...env } = process.env;
  try {
    // Compile the current source into an isolated artifact so a standalone
    // package test never accidentally exercises an older dist build.
    execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"),
      "-p", join(packageRoot, "tsconfig.build.json"), "--outDir", join(root, "local")],
    { cwd: packageRoot, env, stdio: "pipe", timeout: 20_000 });
    writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
    const dependencies = join(root, "dependencies");
    linkDependencies(join(packageRoot, "node_modules"), dependencies);
    linkDependencies(join(packageRoot, "../../node_modules/.pnpm/node_modules"), dependencies);
    symlinkSync(dependencies, join(root, "local/node_modules"), "dir");
    // Two apparent paths onto the identical package graph intentionally mint
    // distinct native Error constructors under --preserve-symlinks.
    symlinkSync(join(root, "local"), join(root, "backend"), "dir");
    copyFileSync(join(packageRoot, "test/fixtures/preserve-symlinks-restart.mjs"), join(root, "run.mjs"));
    const run = (phase: string): Record<string, unknown> => JSON.parse(execFileSync(process.execPath, [
      "--preserve-symlinks", "--preserve-symlinks-main", join(root, "run.mjs"), join(root, "sessions"), phase,
    ], { cwd: root, env, encoding: "utf8", timeout: 10_000 }).trim()) as Record<string, unknown>;
    const first = run("create");
    const second = run("resume");
    expect(first).toMatchObject({ seedMarkers: 0, distinctNativeErrorClasses: true });
    expect(second).toMatchObject({ seedMarkers: 1, sessionId: first.sessionId });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 40_000);
