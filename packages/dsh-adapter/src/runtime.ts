import {
  ClawSpineAdapterClient,
  type ClientState,
  type NegotiatedSession,
} from "@clawspine/adapter-client";
import type {
  EventMessage,
  StateDeltaMessage,
  StateSnapshotMessage,
} from "@clawspine/adapter-protocol";
import { Service, type Context } from "@clawspine/dsh-runtime/compat";
import type { ResolvedConfig, ResolvedTrustedAgentConfig } from "./config.js";
import { connectionKey } from "./config.js";

export interface RuntimeConnectionIdentity {
  readonly key: string;
  readonly pluginId: string;
  readonly robotId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly openMode: "create" | "resume" | "restore-or-create";
  readonly eventQueueCapacity: number;
  readonly toolAliases: Readonly<Record<string, string | readonly string[]>>;
}

export interface RuntimeConnection extends RuntimeConnectionIdentity {
  readonly client: ClawSpineAdapterClient;
  readonly session: NegotiatedSession | null;
  readonly state: ClientState;
}

export type RuntimeHealthFailure = {
  readonly connection: RuntimeConnection;
  readonly kind: "connect" | "disconnect" | "heartbeat" | "protocol" | "principal";
  readonly reason: string;
};

type ConnectionListener = (connection: RuntimeConnection) => void;
type EventListener = (connection: RuntimeConnection, event: EventMessage) => void | Promise<void>;
type SnapshotListener = (connection: RuntimeConnection, message: StateSnapshotMessage) => void;
type DeltaListener = (connection: RuntimeConnection, message: StateDeltaMessage) => void;
type HealthListener = (failure: RuntimeHealthFailure) => void | Promise<void>;

interface InternalConnection extends RuntimeConnectionIdentity {
  readonly client: ClawSpineAdapterClient;
  readonly disposers: Array<() => void>;
  acceptedSession: NegotiatedSession | null;
}

function publicConnection(connection: InternalConnection): RuntimeConnection {
  return {
    key: connection.key,
    pluginId: connection.pluginId,
    robotId: connection.robotId,
    principalId: connection.principalId,
    endpoint: connection.endpoint,
    openMode: connection.openMode,
    eventQueueCapacity: connection.eventQueueCapacity,
    toolAliases: connection.toolAliases,
    client: connection.client,
    // Never expose a transport-level session until the authenticated server
    // principal has passed the deployment-fixed trust check below.
    session: connection.acceptedSession,
    state: connection.client.state,
  };
}

/** Owns exactly one host-neutral Protocol v2 client per trusted DSH Agent. */
export class ClawSpineRuntimeService extends Service {
  readonly _connections = new Map<string, InternalConnection>();
  readonly _agentSessions = new Map<string, InternalConnection>();
  readonly _readyListeners = new Set<ConnectionListener>();
  readonly _eventListeners = new Set<EventListener>();
  readonly _snapshotListeners = new Set<SnapshotListener>();
  readonly _deltaListeners = new Set<DeltaListener>();
  readonly _healthListeners = new Set<HealthListener>();
  _startPromise: Promise<void> | undefined;
  _disposed = false;

  constructor(
    ctx: Context,
    config: ResolvedConfig,
    subscriptionResolver?: (pluginId: string) => readonly string[] | undefined,
  ) {
    super(ctx, "clawspineRuntime");
    for (const agent of config.agents) {
      this.addConnection(agent, config, subscriptionResolver?.(agent.pluginId));
    }
  }

  list(): readonly RuntimeConnection[] {
    return Object.freeze([...this._connections.values()].map(publicConnection));
  }

  get(robotId: string, pluginId: string): RuntimeConnection | undefined {
    const connection = this._connections.get(connectionKey(robotId, pluginId));
    return connection === undefined ? undefined : publicConnection(connection);
  }

  require(robotId: string, pluginId: string): RuntimeConnection {
    const connection = this.get(robotId, pluginId);
    if (connection === undefined) {
      throw new Error(`no trusted Protocol v2 connection for ${pluginId}/${robotId}`);
    }
    return connection;
  }

  /** Resolve by the stable DSH Agent session identity, never by model arguments. */
  bindAgentSession(sessionId: string, robotId: string, pluginId: string): void {
    const connection = this._connections.get(connectionKey(robotId, pluginId));
    if (connection === undefined) throw new Error(`cannot bind unknown trusted agent ${pluginId}/${robotId}`);
    const existing = this._agentSessions.get(sessionId);
    if (existing !== undefined && existing !== connection) {
      throw new Error(`DSH Agent session ${JSON.stringify(sessionId)} is already bound`);
    }
    this._agentSessions.set(sessionId, connection);
  }

  forAgentSession(sessionId: string): RuntimeConnection | undefined {
    const connection = this._agentSessions.get(sessionId);
    return connection === undefined ? undefined : publicConnection(connection);
  }

  forRobot(robotId: string, preferredPluginId?: string): RuntimeConnection | undefined {
    if (preferredPluginId !== undefined) {
      const preferred = this.get(robotId, preferredPluginId);
      if (preferred?.client.isReady && preferred.session !== null) return preferred;
    }
    const matches = [...this._connections.values()].filter((item) => item.robotId === robotId);
    const selected = matches.find((item) => item.client.isReady && item.acceptedSession !== null)
      ?? matches[0];
    return selected === undefined ? undefined : publicConnection(selected);
  }

  onReady(listener: ConnectionListener): () => void {
    this._readyListeners.add(listener);
    return () => this._readyListeners.delete(listener);
  }

  onEvent(listener: EventListener): () => void {
    this._eventListeners.add(listener);
    return () => this._eventListeners.delete(listener);
  }

  onStateSnapshot(listener: SnapshotListener): () => void {
    this._snapshotListeners.add(listener);
    return () => this._snapshotListeners.delete(listener);
  }

  onStateDelta(listener: DeltaListener): () => void {
    this._deltaListeners.add(listener);
    return () => this._deltaListeners.delete(listener);
  }

  onHealthFailure(listener: HealthListener): () => void {
    this._healthListeners.add(listener);
    return () => this._healthListeners.delete(listener);
  }

  start(): Promise<void> {
    if (this._disposed) return Promise.reject(new Error("ClawSpine runtime service is disposed"));
    this._startPromise ??= Promise.allSettled(
      [...this._connections.values()].map((connection) => this.connect(connection)),
    ).then(() => undefined);
    return this._startPromise;
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    this._readyListeners.clear();
    this._eventListeners.clear();
    this._snapshotListeners.clear();
    this._deltaListeners.clear();
    this._healthListeners.clear();
    this._agentSessions.clear();
    const connections = [...this._connections.values()];
    this._connections.clear();
    for (const connection of connections) {
      while (connection.disposers.length > 0) connection.disposers.pop()?.();
    }
    await Promise.allSettled(connections.map((connection) => connection.client.disconnect("DSH adapter disposed")));
  }

  private addConnection(
    agent: ResolvedTrustedAgentConfig,
    config: ResolvedConfig,
    subscriptions?: readonly string[],
  ): void {
    const client = new ClawSpineAdapterClient({
      url: agent.endpoint,
      client: {
        id: agent.clientId,
        name: "DeepSeek Harness ClawSpine Adapter",
        version: "0.1.0",
        metadata: {
          ...(agent.metadata ?? {}),
          host: "deepseek-harness",
          plugin_id: agent.pluginId,
          robot_id: agent.robotId,
          ...(subscriptions === undefined ? {} : { subscriptions: [...subscriptions] }),
        },
      },
      robotId: agent.robotId,
      auth: agent.auth,
      reconnect: config.reconnect,
    });
    const connection: InternalConnection = {
      key: agent.key,
      pluginId: agent.pluginId,
      robotId: agent.robotId,
      principalId: agent.principalId,
      endpoint: agent.endpoint,
      openMode: agent.openMode,
      eventQueueCapacity: agent.eventQueueCapacity,
      toolAliases: agent.toolAliases,
      client,
      disposers: [],
      acceptedSession: null,
    };
    this._connections.set(connection.key, connection);
    connection.disposers.push(
      client.on("event", (event) => {
        for (const listener of this._eventListeners) {
          void Promise.resolve(listener(publicConnection(connection), event)).catch((error) => {
            void this.emitHealth(connection, "protocol", errorMessage(error));
          });
        }
      }),
      client.on("stateSnapshot", (message) => {
        for (const listener of this._snapshotListeners) listener(publicConnection(connection), message);
      }),
      client.on("stateDelta", (message) => {
        for (const listener of this._deltaListeners) listener(publicConnection(connection), message);
      }),
      client.on("reconnected", (session) => {
        void this.acceptSession(connection, session);
      }),
      client.on("state", (change) => {
        if (change.current !== "ready") connection.acceptedSession = null;
        if (change.current === "reconnecting") {
          void this.emitHealth(connection, "disconnect", change.reason ?? "Protocol v2 disconnected");
        }
      }),
      client.on("protocolError", (error) => {
        const kind = /heartbeat/i.test(error.message) ? "heartbeat" : "protocol";
        void this.emitHealth(connection, kind, error.message);
      }),
    );
  }

  private async connect(connection: InternalConnection): Promise<void> {
    try {
      const session = await connection.client.connect();
      await this.acceptSession(connection, session);
    } catch (error) {
      await this.emitHealth(connection, "connect", errorMessage(error));
    }
  }

  private async acceptSession(connection: InternalConnection, session: NegotiatedSession): Promise<void> {
    if (session.principal.principal_id !== connection.principalId) {
      connection.acceptedSession = null;
      await this.emitHealth(
        connection,
        "principal",
        `server principal does not match trusted agent ${connection.pluginId}/${connection.robotId}`,
      );
      await connection.client.disconnect("principal mismatch");
      return;
    }
    connection.acceptedSession = session;
    for (const listener of this._readyListeners) listener(publicConnection(connection));
  }

  private async emitHealth(
    connection: InternalConnection,
    kind: RuntimeHealthFailure["kind"],
    reason: string,
  ): Promise<void> {
    const failure: RuntimeHealthFailure = { connection: publicConnection(connection), kind, reason };
    await Promise.allSettled([...this._healthListeners].map((listener) => listener(failure)));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
