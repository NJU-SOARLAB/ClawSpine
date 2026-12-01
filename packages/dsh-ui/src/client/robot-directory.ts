import type { ClientConnectionRpc } from "@clawspine/dsh-runtime/compat/ui-client";
import type { RobotViewDirectory } from "../types.js";
import { RobotViewRpcClient } from "./rpc.js";

export const EMPTY_ROBOT_DIRECTORY: RobotViewDirectory = Object.freeze({
  cursor: 0, telemetryAvailable: false, generatedAtMs: 0, robots: Object.freeze([]),
});

export interface RobotDirectorySource {
  getSnapshot(): RobotViewDirectory;
  subscribe(listener: () => void): () => void;
}

export function robotConnected(directory: RobotViewDirectory, robotId: string): boolean {
  return directory.telemetryAvailable
    && directory.robots.some((robot) => robot.robotId === robotId && robot.synchronized);
}

/** Shared platform discovery. HR availability is neither requested nor inferred. */
export class RobotDirectoryStore implements RobotDirectorySource {
  readonly #rpc: RobotViewRpcClient;
  readonly #listeners = new Set<() => void>();
  #snapshot = EMPTY_ROBOT_DIRECTORY;
  #controller: AbortController | undefined;

  constructor(rpc: ClientConnectionRpc) { this.#rpc = new RobotViewRpcClient(rpc); }

  readonly getSnapshot = (): RobotViewDirectory => this.#snapshot;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  start(): () => void {
    if (this.#controller) throw new Error("Robot directory already started");
    const controller = new AbortController();
    this.#controller = controller;
    void (async () => {
      let initialized = false;
      let cursor = 0;
      while (!controller.signal.aborted) {
        try {
          const next = initialized
            ? await this.#rpc.watch(cursor, controller.signal)
            : await this.#rpc.list(controller.signal);
          if (controller.signal.aborted) break;
          initialized = true;
          cursor = next.cursor;
          this.#publish(next);
        } catch {
          if (controller.signal.aborted) break;
          initialized = false;
          // Preserve last-seen robot/session identities for reconnection, never
          // stale connected status. No stale observation is marked current.
          this.#publish({ ...this.#snapshot, telemetryAvailable: false });
          await new Promise<void>((resolve) => {
            const finish = (): void => {
              clearTimeout(timer);
              controller.signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, 1_000);
            controller.signal.addEventListener("abort", finish, { once: true });
          });
        }
      }
    })();
    return () => {
      controller.abort();
      if (this.#controller === controller) {
        this.#controller = undefined;
        this.#publish(EMPTY_ROBOT_DIRECTORY);
      }
    };
  }

  #publish(snapshot: RobotViewDirectory): void {
    this.#snapshot = snapshot;
    for (const listener of this.#listeners) listener();
  }
}
