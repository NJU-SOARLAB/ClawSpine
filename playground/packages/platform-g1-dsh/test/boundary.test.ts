import { readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const platformRoot = join(packageRoot, "..", "platform-g1", "src");

describe("G1 DSH dependency boundaries", () => {
  it("uses only the ClawSpine rc6 facade and keeps Harness out of platform-g1", async () => {
    for (const file of await typescriptFiles(join(packageRoot, "src"))) {
      const source = await readFile(file, "utf8");
      expect(source, file).not.toContain("@deepseek-ai/");
    }
    for (const file of await typescriptFiles(platformRoot)) {
      const source = await readFile(file, "utf8");
      expect(source, file).not.toContain("@deepseek-ai/");
      expect(source, file).not.toContain("dsh-runtime");
      expect(source, file).not.toContain("ImageBlock");
    }
  });

  it("keeps raster conversion in the DSH boundary package", async () => {
    const conversion = await readFile(join(packageRoot, "src", "image-attachments.ts"), "utf8");
    expect(conversion).toContain("saveImage");
    expect(conversion).toContain("image/png");
    expect(conversion).toContain("deflateOffMainThread");
    expect(conversion).not.toContain("deflateSync");
    const platformSource = (await Promise.all(
      (await typescriptFiles(platformRoot)).map((file) => readFile(file, "utf8")),
    )).join("\n");
    expect(platformSource).not.toContain("saveImage");
    expect(platformSource).not.toContain("ContentBlock");
  });
});

async function typescriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? typescriptFiles(path) : [path];
  }))).flat().filter((path) => path.endsWith(".ts"));
}
