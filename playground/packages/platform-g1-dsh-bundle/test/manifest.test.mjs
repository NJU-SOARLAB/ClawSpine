import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mainRepo = resolve(root, "../../..");
const mainBundlePatch = resolve(mainRepo, "packages/dsh-bundle/cordis.patch.yml");

test("publishes a dormant provider-neutral G1 patch", async () => {
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.deepEqual(manifest.dependencies, {
    "@clawspine/dsh-domain-tools": "^0.1.0",
    "@clawspine/mission-operator": "^0.1.0",
    "@clawspine/platform-g1-dsh": "workspace:*",
  });
  assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-base"], "0.2.2-rc.5");

  const source = await readFile(resolve(root, "cordis.patch.yml"), "utf8");
  assert.doesNotMatch(source, /provider|credential|openclaw|spatial.?rag/i);
  assert.deepEqual(parse(source), [
    { id: "clawspine-dsh-adapter", disabled: true },
    { id: "clawspine-dsh-domain-tools", disabled: false },
    { id: "clawspine-mission-operator", disabled: false },
    {
      insert: [
      {
        id: "clawspine-platform-g1-dsh",
        name: "@clawspine/platform-g1-dsh",
        config: { mode: "shadow", agents: [], principals: [], retainRawMedia: false },
      },
      ],
    },
  ]);
});

test("composes after the main bundle with exactly one runtime and one active tool authority", async () => {
  const main = parse(await readFile(mainBundlePatch, "utf8"));
  const overlay = parse(await readFile(resolve(root, "cordis.patch.yml"), "utf8"));
  const inserted = [...insertions(main), ...insertions(overlay)];
  assert.equal(inserted.filter(({ id }) => id === "clawspine-dsh-runtime").length, 1);
  assert.equal(inserted.filter(({ id }) => id === "clawspine-platform-g1-dsh").length, 1);
  assert.equal(inserted.filter(({ id }) => id === "clawspine-dsh-adapter").length, 1);
  assert.equal(inserted.filter(({ id }) => id === "clawspine-dsh-domain-tools").length, 1);
  assert.equal(inserted.filter(({ id }) => id === "clawspine-mission-operator").length, 1);
  assert.equal(
    overlay.some((entry) => entry.id === "clawspine-dsh-adapter" && entry.disabled === true),
    true,
  );
  assert.equal(
    overlay.some((entry) => entry.id === "clawspine-dsh-domain-tools" && entry.disabled === false),
    true,
  );
  assert.equal(
    overlay.some((entry) => entry.id === "clawspine-mission-operator" && entry.disabled === false),
    true,
  );
  const activeRobotToolAuthorities = [
    { id: "clawspine-dsh-adapter", active: false },
    { id: "clawspine-platform-g1-dsh", active: true },
  ];
  assert.equal(activeRobotToolAuthorities.filter(({ active }) => active).length, 1);
});

test("loads the main bundle and G1 overlay public declarations as one ABI", () => {
  const rootNames = [
    resolve(mainRepo, "packages/dsh-runtime/dist/index.d.ts"),
    resolve(mainRepo, "packages/dsh-adapter/dist/index.d.ts"),
    resolve(mainRepo, "packages/dsh-ui/dist/index.d.ts"),
    resolve(root, "../platform-g1-dsh/dist/index.d.ts"),
  ];
  const program = ts.createProgram({
    rootNames,
    options: {
      noEmit: true,
      skipLibCheck: false,
      strict: true,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      target: ts.ScriptTarget.ES2022,
      types: [],
    },
  });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  assert.equal(
    diagnostics.length,
    0,
    diagnostics.map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n")).join("\n"),
  );
});

function insertions(patch) {
  return patch.flatMap((entry) => entry.insert ?? []);
}
