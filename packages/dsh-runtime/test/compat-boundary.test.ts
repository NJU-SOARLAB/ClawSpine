import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DSH_COMPATIBILITY, DSH_RC6_COMPATIBILITY } from "../src/compat/index.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  }));
  return nested.flat().filter((path) => path.endsWith(".ts"));
}

describe("DSH 0.2.2-rc.5 compatibility boundary", () => {
  it("keeps every upstream ABI reference inside src/compat", async () => {
    const sourceRoot = join(root, "src");
    const files = await sourceFiles(sourceRoot);
    for (const file of files) {
      if (relative(sourceRoot, file).startsWith(`compat${sep}`)) continue;
      const source = await readFile(file, "utf8");
      expect(source, file).not.toContain("@deepseek-ai/");
    }
  });

  it("pins the exact preview ABI in package peers", async () => {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
      peerDependencies: Record<string, string>;
    };
    expect(DSH_COMPATIBILITY).toEqual({ harness: "0.2.2-rc.5", cordis: "4.1.0" });
    expect(DSH_RC6_COMPATIBILITY).toBe(DSH_COMPATIBILITY);
    for (const [name, version] of Object.entries(manifest.peerDependencies)) {
      if (name.startsWith("@deepseek-ai/dsh-")) expect(version).toBe(DSH_COMPATIBILITY.harness);
    }
  });

  it("publishes separate Host and Client rc.6 UI facades", async () => {
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as {
      exports: Record<string, unknown>;
    };
    expect(manifest.exports).toHaveProperty("./compat/ui-host");
    expect(manifest.exports).toHaveProperty("./compat/ui-client");
  });
});
