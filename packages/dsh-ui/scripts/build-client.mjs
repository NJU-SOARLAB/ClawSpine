import { build } from "esbuild";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Script } from "node:vm";

const packageName = "@clawspine/dsh-ui";
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);

// Retired in 0.1.2: the native Chat target now owns the first message too.
// Incremental tsc builds otherwise keep shipping the obsolete takeover module.
// The package-local rc6 facade moved into dsh-runtime before this upgrade.
// Clean only these known retired output stems, preserving all current assets.
const retiredOutputStems = [
  "client/blank-agent-composer",
  "compat/rc6/client",
  "compat/rc6/host",
];

async function runCompiler(directory, stageDir) {
  await new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [
      require.resolve("typescript/bin/tsc"), "-p", "tsconfig.build.json", "--outDir", stageDir,
    ], { cwd: directory, stdio: "inherit" });
    child.once("error", rejectRun);
    child.once("close", (code, signal) => code === 0
      ? resolveRun()
      : rejectRun(new Error(`ClawSpine UI TypeScript build failed (${signal ?? code})`)));
  });
}

async function bundleClient(directory, stageDir) {
  await build({
    absWorkingDir: directory,
    entryPoints: ["src/client.ts"],
    outfile: join(stageDir, "client.js"),
    bundle: true,
    platform: "browser",
    format: "cjs",
    target: "es2022",
    sourcemap: true,
    external: ["react", "react/*", "@deepseek-ai/*"],
    banner: {
      js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(packageName)}, factory: (require) => { var module = { exports: {} }; var exports = module.exports;`,
    },
    footer: {
      js: "return module.exports; } });",
    },
  });
}

async function filesBelow(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return filesBelow(path);
    if (!entry.isFile()) throw new Error("UI build output must contain only regular files");
    return [path];
  }));
  return nested.flat();
}

/**
 * Build into a private sibling of dist, then atomically replace each artifact.
 * The browser entry publishes last, after its map and other outputs. In
 * particular tsc's intermediate ESM client.js is never visible to a live DSH
 * module scan, and compiler/bundler failures preserve the working build.
 * Injectable build phases let the publication invariant run against failures
 * without changing source files or making the tests invoke another compiler.
 */
export async function buildAndPublish({
  directory = packageDir,
  compile = runCompiler,
  bundle = bundleClient,
} = {}) {
  const stageDir = await mkdtemp(join(directory, ".clawspine-build-"));
  try {
    await compile(directory, stageDir);
    await bundle(directory, stageDir);
    const clientPath = join(stageDir, "client.js");
    const clientSource = await readFile(clientPath, "utf8");
    if (!clientSource.startsWith("window.__ModuleLoader__.load(")) {
      throw new Error("UI client build is missing its native DSH module wrapper");
    }
    // Native DSH batches run as classic scripts; accepting raw ESM here would
    // defer a build error until the user's next page load or hot reload.
    new Script(clientSource, { filename: "@clawspine/dsh-ui/client.js" });
    const outputs = await filesBelow(stageDir);
    outputs.sort((left, right) => Number(left === clientPath) - Number(right === clientPath));
    for (const output of outputs) {
      const destination = join(directory, "dist", relative(stageDir, output));
      await mkdir(dirname(destination), { recursive: true });
      await rename(output, destination);
    }
    await Promise.all(retiredOutputStems.flatMap((stem) =>
      ["js", "js.map", "d.ts", "d.ts.map"].map((extension) =>
        rm(join(directory, "dist", `${stem}.${extension}`), { force: true }))));
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await buildAndPublish();
}
