import type {
  ExecutionResult,
  RobotEvent,
} from "@clawspine/core";
import type ClawSpineDshRuntime from "@clawspine/dsh-runtime";
import type {
  ActiveAgentView,
  AgentEventSubscription,
  AgentMessageInput,
  AgentOpenOptions,
  DispatchInvocation,
  DispatchOptions,
  DshAgentPluginSpec,
} from "@clawspine/dsh-runtime";
import { stableAgentSessionId } from "@clawspine/dsh-runtime";
import { Service, type Context } from "@clawspine/dsh-runtime/compat";
import type { ResolvedConfig } from "./config.js";
import { connectionKey } from "./config.js";
import type { ClawSpineRuntimeService } from "./runtime.js";

export type AgentHealthFailure = {
  readonly robotId: string;
  readonly pluginId: string;
  readonly kind: "model" | "loop";
  readonly reason: string;
};

type HealthListener = (failure: AgentHealthFailure) => void | Promise<void>;
type OpenListener = (view: ActiveAgentView) => void;

interface Monitor {
  readonly subscription: AgentEventSubscription;
  readonly controller: AbortController;
  readonly task: Promise<void>;
}

/** Thin Cordis facade over the DSH-owned AgentSupervisor. */
export class ClawSpineAgentsService extends Service {
  readonly _runtime: ClawSpineDshRuntime;
  readonly _connections: ClawSpineRuntimeService;
  readonly _config: ResolvedConfig;
  readonly _healthListeners = new Set<HealthListener>();
  readonly _openListeners = new Set<OpenListener>();
  readonly _monitors = new Map<string, Monitor>();
  readonly _ownedAgents = new Set<string>();
  _disposed = false;

  constructor(
    ctx: Context,
    runtime: ClawSpineDshRuntime,
    connections: ClawSpineRuntimeService,
    config: ResolvedConfig,
  ) {
    super(ctx, "clawspineAgents");
    this._runtime = runtime;
    this._connections = connections;
    this._config = config;
  }

  get supervisor() {
    return this._runtime.supervisor;
  }

  pluginSpec(pluginId: string): Readonly<DshAgentPluginSpec> {
    return this._runtime.agentPlugins.require(pluginId);
  }

  async start(): Promise<void> {
    await Promise.allSettled(this._config.agents.map(async (connection) => {
      try {
        await this.open({
          robotId: connection.robotId,
          pluginId: connection.pluginId,
          mode: connection.openMode,
        });
      } catch (error) {
        await this.emitHealth({
          robotId: connection.robotId,
          pluginId: connection.pluginId,
          kind: "model",
          reason: errorMessage(error),
        });
      }
    }));
  }

  async open(options: AgentOpenOptions): Promise<ActiveAgentView> {
    this.assertUsable();
    const before = this.supervisor.get(options.robotId, options.pluginId);
    const view = await this.supervisor.open(options);
    const sessionId = String(view.sessionId);
    this._connections.bindAgentSession(sessionId, options.robotId, options.pluginId);
    const key = connectionKey(options.robotId, options.pluginId);
    if (before === undefined) this._ownedAgents.add(key);
    this.ensureMonitor(view);
    for (const listener of this._openListeners) listener(view);
    return view;
  }

  get(robotId: string, pluginId: string): ActiveAgentView | undefined {
    return this.supervisor.get(robotId, pluginId);
  }

  list(): readonly ActiveAgentView[] {
    return this.supervisor.list();
  }

  dispatch(
    robotId: string,
    pluginId: string,
    input: DispatchInvocation,
    options?: DispatchOptions,
  ): Promise<ExecutionResult> {
    return this.supervisor.dispatch(robotId, pluginId, input, options);
  }

  followup(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.supervisor.followup(robotId, pluginId, input);
  }

  steer(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.supervisor.steer(robotId, pluginId, input);
  }

  inject(robotId: string, pluginId: string, input: AgentMessageInput): void {
    this.supervisor.inject(robotId, pluginId, input);
  }

  whenIdle(robotId: string, pluginId: string): Promise<void> {
    return this.supervisor.whenIdle(robotId, pluginId);
  }

  onHealthFailure(listener: HealthListener): () => void {
    this._healthListeners.add(listener);
    return () => this._healthListeners.delete(listener);
  }

  onOpen(listener: OpenListener): () => void {
    this._openListeners.add(listener);
    return () => this._openListeners.delete(listener);
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    this._healthListeners.clear();
    this._openListeners.clear();
    const monitors = [...this._monitors.values()];
    this._monitors.clear();
    for (const monitor of monitors) {
      monitor.controller.abort(new Error("DSH adapter disposed"));
      monitor.subscription.close();
    }
    await Promise.allSettled(monitors.map((monitor) => monitor.task));
    const owned = [...this._ownedAgents];
    this._ownedAgents.clear();
    await Promise.all(owned.map(async (key) => {
      const connection = this._connections.list().find((candidate) => candidate.key === key);
      if (connection !== undefined) {
        await this.supervisor.disposeAgent(connection.robotId, connection.pluginId);
      }
    }));
  }

  private ensureMonitor(view: ActiveAgentView): void {
    const key = connectionKey(view.robotId, view.pluginId);
    if (this._monitors.has(key)) return;
    const controller = new AbortController();
    const subscription = this.supervisor.subscribe(view.robotId, view.pluginId);
    const task = this.monitor(view, subscription, controller.signal).finally(() => {
      if (this._monitors.get(key)?.subscription === subscription) this._monitors.delete(key);
    });
    this._monitors.set(key, { subscription, controller, task });
  }

  private async monitor(
    view: ActiveAgentView,
    subscription: AgentEventSubscription,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      while (!signal.aborted) {
        const event = await subscription.next(signal);
        await this.acceptLocalEvent(view, event);
      }
    } catch (error) {
      if (!signal.aborted) {
        await this.emitHealth({
          robotId: view.robotId,
          pluginId: view.pluginId,
          kind: "loop",
          reason: `agent event monitor failed: ${errorMessage(error)}`,
        });
      }
    }
  }

  private async acceptLocalEvent(view: ActiveAgentView, event: RobotEvent): Promise<void> {
    if (event.type !== "agent.error" && event.type !== "run.failed") return;
    await this.emitHealth({
      robotId: view.robotId,
      pluginId: view.pluginId,
      kind: event.type === "agent.error" ? "model" : "loop",
      reason: typeof event.payload.message === "string"
        ? event.payload.message
        : typeof event.payload.reason === "string"
          ? event.payload.reason
          : event.type,
    });
  }

  private async emitHealth(failure: AgentHealthFailure): Promise<void> {
    await Promise.allSettled([...this._healthListeners].map((listener) => listener(failure)));
  }

  private assertUsable(): void {
    if (this._disposed) throw new Error("ClawSpine Agent service is disposed");
  }
}

export function configuredAgentSessionId(robotId: string, pluginId: string): string {
  return String(stableAgentSessionId(robotId, pluginId));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
