import { chmod, lstat, unlink } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { performance } from "node:perf_hooks";
import type { ActuatorChannel } from "../actuator.js";
import { G1_WATCHDOG_TIMEOUT_MS } from "../g1-constants.js";
import { WatchdogController } from "./controller.js";
import { parseWatchdogRequest, type WatchdogRequest, type WatchdogResponse } from "./protocol.js";

export interface WatchdogServerOptions {
  readonly socketPath: string;
  readonly actuator: ActuatorChannel;
  readonly timeoutMs?: number;
  readonly checkIntervalMs?: number;
  readonly now?: () => number;
  readonly onError?: (error: Error) => void;
}

export class WatchdogServer {
  readonly #socketPath: string;
  readonly #actuator: ActuatorChannel;
  readonly #controller: WatchdogController;
  readonly #checkIntervalMs: number;
  readonly #now: () => number;
  readonly #server: Server;
  readonly #sockets = new Set<Socket>();
  readonly #onError: (error: Error) => void;
  #timer: ReturnType<typeof setInterval> | undefined;
  #ready = false;

  constructor(options: WatchdogServerOptions) {
    this.#socketPath = options.socketPath;
    this.#actuator = options.actuator;
    this.#controller = new WatchdogController(
      options.actuator,
      options.timeoutMs ?? G1_WATCHDOG_TIMEOUT_MS,
    );
    this.#checkIntervalMs = options.checkIntervalMs ?? 25;
    if (!Number.isFinite(this.#checkIntervalMs) || this.#checkIntervalMs <= 0) {
      throw new RangeError("watchdog check interval must be a positive finite duration");
    }
    this.#now = options.now ?? (() => performance.now());
    this.#onError = options.onError ?? (() => undefined);
    this.#server = createServer((socket) => this.#accept(socket));
  }

  get controller(): WatchdogController {
    return this.#controller;
  }

  async start(): Promise<void> {
    if (this.#ready) return;
    await prepareSocketPath(this.#socketPath);
    let actuatorStartAttempted = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => reject(error);
        this.#server.once("error", onError);
        this.#server.listen(this.#socketPath, () => {
          this.#server.off("error", onError);
          resolve();
        });
      });
      await chmod(this.#socketPath, 0o600);
      actuatorStartAttempted = true;
      await this.#actuator.start();
      this.#ready = true;
    } catch (error) {
      this.#ready = false;
      if (this.#server.listening) {
        await new Promise<void>((resolve) => this.#server.close(() => resolve()));
      }
      if (actuatorStartAttempted) await this.#actuator.close();
      await removeClosedSocket(this.#socketPath);
      throw error;
    }
    this.#timer = setInterval(() => {
      void this.#controller.check(this.#now()).catch((error: unknown) => {
        this.#report(error);
      });
    }, this.#checkIntervalMs);
  }

  async close(): Promise<void> {
    this.#ready = false;
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
    let firstError: unknown;
    const lease = this.#controller.lease;
    if (lease !== undefined) {
      try {
        await this.#controller.disconnect(lease.leaseId);
      } catch (error) {
        firstError = error;
        this.#report(error);
      }
    }
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
    if (this.#server.listening) {
      try {
        await new Promise<void>((resolve, reject) => {
          this.#server.close((error) => error == null ? resolve() : reject(error));
        });
      } catch (error) {
        firstError ??= error;
      }
    }
    try {
      await this.#actuator.close();
    } catch (error) {
      firstError ??= error;
      this.#report(error);
    }
    try {
      await removeClosedSocket(this.#socketPath);
    } catch (error) {
      firstError ??= error;
    }
    if (firstError !== undefined) throw firstError;
  }

  #accept(socket: Socket): void {
    if (!this.#ready) {
      socket.destroy();
      return;
    }
    this.#sockets.add(socket);
    socket.setEncoding("utf8");
    socket.on("error", (error) => this.#report(error));
    let buffer = "";
    let connectionLeaseId: string | undefined;
    let chain = Promise.resolve();
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 1_000_000) {
        this.#report(new Error("watchdog request buffer exceeded limit"));
        socket.destroy();
        return;
      }
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) continue;
        chain = chain.then(async () => {
          let requestId = "unknown";
          let response: WatchdogResponse;
          try {
            const request = parseWatchdogRequest(line);
            requestId = request.requestId;
            await this.#handle(request);
            if (request.type === "acquire") connectionLeaseId = request.leaseId;
            if (request.type === "release") connectionLeaseId = undefined;
            response = { requestId, ok: true };
          } catch (error) {
            response = {
              requestId,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            };
          }
          if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
        });
      }
    });
    socket.on("close", () => {
      this.#sockets.delete(socket);
      if (connectionLeaseId !== undefined) {
        void this.#controller.disconnect(connectionLeaseId).catch((error: unknown) => {
          this.#report(error);
        });
      }
    });
  }

  async #handle(request: WatchdogRequest): Promise<void> {
    switch (request.type) {
      case "acquire":
        this.#controller.acquire(request.leaseId, request.ownerId, this.#now());
        return;
      case "heartbeat":
        this.#controller.heartbeat(request.leaseId, this.#now());
        return;
      case "twist":
        await this.#controller.sendTwist(request.leaseId, request.message, this.#now());
        return;
      case "joint":
        await this.#controller.sendJointCommand(request.leaseId, request.message, this.#now());
        return;
      case "sonic":
        await this.#controller.sendSonicControlGoal(request.leaseId, request.goal, this.#now());
        return;
      case "release":
        await this.#controller.release(request.leaseId);
    }
  }

  #report(error: unknown): void {
    try {
      this.#onError(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // Error reporting must not disable the watchdog retry loop.
    }
  }
}

async function prepareSocketPath(socketPath: string): Promise<void> {
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) throw new Error(`Refusing to remove non-socket path '${socketPath}'`);
    if (await isSocketAcceptingConnections(socketPath)) {
      throw new Error(`A G1 watchdog already owns actuator socket '${socketPath}'`);
    }
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function removeClosedSocket(socketPath: string): Promise<void> {
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) throw new Error(`Refusing to remove non-socket path '${socketPath}'`);
    if (await isSocketAcceptingConnections(socketPath)) {
      throw new Error(`Refusing to remove active G1 watchdog socket '${socketPath}'`);
    }
    await unlink(socketPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function isSocketAcceptingConnections(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const onConnect = (): void => {
      socket.removeListener("error", onError);
      socket.destroy();
      resolve(true);
    };
    const onError = (error: NodeJS.ErrnoException): void => {
      socket.removeListener("connect", onConnect);
      socket.destroy();
      if (error.code === "ECONNREFUSED" || error.code === "ENOENT") resolve(false);
      else reject(error);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}
