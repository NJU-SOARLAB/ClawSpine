#!/usr/bin/env node
import { DirectRosActuatorChannel } from "./actuator.js";
import { G1_WATCHDOG_TIMEOUT_MS } from "./g1-constants.js";
import { DEFAULT_G1_WATCHDOG_SOCKET } from "./platform.js";
import { RclNodejsRosPort } from "./rclnodejs-port.js";
import { SonicActuatorChannel } from "./sonic/channel.js";
import type { G1ControllerKind } from "./watchdog/client.js";
import { WatchdogServer } from "./watchdog/server.js";

interface CliOptions {
  readonly socketPath: string;
  readonly nodeName: string;
  readonly timeoutMs: number;
  readonly controller: G1ControllerKind;
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  const ros = new RclNodejsRosPort({
    nodeName: options.nodeName,
    // The CLI must zero/stand before ROS teardown on SIGINT/SIGTERM.
    removeSignalHandlers: true,
  });
  // Exactly one controller owns the process actuator authority, so the
  // watchdog remains the single publisher whichever one a deployment selects.
  const actuator = options.controller === "sonic"
    ? new SonicActuatorChannel({ ros, ownerId: `g1-watchdog-${process.pid}` })
    : new DirectRosActuatorChannel(ros, `g1-watchdog-${process.pid}`);
  const server = new WatchdogServer({
    socketPath: options.socketPath,
    actuator,
    timeoutMs: options.timeoutMs,
    onError: (error) => {
      process.stderr.write(`G1 watchdog safety action failed: ${error.stack ?? error.message}\n`);
    },
  });

  await ros.start();
  try {
    await server.start();
  } catch (error) {
    await ros.close();
    throw error;
  }
  process.stdout.write(
    `ClawSpine G1 watchdog listening on ${options.socketPath} (${options.timeoutMs}ms, controller ${options.controller})\n`,
  );

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= (async () => {
      try {
        await server.close();
      } finally {
        await ros.close();
      }
    })();
    return closing;
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      void close().then(
        () => process.exitCode = 0,
        (error: unknown) => {
          process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
          process.exitCode = 1;
        },
      );
    });
  }
}

function parseArguments(args: readonly string[]): CliOptions {
  let socketPath = DEFAULT_G1_WATCHDOG_SOCKET;
  let nodeName = "clawspine_g1_watchdog";
  let timeoutMs = G1_WATCHDOG_TIMEOUT_MS;
  let controller: G1ControllerKind = "cmd_vel";
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]!;
    if (argument === "--help" || argument === "-h") {
      process.stdout.write(
        "Usage: clawspine-g1-watchdog [--socket PATH] [--node-name NAME] "
          + "[--timeout-ms 1000] [--controller cmd_vel|sonic]\n",
      );
      process.exit(0);
    }
    const value = args[index + 1];
    if (argument === "--socket" && value !== undefined) {
      socketPath = value;
      index += 1;
    } else if (argument === "--node-name" && value !== undefined) {
      nodeName = value;
      index += 1;
    } else if (argument === "--timeout-ms" && value !== undefined) {
      timeoutMs = Number(value);
      index += 1;
    } else if (argument === "--controller" && value !== undefined) {
      if (value !== "cmd_vel" && value !== "sonic") {
        throw new TypeError("--controller must be cmd_vel or sonic");
      }
      controller = value;
      index += 1;
    } else {
      throw new TypeError(`Unknown or incomplete argument '${argument}'`);
    }
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError("--timeout-ms must be a positive number");
  }
  return { socketPath, nodeName, timeoutMs, controller };
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
