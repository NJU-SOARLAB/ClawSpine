import type { ClientConnectionRpc } from "@clawspine/dsh-runtime/compat/ui-client";
import type { AgentWorkspaceDirectory } from "../types.js";
import { AgentWorkspaceRpcClient } from "./agent-workspace-rpc.js";

const EMPTY_DIRECTORY: AgentWorkspaceDirectory = Object.freeze({
  cursor: 0,
  runtimeAvailable: false,
  generatedAtMs: 0,
  agents: Object.freeze([]),
});

/** One Host directory stream shared by robot navigation and native UI bindings. */
export interface AgentDirectorySource {
  getSnapshot(): AgentWorkspaceDirectory;
  subscribe(listener: () => void): () => void;
}

export class AgentDirectoryStore implements AgentDirectorySource {
  readonly #rpc: AgentWorkspaceRpcClient;
  readonly #listeners = new Set<() => void>();
  #snapshot = EMPTY_DIRECTORY;
  #controller: AbortController | undefined;

  constructor(rpc: ClientConnectionRpc) {
    this.#rpc = new AgentWorkspaceRpcClient(rpc);
  }

  readonly getSnapshot = (): AgentWorkspaceDirectory => this.#snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  start(): () => void {
    if (this.#controller !== undefined) throw new Error("Agent directory already started");
    const controller = new AbortController();
    this.#controller = controller;
    void (async () => {
      let initialized = false;
      let cursor = 0;
      while (!controller.signal.aborted) {
        try {
          const directory = initialized
            ? await this.#rpc.watch(cursor, controller.signal)
            : await this.#rpc.list(controller.signal);
          if (controller.signal.aborted) break;
          initialized = true;
          cursor = directory.cursor;
          this.#publish(directory);
        } catch {
          if (controller.signal.aborted) break;
          initialized = false;
          // Drop stale ownership after a disconnected or rejected directory.
          this.#publish(EMPTY_DIRECTORY);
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
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      controller.abort();
      if (this.#controller === controller) {
        this.#controller = undefined;
        this.#publish(EMPTY_DIRECTORY);
      }
    };
  }

  #publish(directory: AgentWorkspaceDirectory): void {
    if (this.#snapshot === directory) return;
    this.#snapshot = directory;
    for (const listener of this.#listeners) listener();
  }
}
