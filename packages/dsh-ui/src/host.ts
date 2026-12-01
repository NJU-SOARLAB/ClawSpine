import type { RpcResult } from "@clawspine/dsh-runtime/compat/ui-host";
import type { AgentWorkspaceHost } from "./agent-workspace-host.js";
import { normalizeTelemetrySnapshot } from "./normalize.js";
import type {
  ClawSpineTelemetryPort,
  RobotTelemetryPortSnapshot,
} from "./telemetry-port.js";
import type { NativeRobotSessionBinding, RobotViewDirectory, RobotViewSnapshot } from "./types.js";

/** Optional native presentation metadata; deliberately no runtime/HR dependency. */
export interface NativeSessionBindingPort {
  getSessionBinding(): NativeRobotSessionBinding | undefined;
}

export function isNativeSessionBindingPort(value: unknown): value is NativeSessionBindingPort {
  return typeof value === "object" && value !== null
    && "getSessionBinding" in value && typeof value.getSessionBinding === "function";
}

const MAX_WATCHERS = 64;
const DEFAULT_WATCH_TIMEOUT_MS = 20_000;
const MAX_WATCH_TIMEOUT_MS = 30_000;

interface Watcher {
  readonly resolve: (directory: RobotViewDirectory) => void;
  readonly reject: (reason: unknown) => void;
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

export interface RobotViewHostOptions {
  readonly now?: () => number;
  readonly maxWatchers?: number;
}

/**
 * Host-owned live cache. The only producer is `clawspineTelemetry.subscribe`;
 * no update is appended to a Harness Session.
 */
export class RobotViewHost {
  readonly #snapshots = new Map<string, RobotViewSnapshot>();
  readonly #watchers = new Set<Watcher>();
  readonly #now: () => number;
  readonly #maxWatchers: number;
  #cursor = 0;
  #port: ClawSpineTelemetryPort | undefined;
  #unsubscribe: (() => void) | undefined;
  #disposed = false;
  #nativeSession: NativeSessionBindingPort | undefined;

  constructor(options: RobotViewHostOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxWatchers = options.maxWatchers ?? MAX_WATCHERS;
  }

  get telemetryAvailable(): boolean {
    return this.#port !== undefined;
  }

  get cursor(): number {
    return this.#cursor;
  }

  attach(port: ClawSpineTelemetryPort): () => void {
    if (this.#disposed) throw new Error("Robot View host is disposed");
    this.#detachPort();
    this.#port = port;
    this.#snapshots.clear();
    for (const robotId of port.listRobotIds()) {
      const snapshot = port.getSnapshot(robotId);
      if (snapshot !== undefined) this.#ingest(snapshot, false);
    }
    this.#unsubscribe = port.subscribe((snapshot) => this.#ingest(snapshot, true));
    this.#changed();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.#port === port) {
        this.#detachPort();
        this.#changed();
      }
    };
  }

  directory(): RobotViewDirectory {
    const binding = this.#nativeSession?.getSessionBinding();
    return Object.freeze({
      cursor: this.#cursor,
      telemetryAvailable: this.telemetryAvailable,
      generatedAtMs: this.#now(),
      robots: Object.freeze(
        [...this.#snapshots.values()].sort((left, right) => left.robotId.localeCompare(right.robotId)),
      ),
      ...(binding === undefined ? {} : { nativeSessions: Object.freeze([Object.freeze({ ...binding })]) }),
    });
  }

  attachNativeSession(port: NativeSessionBindingPort): () => void {
    this.#nativeSession = port;
    this.#changed();
    return () => {
      if (this.#nativeSession !== port) return;
      this.#nativeSession = undefined;
      this.#changed();
    };
  }

  robot(robotId: string): RobotViewSnapshot | undefined {
    return this.#snapshots.get(robotId);
  }

  waitForChange(
    afterCursor: number,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_WATCH_TIMEOUT_MS,
  ): Promise<RobotViewDirectory> {
    if (afterCursor !== this.#cursor || this.#disposed) return Promise.resolve(this.directory());
    if (this.#watchers.size >= this.#maxWatchers) {
      return Promise.reject(new Error("Robot View watcher capacity exceeded"));
    }
    const boundedTimeout = Math.min(Math.max(timeoutMs, 1), MAX_WATCH_TIMEOUT_MS);
    return new Promise<RobotViewDirectory>((resolve, reject) => {
      let settled = false;
      let watcher!: Watcher;
      const finish = (outcome: { value: RobotViewDirectory } | { error: unknown }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(watcher.timer);
        this.#watchers.delete(watcher);
        if (watcher.signal !== undefined && watcher.onAbort !== undefined) {
          watcher.signal.removeEventListener("abort", watcher.onAbort);
        }
        if ("value" in outcome) resolve(outcome.value);
        else reject(outcome.error);
      };
      const timer = setTimeout(() => finish({ value: this.directory() }), boundedTimeout);
      const seats = {
        resolve: (value: RobotViewDirectory) => finish({ value }),
        reject: (error: unknown) => finish({ error }),
        timer,
      };
      if (signal === undefined) {
        watcher = seats;
      } else {
        const onAbort = () => finish({ error: signal.reason ?? new Error("Robot View watch cancelled") });
        watcher = { ...seats, signal, onAbort };
      }
      this.#watchers.add(watcher);
      if (watcher.signal?.aborted) watcher.onAbort?.();
      else if (watcher.signal !== undefined && watcher.onAbort !== undefined) {
        watcher.signal.addEventListener("abort", watcher.onAbort, { once: true });
      }
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#nativeSession = undefined;
    this.#detachPort();
    this.#cursor++;
    const directory = this.directory();
    for (const watcher of [...this.#watchers]) watcher.resolve(directory);
    this.#snapshots.clear();
  }

  #ingest(snapshot: RobotTelemetryPortSnapshot, notify: boolean): void {
    const previous = this.#snapshots.get(snapshot.robotId);
    if (previous !== undefined && snapshot.revision < previous.revision) return;
    this.#snapshots.set(snapshot.robotId, normalizeTelemetrySnapshot(snapshot));
    if (notify) this.#changed();
  }

  #changed(): void {
    this.#cursor++;
    const directory = this.directory();
    for (const watcher of [...this.#watchers]) watcher.resolve(directory);
  }

  #detachPort(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#port = undefined;
  }
}

function badRequest(message: string): RpcResult<never> {
  return { ok: false, error: { code: "bad-request", message, details: { issues: [] } } };
}

function internal(error: unknown): RpcResult<never> {
  return {
    ok: false,
    error: {
      code: "internal",
      message: error instanceof Error ? error.message : "Robot View request failed",
      details: {},
    },
  };
}

function cancelled(): RpcResult<never> {
  return { ok: false, error: { code: "cancelled", message: "Robot View request cancelled", details: {} } };
}

function requestRecord(payload: unknown): Record<string, unknown> | undefined {
  return typeof payload === "object" && payload !== null && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : undefined;
}

/** Pure endpoint dispatcher used by the real rc.6 Connection RPC registration. */
export function createRobotViewRpcHandler(
  host: RobotViewHost,
  agents?: AgentWorkspaceHost,
) {
  return async (
    endpoint: string,
    payload: unknown,
    signal: AbortSignal,
  ): Promise<RpcResult<unknown>> => {
    if (signal.aborted) return cancelled();
    if (endpoint === "robots/list") return { ok: true, value: host.directory() };
    if (endpoint === "agents/list") {
      agents?.refresh();
      return { ok: true, value: agents?.directory() ?? {
        cursor: 0,
        runtimeAvailable: false,
        generatedAtMs: Date.now(),
        agents: [],
      } };
    }
    const request = requestRecord(payload);
    if (endpoint === "robot/get") {
      if (request === undefined || typeof request.robotId !== "string" || request.robotId.length === 0) {
        return badRequest("robot/get requires a non-empty robotId");
      }
      return {
        ok: true,
        value: {
          cursor: host.cursor,
          telemetryAvailable: host.telemetryAvailable,
          snapshot: host.robot(request.robotId) ?? null,
        },
      };
    }
    if (endpoint === "robots/watch") {
      if (request === undefined
        || typeof request.cursor !== "number"
        || !Number.isSafeInteger(request.cursor)
        || request.cursor < 0) {
        return badRequest("robots/watch requires a non-negative integer cursor");
      }
      const timeoutMs = request.timeoutMs === undefined
        ? DEFAULT_WATCH_TIMEOUT_MS
        : typeof request.timeoutMs === "number" && Number.isSafeInteger(request.timeoutMs)
          && request.timeoutMs > 0 && request.timeoutMs <= MAX_WATCH_TIMEOUT_MS
          ? request.timeoutMs
          : undefined;
      if (timeoutMs === undefined) return badRequest("robots/watch timeoutMs must be an integer from 1 to 30000");
      try {
        return { ok: true, value: await host.waitForChange(request.cursor, signal, timeoutMs) };
      } catch (error) {
        return signal.aborted ? cancelled() : internal(error);
      }
    }
    if (endpoint === "agents/watch") {
      if (agents === undefined) return badRequest("Agent workspace is not configured");
      if (request === undefined
        || typeof request.cursor !== "number"
        || !Number.isSafeInteger(request.cursor)
        || request.cursor < 0) {
        return badRequest("agents/watch requires a non-negative integer cursor");
      }
      const timeoutMs = request.timeoutMs === undefined
        ? DEFAULT_WATCH_TIMEOUT_MS
        : typeof request.timeoutMs === "number" && Number.isSafeInteger(request.timeoutMs)
          && request.timeoutMs > 0 && request.timeoutMs <= MAX_WATCH_TIMEOUT_MS
          ? request.timeoutMs
          : undefined;
      if (timeoutMs === undefined) return badRequest("agents/watch timeoutMs must be an integer from 1 to 30000");
      try {
        return { ok: true, value: await agents.waitForChange(request.cursor, signal, timeoutMs) };
      } catch (error) {
        return signal.aborted ? cancelled() : internal(error);
      }
    }
    return badRequest(`Unknown Robot View endpoint ${JSON.stringify(endpoint)}`);
  };
}
