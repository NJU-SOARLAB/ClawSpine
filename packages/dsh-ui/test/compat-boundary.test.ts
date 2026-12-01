import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "src");

function files(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("rc.6 import boundary", () => {
  it("owns no direct @deepseek-ai ABI references", () => {
    const leaks = files(root).flatMap((path) => {
      return /@deepseek-ai\//.test(readFileSync(path, "utf8"))
        ? [relative(root, path)]
        : [];
    });
    expect(leaks).toEqual([]);
  });

  it("consumes both UI faces through the runtime facade", () => {
    const sources = files(root).map((path) => readFileSync(path, "utf8")).join("\n");
    expect(sources).toContain("@clawspine/dsh-runtime/compat/ui-host");
    expect(sources).toContain("@clawspine/dsh-runtime/compat/ui-client");
  });
});
