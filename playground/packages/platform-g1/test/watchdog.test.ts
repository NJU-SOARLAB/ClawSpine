import { mkdtemp, rmdir, stat } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ActuatorAuthority,
  DirectRosActuatorChannel,
  G1CommandValidationError,
} from "../src/actuator.js";
import { G1_JOINT_NAMES } from "../src/g1-constants.js";
import { FakeActuator, FakeRosPort } from "./helpers.js";
import { WatchdogClientChannel } from "../src/watchdog/client.js";
import { WatchdogController, WatchdogLeaseError } from "../src/watchdog/controller.js";
import { WatchdogServer } from "../src/watchdog/server.js";

describe("WatchdogController", () => {
  it("directly zero/stands at the default 1000ms lease boundary", async () => {
    const ros = new FakeRosPort();
    const actuator = new DirectRosActuatorChannel(
      ros,
      "watchdog-test",
      new ActuatorAuthority(),
    );
    await actuator.start();
    const watchdog = new WatchdogController(actuator);
    watchdog.acquire("lease-a", "main-agent", 1_000);

    expect(await watchdog.check(1_999)).toBe(false);
    expect(ros.publishers[0]!.messages).toHaveLength(0);
    expect(await watchdog.check(2_000)).toBe(true);
    expect(ros.publishers[0]!.messages).toEqual([{
      linear: { x: 0, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: 0 },
    }]);
    expect(ros.publishers[1]!.messages).toHaveLength(1);
    expect((ros.publishers[1]!.messages[0] as { name: string[] }).name).toEqual(G1_JOINT_NAMES);
    expect(watchdog.lease).toBeUndefined();
    expect(await watchdog.check(3_000)).toBe(false);
    await actuator.close();
  });

  it("enforces one exclusive actuator lease", async () => {
    const actuator = new FakeActuator();
    const watchdog = new WatchdogController(actuator);
    watchdog.acquire("lease-a", "owner-a", 0);

    expect(() => watchdog.acquire("lease-b", "owner-b", 0)).toThrow(WatchdogLeaseError);
    await watchdog.release("lease-a");
    watchdog.acquire("lease-b", "owner-b", 1);
    expect(watchdog.lease?.ownerId).toBe("owner-b");
  });

  it("rejects unsafe commands without renewing their lease", async () => {
    const actuator = new FakeActuator();
    const watchdog = new WatchdogController(actuator);
    watchdog.acquire("lease-a", "owner-a", 100);

    await expect(watchdog.sendTwist("lease-a", {
      linear: { x: 2, y: 0, z: 0 },
      angular: { x: 0, y: 0, z: 0 },
    }, 200)).rejects.toBeInstanceOf(G1CommandValidationError);
    expect(watchdog.lease?.lastSeenAtMs).toBe(100);
    expect(actuator.twists).toHaveLength(0);
  });
});

describe("WatchdogServer lease IPC", () => {
  it("rejects a second process lease and releases with zero/stand", async () => {
    const directory = await mkdtemp(join(tmpdir(), "clawspine-g1-watchdog-"));
    const socketPath = join(directory, "watchdog.sock");
    const actuator = new FakeActuator();
    const server = new WatchdogServer({
      socketPath,
      actuator,
      checkIntervalMs: 10_000,
    });
    const first = new WatchdogClientChannel({
      socketPath,
      ownerId: "first",
      heartbeatIntervalMs: 100,
    });
    const second = new WatchdogClientChannel({
      socketPath,
      ownerId: "second",
      heartbeatIntervalMs: 100,
    });
    const rivalActuator = new FakeActuator("rival-watchdog");
    const rivalServer = new WatchdogServer({
      socketPath,
      actuator: rivalActuator,
      checkIntervalMs: 10_000,
    });

    await server.start();
    try {
      expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
      await expect(rivalServer.start()).rejects.toThrow("already owns actuator socket");
      expect(rivalActuator.startCount).toBe(0);
      await first.start();
      await first.sendTwist({
        linear: { x: 0.2, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: 0 },
      });
      expect(actuator.twists.at(-1)?.linear.x).toBe(0.2);
      await expect(second.start()).rejects.toThrow("already held");
      expect(server.controller.lease?.ownerId).toBe("first");
      await first.close();
      expect(actuator.stopCount).toBe(1);
      await second.start();
      expect(server.controller.lease?.ownerId).toBe("second");
      await second.close();
      expect(actuator.stopCount).toBe(2);
    } finally {
      await first.close();
      await second.close();
      await server.close();
    }
    await rmdir(directory);
    expect(actuator.startCount).toBe(1);
    expect(actuator.closeCount).toBe(1);
  });

  it("zero/stands when a lease-holding IPC peer disconnects without release", async () => {
    const directory = await mkdtemp(join(tmpdir(), "clawspine-g1-watchdog-disconnect-"));
    const socketPath = join(directory, "watchdog.sock");
    const actuator = new FakeActuator();
    const server = new WatchdogServer({
      socketPath,
      actuator,
      checkIntervalMs: 10_000,
    });
    await server.start();
    const socket = createConnection(socketPath);
    socket.setEncoding("utf8");
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("error", reject);
      });
      socket.write(`${JSON.stringify({
        requestId: "acquire-disconnect-test",
        leaseId: "disconnect-test-lease",
        ownerId: "disconnect-test-owner",
        type: "acquire",
      })}\n`);
      await new Promise<void>((resolve, reject) => {
        const onData = (chunk: string): void => {
          if (!chunk.includes("\n")) return;
          socket.off("error", reject);
          resolve();
        };
        socket.on("data", onData);
        socket.once("error", reject);
      });
      expect(server.controller.lease?.ownerId).toBe("disconnect-test-owner");
      socket.destroy();
      await waitUntil(() => actuator.stopCount === 1);
      expect(server.controller.lease).toBeUndefined();
    } finally {
      socket.destroy();
      await server.close();
      await rmdir(directory);
    }
  });

  it("propagates AbortSignal at IPC while a following stop waits for the old command to drain", async () => {
    const directory = await mkdtemp(join(tmpdir(), "clawspine-g1-abort-"));
    const socketPath = join(directory, "watchdog.sock");
    const actuator = new FakeActuator();
    const oldCommand = deferred<void>();
    let blockFirstCommand = true;
    actuator.onTwist = () => {
      if (!blockFirstCommand) return;
      blockFirstCommand = false;
      return oldCommand.promise;
    };
    const server = new WatchdogServer({ socketPath, actuator, checkIntervalMs: 10_000 });
    const client = new WatchdogClientChannel({ socketPath, heartbeatIntervalMs: 100 });
    await server.start();
    try {
      await client.start();
      const controller = new AbortController();
      const reason = new Error("cancelled at execution boundary");
      const command = client.sendTwist({
        linear: { x: 1, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: 0 },
      }, controller.signal);
      await waitUntil(() => actuator.twists.length === 1);
      controller.abort(reason);
      await expect(command).rejects.toBe(reason);

      let stopped = false;
      const stop = client.zeroAndStand().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      oldCommand.resolve();
      await stop;
      expect(actuator.twists.at(-1)).toEqual({
        linear: { x: 0, y: 0, z: 0 },
        angular: { x: 0, y: 0, z: 0 },
      });
      expect(actuator.jointCommands).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
    await rmdir(directory);
  });
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("condition was not met");
}
