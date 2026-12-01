import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RclNodejsRosPort, resolveRclnodejsEntry } from "../src/rclnodejs-port.js";
import { G1_TOPICS } from "../src/topics.js";

const temporaryDirectories: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function nativePeerFixture(version = "2.1.1") {
  const directory = mkdtempSync(join(tmpdir(), "clawspine-native-peer-"));
  temporaryDirectories.push(directory);
  const profile = join(directory, "profile");
  const physicalPackage = join(directory, "physical-store", "rclnodejs");
  mkdirSync(join(profile, "node_modules"), { recursive: true });
  mkdirSync(physicalPackage, { recursive: true });
  const anchor = join(profile, "package.json");
  writeFileSync(anchor, JSON.stringify({ name: "test-dsh-profile", private: true }));
  writeFileSync(join(physicalPackage, "package.json"), JSON.stringify({ name: "rclnodejs", version, main: "index.cjs" }));
  writeFileSync(join(physicalPackage, "index.cjs"), `
module.exports = {
  init: async () => {}, shutdown() {}, QoS: class {},
  Node: class { spin() {} destroy() {} },
};
`);
  symlinkSync(physicalPackage, join(profile, "node_modules", "rclnodejs"), "dir");
  return { directory, anchor, physicalEntry: join(physicalPackage, "index.cjs") };
}

describe("native peer resolution", () => {
  it("defaults to the package-local Node resolution when no profile anchor is configured", () => {
    vi.stubEnv("CLAWSPINE_RCLNODEJS_RESOLVE_FROM", undefined);
    const require = createRequire(import.meta.url);
    let expected: string | undefined;
    try { expected = require.resolve("rclnodejs"); } catch { /* Optional peer absent in portable CI. */ }
    if (expected === undefined) {
      expect(() => resolveRclnodejsEntry()).toThrow("from the platform package");
    } else {
      expect(resolveRclnodejsEntry()).toBe(realpathSync(expected));
    }
  });

  it("resolves and loads a profile-owned native peer by its physical entry", async () => {
    const fixture = nativePeerFixture();
    vi.stubEnv("CLAWSPINE_RCLNODEJS_RESOLVE_FROM", fixture.anchor);
    expect(resolveRclnodejsEntry()).toBe(realpathSync(fixture.physicalEntry));
    const port = new RclNodejsRosPort();
    await port.start();
    await port.close();
  });

  it("rejects relative paths, non-manifests and missing anchors without a fallback", () => {
    const fixture = nativePeerFixture();
    for (const anchor of ["", "profile/package.json", fixture.directory, fixture.physicalEntry, join(fixture.directory, "missing", "package.json")]) {
      expect(() => resolveRclnodejsEntry(anchor)).toThrow("absolute path to an existing package.json manifest");
    }
    for (const invalid of ["not json", "[]", "null"]) {
      writeFileSync(fixture.anchor, invalid);
      expect(() => resolveRclnodejsEntry(fixture.anchor)).toThrow("absolute path to an existing package.json manifest");
    }
  });

  it("rejects a profile with the wrong native peer version", () => {
    const fixture = nativePeerFixture("2.1.0");
    expect(() => resolveRclnodejsEntry(fixture.anchor)).toThrow("rclnodejs@2.1.1");
  });
});

describe("RclNodejsRosPort", () => {
  it("maps the injectable port to the real 2.1.1 Node/QoS API shape", async () => {
    const qosArguments: number[][] = [];
    const calls: string[] = [];
    class Qos {
      static readonly HistoryPolicy = { RMW_QOS_POLICY_HISTORY_KEEP_LAST: 11 };
      static readonly ReliabilityPolicy = {
        RMW_QOS_POLICY_RELIABILITY_RELIABLE: 21,
        RMW_QOS_POLICY_RELIABILITY_BEST_EFFORT: 22,
      };
      static readonly DurabilityPolicy = {
        RMW_QOS_POLICY_DURABILITY_VOLATILE: 31,
        RMW_QOS_POLICY_DURABILITY_TRANSIENT_LOCAL: 32,
      };
      constructor(...args: number[]) {
        qosArguments.push(args);
      }
    }
    class Node {
      constructor(readonly name: string) {
        calls.push(`node:${name}`);
      }
      spin(): void { calls.push("spin"); }
      createSubscription(
        type: string,
        topic: string,
        _options: unknown,
        _listener: (message: unknown) => void,
      ): object {
        calls.push(`subscribe:${type}:${topic}`);
        return {};
      }
      createPublisher(type: string, topic: string): { publish: (message: unknown) => void } {
        calls.push(`publish:${type}:${topic}`);
        return { publish: () => calls.push(`message:${topic}`) };
      }
      destroySubscription(): void { calls.push("destroy-subscription"); }
      destroyPublisher(): void { calls.push("destroy-publisher"); }
      destroy(): void { calls.push("destroy-node"); }
    }
    const init = vi.fn(async () => undefined);
    const shutdown = vi.fn();
    const removeSignalHandlers = vi.fn();
    const port = new RclNodejsRosPort({
      nodeName: "test_g1",
      removeSignalHandlers: true,
      loadModule: async () => ({
        default: { Node, QoS: Qos, init, shutdown, removeSignalHandlers },
      }),
    });

    await port.start();
    const subscription = await port.subscribe(G1_TOPICS.imu, () => undefined);
    const publisher = await port.createPublisher(G1_TOPICS.commandVelocity);
    await publisher.publish({
      linear: { x: 0, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: 0 },
    });
    await subscription.close();
    await publisher.close();
    await port.close();

    expect(init).toHaveBeenCalledOnce();
    expect(removeSignalHandlers).toHaveBeenCalledOnce();
    expect(qosArguments).toEqual([
      [11, 10, 22, 31],
      [11, 10, 21, 31],
    ]);
    expect(calls).toContain("subscribe:sensor_msgs/msg/Imu:/g1/imu");
    expect(calls).toContain("publish:geometry_msgs/msg/Twist:/g1/cmd_vel");
    expect(calls.slice(-3)).toEqual(["destroy-subscription", "destroy-publisher", "destroy-node"]);
    expect(shutdown).toHaveBeenCalledOnce();
  });
});
