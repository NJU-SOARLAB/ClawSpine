import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveConfig } from "../src/config.js";
import { createHarness, eventually, FakeProtocolServer, TEST_TOKEN_ENV } from "./helpers.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length > 0) await cleanup.pop()?.();
});

describe("DSH adapter configuration and lifecycle", () => {
  it("accepts credentials only by environment reference and fixes both deployment identities", () => {
    process.env.CLAWSPINE_TEST_TOKEN = "secret-from-env";
    try {
      const resolved = resolveConfig({
        agents: [{
          pluginId: "hr-safeguard",
          robotId: "robot-1",
          clientId: "dsh:hr-safeguard:robot-1",
          principalId: "agent:safety-robot-1",
          tokenEnv: "CLAWSPINE_TEST_TOKEN",
        }],
      });
      expect(resolved.agents[0]).toMatchObject({
        endpoint: "ws://127.0.0.1:9090/ws",
        clientId: "dsh:hr-safeguard:robot-1",
        principalId: "agent:safety-robot-1",
        openMode: "restore-or-create",
      });
      expect(resolved.agents[0]?.auth).toEqual({ token: "secret-from-env" });
      expect(JSON.stringify(resolved)).not.toContain("secret-from-env");
    } finally {
      delete process.env.CLAWSPINE_TEST_TOKEN;
    }

    expect(resolveConfig({
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        clientId: "policy-map-key",
        principalId: "trusted-principal",
        tokenEnv: TEST_TOKEN_ENV,
      }],
    }).agents[0]).toMatchObject({ clientId: "policy-map-key", principalId: "trusted-principal" });
    expect(() => resolveConfig({
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "trusted",
      }],
    })).toThrow(/requires tokenEnv/);
    expect(() => resolveConfig({
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "trusted",
        tokenEnv: TEST_TOKEN_ENV,
        metadata: { auth_token: "must-not-go-on-wire" },
      }],
    })).toThrow(/hello metadata/);
  });

  it("uses full G1 RobotProfile topic keys and requires explicit wire aliases", () => {
    const defaults = resolveConfig();
    expect(Object.keys(defaults.topicFreshnessMs)).toContain("/g1/imu");
    expect(Object.keys(defaults.topicFreshnessMs)).toContain("/odin1/odometry");
    expect(defaults.topicFreshnessMs).not.toHaveProperty("imu");

    const mapped = resolveConfig({
      topicFreshnessMs: { "/g1/imu": 250 },
      topicHealthAliases: { "/g1/imu": "transitional_imu" },
    });
    expect(mapped.topicHealthAliases).toEqual({ "/g1/imu": "transitional_imu" });
    expect(() => resolveConfig({
      topicFreshnessMs: { "/g1/imu": 250 },
      topicHealthAliases: { "/unknown": "imu" },
    })).toThrow(/no topicFreshnessMs entry/);
  });

  it("exposes all six Cordis services and fails stop on principal mismatch", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    server.principalForClient = () => "attacker";
    cleanup.push(() => server.close());
    const harness = await createHarness({
      endpoint,
      reconnect: { enabled: false },
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "dsh:hr-safeguard:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
      }],
    });
    cleanup.push(() => harness.dispose());

    expect(harness.ctx.get("clawspineRuntime")).toBeDefined();
    expect(harness.ctx.get("clawspineTools")).toBeDefined();
    expect(harness.ctx.get("clawspineEvents")).toBeDefined();
    expect(harness.ctx.get("clawspineSafety")).toBeDefined();
    expect(harness.ctx.get("clawspineTelemetry")).toBeDefined();
    expect(harness.ctx.get("clawspineAgents")).toBeDefined();
    await eventually(() => /principal/i.test(harness.adapter.safety.getSnapshot("robot-1").reason ?? ""));
    expect(harness.adapter.get("robot-1", "hr-safeguard")?.session).toBeNull();
    expect(server.calls).toHaveLength(0);
  });

  it("removes connections, tools, and agent ownership on HMR restart/dispose", async () => {
    const server = new FakeProtocolServer();
    const endpoint = await server.start();
    cleanup.push(() => server.close());
    const harness = await createHarness({
      endpoint,
      agents: [{
        pluginId: "hr-safeguard",
        robotId: "robot-1",
        principalId: "dsh:hr-safeguard:robot-1",
        tokenEnv: TEST_TOKEN_ENV,
      }],
    });
    cleanup.push(() => harness.dispose());
    const initialCount = harness.tools.definitions.size;
    expect(initialCount).toBeGreaterThan(10);
    await eventually(() => harness.supervisor.subscriptions.length === 1);
    await harness.fiber.restart();
    await eventually(() => server.hellos.length >= 2);
    expect(harness.tools.definitions.size).toBe(initialCount);
    expect(harness.ctx.get("clawspineRuntime")).not.toBe(harness.adapter);
    expect(harness.supervisor.subscriptions[0]?.closed).toBe(true);
    expect(harness.supervisor.subscriptions).toHaveLength(2);
    expect(harness.supervisor.opens.map(({ mode }) => mode)).toEqual([
      "restore-or-create",
      "restore-or-create",
    ]);

    await harness.fiber.dispose();
    expect(harness.tools.definitions.size).toBe(0);
    expect(harness.supervisor.disposed).toContain("robot-1/hr-safeguard");
    expect(harness.supervisor.subscriptions.every((subscription) => subscription.closed)).toBe(true);
    cleanup.pop();
  });

  it("depends only on the native transport/runtime packages, not retired agent hosts", () => {
    const packageDir = join(import.meta.dirname, "..");
    const ownPackage = readFileSync(join(packageDir, "package.json"), "utf8");
    expect(ownPackage).not.toMatch(/"(?:openclaw|zeroclaw|@clawspine\/adapter-openclaw)"\s*:/i);
  });
});
