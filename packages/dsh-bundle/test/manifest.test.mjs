import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("manifest points at a valid bundle patch", async () => {
  const manifest = JSON.parse(await readFile(resolve(root, "package.json"), "utf8"));
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-base"], "0.2.2-rc.5");
  assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-llm-pi-ai"], "0.2.2-rc.5");
  assert.deepEqual(Object.keys(manifest.dependencies).sort(), [
    "@clawspine/dsh-adapter",
    "@clawspine/dsh-domain-tools",
    "@clawspine/dsh-runtime",
    "@clawspine/dsh-ui",
    "@clawspine/hr-maintenance",
    "@clawspine/hr-navigation",
    "@clawspine/hr-safeguard",
    "@clawspine/mission-agent",
    "@clawspine/mission-operator",
    "@clawspine/mission-store-json",
  ]);
  for (const version of Object.values(manifest.dependencies)) assert.equal(version, "workspace:*");
});

test("patch disables built-in routes, keeps the provider adapter dormant, and mounts composable rows", async () => {
  const document = parse(await readFile(resolve(root, "cordis.patch.yml"), "utf8"));
  assert.deepEqual(document, [
    {
      id: "agent-default-model",
      config: {
        provider: "clawspine-unconfigured",
        model: "clawspine-unconfigured",
      },
    },
    { id: "llm-deepseek", disabled: true },
    { id: "web", disabled: false, config: {} },
    { id: "web-search-deepseek", disabled: true, config: {} },
    { id: "web-fetch-http", disabled: true },
    { id: "tool-web", disabled: true, config: {} },
    {
      id: "llm-pi-ai",
      config: { providers: {} },
    },
    {
      insert: [
        {
          id: "clawspine-dsh-runtime",
          name: "@clawspine/dsh-runtime",
          config: { modelRoles: [] },
        },
        { id: "clawspine-hr-safeguard", name: "@clawspine/hr-safeguard" },
        { id: "clawspine-hr-maintenance", name: "@clawspine/hr-maintenance" },
        { id: "clawspine-hr-navigation", name: "@clawspine/hr-navigation" },
        { id: "clawspine-mission-agent", name: "@clawspine/mission-agent" },
        { id: "clawspine-mission-store-json", name: "@clawspine/mission-store-json" },
        {
          id: "clawspine-dsh-domain-tools",
          name: "@clawspine/dsh-domain-tools",
          disabled: true,
        },
        {
          id: "clawspine-mission-operator",
          name: "@clawspine/mission-operator",
          disabled: true,
          config: { maxMissionDurationMs: 300000 },
        },
        {
          id: "clawspine-dsh-adapter",
          name: "@clawspine/dsh-adapter",
          disabled: true,
          config: {
            endpoint: "ws://127.0.0.1:9090/ws",
            agents: [],
          },
        },
        { id: "clawspine-dsh-ui", name: "@clawspine/dsh-ui" },
      ],
    },
  ]);
});
