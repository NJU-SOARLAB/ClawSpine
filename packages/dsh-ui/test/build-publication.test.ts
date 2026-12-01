import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";

type BuildPhase = (directory: string, stageDir: string) => Promise<void>;
const { buildAndPublish } = await import(new URL("../scripts/build-client.mjs", import.meta.url).href) as {
  buildAndPublish(options: { directory: string; compile: BuildPhase; bundle: BuildPhase }): Promise<void>;
};
const directories: string[] = [];
const wrapped = (version: string) => `window.__ModuleLoader__.load({id:"@clawspine/dsh-ui",factory(){return {version:"${version}"}}});\n`;

async function fixture(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "clawspine-ui-publication-"));
  directories.push(directory);
  await mkdir(join(directory, "dist"));
  await writeFile(join(directory, "dist/client.js"), wrapped("working"));
  await writeFile(join(directory, "dist/index.js"), "export const version = 'working';\n");
  return directory;
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe("browser build publication", () => {
  it("keeps the served classic wrapper intact while TypeScript emits intermediate ESM", async () => {
    const directory = await fixture();
    let enterCompile!: () => void;
    let finishCompile!: () => void;
    const entered = new Promise<void>((resolve) => { enterCompile = resolve; });
    const release = new Promise<void>((resolve) => { finishCompile = resolve; });
    const building = buildAndPublish({
      directory,
      compile: async (_directory, stageDir) => {
        await writeFile(join(stageDir, "client.js"), "import { apply } from './client/dashboard.js';\n");
        await writeFile(join(stageDir, "index.js"), "export const version = 'new';\n");
        enterCompile();
        await release;
      },
      bundle: async (_directory, stageDir) => {
        expect(await readFile(join(directory, "dist/client.js"), "utf8")).toBe(wrapped("working"));
        await writeFile(join(stageDir, "client.js.map"), "{\"version\":3}");
        await writeFile(join(stageDir, "client.js"), wrapped("new"));
      },
    });
    await entered;
    try {
      const stillServed = await readFile(join(directory, "dist/client.js"), "utf8");
      expect(stillServed).toBe(wrapped("working"));
      expect(() => new Script(stillServed)).not.toThrow();
    } finally {
      finishCompile();
    }
    await building;
    const published = await readFile(join(directory, "dist/client.js"), "utf8");
    expect(published).toBe(wrapped("new"));
    expect(() => new Script(published)).not.toThrow();
    expect(await readFile(join(directory, "dist/index.js"), "utf8")).toContain("'new'");
    expect((await readdir(directory)).filter((name) => name.startsWith(".clawspine-build-"))).toEqual([]);
  });

  it.each(["compiler", "bundler", "unwrapped output"])("preserves the working build after %s failure", async (failure) => {
    const directory = await fixture();
    await expect(buildAndPublish({
      directory,
      compile: async (_directory, stageDir) => {
        await writeFile(join(stageDir, "client.js"), "import { apply } from './client/dashboard.js';\n");
        await writeFile(join(stageDir, "index.js"), "export const version = 'broken';\n");
        if (failure === "compiler") throw new Error("compiler rejected source");
      },
      bundle: async () => {
        if (failure === "bundler") throw new Error("bundler rejected source");
      },
    })).rejects.toThrow();
    expect(await readFile(join(directory, "dist/client.js"), "utf8")).toBe(wrapped("working"));
    expect(await readFile(join(directory, "dist/index.js"), "utf8")).toContain("'working'");
    expect((await readdir(directory)).filter((name) => name.startsWith(".clawspine-build-"))).toEqual([]);
  });
});
