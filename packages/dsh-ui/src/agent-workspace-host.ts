import type { AgentWorkspaceDirectory, AgentWorkspaceEntry } from "./types.js";

const DEFAULT_POLL_MS = 250;
const DEFAULT_WATCH_TIMEOUT_MS = 20_000;
const MAX_WATCH_TIMEOUT_MS = 30_000;
const MAX_WATCHERS = 64;

interface ActiveAgentRecord {
  readonly robotId: string;
  readonly pluginId: string;
  readonly sessionId: string;
  readonly status: "idle" | "running";
  readonly activeRunId?: string;
}

interface AgentSpecRecord {
  readonly id: string;
  readonly displayName?: string;
  readonly preset: string;
  readonly interactionMode: "request-response" | "event-driven" | "hybrid";
  readonly priorityTier: string;
  readonly modelRole: string;
  readonly requiredModalities: readonly string[];
  readonly terminalResult?: string;
  readonly webInteraction?: "advisory" | "operator" | "disabled";
  readonly webAdvisoryToolAllowlist?: readonly string[];
}

/** Structural face keeps the UI independent of the concrete runtime class. */
export interface AgentWorkspaceRuntimePort {
  readonly supervisor: {
    list(): readonly ActiveAgentRecord[];
  };
  readonly agentPlugins: {
    get(pluginId: string): AgentSpecRecord | undefined;
  };
}

interface Watcher {
  readonly signal?: AbortSignal;
  readonly onAbort?: () => void;
  readonly timer: ReturnType<typeof setTimeout>;
  resolve(value: AgentWorkspaceDirectory): void;
  reject(reason: unknown): void;
}

export interface AgentWorkspaceHostOptions {
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly maxWatchers?: number;
}

export function isAgentWorkspaceRuntimePort(value: unknown): value is AgentWorkspaceRuntimePort {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<AgentWorkspaceRuntimePort>;
  return typeof candidate.supervisor?.list === "function"
    && typeof candidate.agentPlugins?.get === "function";
}

function project(runtime: AgentWorkspaceRuntimePort): readonly AgentWorkspaceEntry[] {
  return Object.freeze(runtime.supervisor.list().flatMap((active) => {
    const spec = runtime.agentPlugins.get(active.pluginId);
    // Plugin unregister removes its spec before asynchronous Agent disposal.
    // Hide that transient orphan instead of exposing an untyped control seat or
    // throwing from the polling timer during HMR.
    if (spec === undefined) return [];
    const webInteraction = spec.webInteraction
      ?? (spec.terminalResult === undefined ? "disabled" : "advisory");
    const advisoryTools = Object.freeze([...(spec.webAdvisoryToolAllowlist ?? [])]);
    return [Object.freeze({
      robotId: active.robotId,
      pluginId: active.pluginId,
      displayName: spec.displayName?.trim() || active.pluginId,
      sessionId: active.sessionId,
      preset: spec.preset,
      status: active.status,
      ...(active.activeRunId === undefined ? {} : { activeRunId: active.activeRunId }),
      interactionMode: spec.interactionMode,
      priorityTier: spec.priorityTier,
      modelRole: spec.modelRole,
      requiredModalities: Object.freeze([...spec.requiredModalities]),
      advisoryTools,
      idleConversation: webInteraction === "operator"
        ? "operator-command" as const
        : webInteraction === "advisory"
          ? advisoryTools.length > 0
            ? "advisory-read-only" as const
            : "advisory-text-only" as const
          : "disabled" as const,
      steerPolicy: "active-typed-run-only" as const,
    })];
  }).sort((left, right) => left.robotId.localeCompare(right.robotId)
    || left.priorityTier.localeCompare(right.priorityTier)
    || left.pluginId.localeCompare(right.pluginId)));
}

/**
 * Read-only semantic catalog for attached ClawSpine Agents. Prompt mutation is
 * intentionally left to DSH's native session.prompt so user provenance and
 * durable Chat/Trajectory events stay canonical.
 */
export class AgentWorkspaceHost {
  readonly #now: () => number;
  readonly #pollMs: number;
  readonly #maxWatchers: number;
  readonly #watchers = new Set<Watcher>();
  #runtime: AgentWorkspaceRuntimePort | undefined;
  #agents: readonly AgentWorkspaceEntry[] = Object.freeze([]);
  #fingerprint = "[]";
  #cursor = 0;
  #interval: ReturnType<typeof setInterval> | undefined;
  #disposed = false;

  constructor(options: AgentWorkspaceHostOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.#maxWatchers = options.maxWatchers ?? MAX_WATCHERS;
    if (!Number.isSafeInteger(this.#pollMs) || this.#pollMs < 1) {
      throw new RangeError("Agent workspace pollMs must be a positive safe integer");
    }
  }

  get runtimeAvailable(): boolean { return this.#runtime !== undefined; }
  get cursor(): number { return this.#cursor; }

  attach(runtime: AgentWorkspaceRuntimePort): () => void {
    if (this.#disposed) throw new Error("Agent workspace host is disposed");
    this.#detachRuntime(false);
    this.#runtime = runtime;
    this.refresh(true);
    this.#interval = setInterval(() => this.refresh(), this.#pollMs);
    this.#interval.unref?.();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.#runtime === runtime) this.#detachRuntime(true);
    };
  }

  refresh(force = false): void {
    const agents = this.#runtime === undefined ? Object.freeze([]) : project(this.#runtime);
    const fingerprint = JSON.stringify(agents);
    if (!force && fingerprint === this.#fingerprint) return;
    this.#agents = agents;
    this.#fingerprint = fingerprint;
    this.#changed();
  }

  directory(): AgentWorkspaceDirectory {
    return Object.freeze({
      cursor: this.#cursor,
      runtimeAvailable: this.runtimeAvailable,
      generatedAtMs: this.#now(),
      agents: this.#agents,
    });
  }

  waitForChange(
    afterCursor: number,
    signal?: AbortSignal,
    timeoutMs = DEFAULT_WATCH_TIMEOUT_MS,
  ): Promise<AgentWorkspaceDirectory> {
    if (afterCursor !== this.#cursor || this.#disposed) return Promise.resolve(this.directory());
    if (this.#watchers.size >= this.#maxWatchers) {
      return Promise.reject(new Error("Agent workspace watcher capacity exceeded"));
    }
    const boundedTimeout = Math.min(Math.max(timeoutMs, 1), MAX_WATCH_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      let settled = false;
      let watcher!: Watcher;
      const finish = (outcome: { value: AgentWorkspaceDirectory } | { error: unknown }): void => {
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
      const base = {
        resolve: (value: AgentWorkspaceDirectory) => finish({ value }),
        reject: (error: unknown) => finish({ error }),
        timer,
      };
      if (signal === undefined) watcher = base;
      else {
        const onAbort = () => finish({ error: signal.reason ?? new Error("Agent workspace watch cancelled") });
        watcher = { ...base, signal, onAbort };
      }
      this.#watchers.add(watcher);
      if (watcher.signal?.aborted) watcher.onAbort?.();
      else watcher.signal?.addEventListener("abort", watcher.onAbort!, { once: true });
    });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#detachRuntime(false);
    this.#cursor++;
    const directory = this.directory();
    for (const watcher of [...this.#watchers]) watcher.resolve(directory);
  }

  #changed(): void {
    this.#cursor++;
    const directory = this.directory();
    for (const watcher of [...this.#watchers]) watcher.resolve(directory);
  }

  #detachRuntime(notify: boolean): void {
    if (this.#interval !== undefined) clearInterval(this.#interval);
    this.#interval = undefined;
    this.#runtime = undefined;
    this.#agents = Object.freeze([]);
    this.#fingerprint = "[]";
    if (notify) this.#changed();
  }
}
