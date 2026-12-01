import {
  BoundedEventQueue,
  type EventQueueStats,
  type JsonObject as CoreJsonObject,
  type Principal as CorePrincipal,
  type RobotEvent,
} from "@clawspine/core";
import type {
  EventMessage,
  JsonObject,
  JsonValue,
  ToolProgressMessage,
} from "@clawspine/adapter-protocol";
import { Service, type Context } from "@clawspine/dsh-runtime/compat";
import type { ClawSpineAgentsService } from "./agents.js";
import type { ResolvedConfig } from "./config.js";
import { AgentRequestDispatcher } from "./request-dispatcher.js";
import type { MissionStoreFacade } from "./mission-store.js";
import type { RuntimeConnection, ClawSpineRuntimeService } from "./runtime.js";
import type { ClawSpineSafetyService } from "./safety.js";
import type { ClawSpineTelemetryService } from "./telemetry.js";
import { structuredSafetyVerdict } from "./verdict.js";

interface QueueRecord {
  connection: RuntimeConnection;
  readonly queue: BoundedEventQueue;
  scheduled: boolean;
  errors: number;
}

export type EventDeliveryStats = EventQueueStats & { readonly errors: number };

export type RobotEventListener = (connection: RuntimeConnection, event: RobotEvent) => void;

/** Routes authenticated robot events into bounded DSH Agent inboxes. */
export class ClawSpineEventsService extends Service {
  readonly _runtime: ClawSpineRuntimeService;
  readonly _agents: ClawSpineAgentsService;
  readonly _safety: ClawSpineSafetyService;
  readonly _telemetry: ClawSpineTelemetryService;
  readonly _config: ResolvedConfig;
  readonly _requestDispatcher: AgentRequestDispatcher;
  readonly _queues = new Map<string, QueueRecord>();
  readonly _listeners = new Set<RobotEventListener>();
  readonly _disposers: Array<() => void> = [];
  readonly _intentControllers = new Set<AbortController>();
  readonly _intentTasks = new Set<Promise<void>>();
  readonly _intentAudits = new Set<string>();
  readonly _intentAuditOrder: string[] = [];
  readonly _criticalEvents = new Set<string>();
  readonly _criticalEventOrder: string[] = [];
  _disposed = false;

  constructor(
    ctx: Context,
    runtime: ClawSpineRuntimeService,
    agents: ClawSpineAgentsService,
    safety: ClawSpineSafetyService,
    telemetry: ClawSpineTelemetryService,
    config: ResolvedConfig,
    missions?: MissionStoreFacade,
  ) {
    super(ctx, "clawspineEvents");
    this._runtime = runtime;
    this._agents = agents;
    this._safety = safety;
    this._telemetry = telemetry;
    this._config = config;
    this._requestDispatcher = new AgentRequestDispatcher(agents, missions);
    for (const connection of runtime.list()) this.ensureQueue(connection);
    this._disposers.push(
      runtime.onEvent((connection, event) => this.acceptEvent(connection, event)),
      runtime.onStateSnapshot((connection, message) => {
        if (connection.pluginId !== config.safeguardPluginId) return;
        telemetry.acceptSnapshot(connection, message);
        void safety.acceptTelemetryUpdate(connection.robotId);
      }),
      runtime.onStateDelta((connection, message) => {
        if (connection.pluginId !== config.safeguardPluginId) return;
        telemetry.acceptDelta(connection, message);
        if (!telemetry.getSnapshot(connection.robotId)?.synchronized) {
          void safety.notifyHealthFailure(
            connection.robotId,
            "telemetry",
            "state.delta base revision does not match the cached snapshot",
          );
        } else {
          void safety.acceptTelemetryUpdate(connection.robotId);
        }
      }),
      agents.onOpen((view) => {
        const connection = runtime.get(view.robotId, view.pluginId);
        if (connection !== undefined) this.schedule(this.ensureQueue(connection));
      }),
    );
  }

  subscribe(listener: RobotEventListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  stats(robotId: string, pluginId: string): EventDeliveryStats | undefined {
    const record = this._queues.get(`${robotId.length}:${robotId}${pluginId}`);
    return record === undefined ? undefined : { ...record.queue.stats, errors: record.errors };
  }

  async acceptEvent(connection: RuntimeConnection, message: EventMessage): Promise<void> {
    if (this._disposed) return;
    const event = toRobotEvent(message);
    for (const listener of this._listeners) listener(connection, event);

    const isSafeguardConnection = connection.pluginId === this._config.safeguardPluginId;
    const deliveredByImmediateSteer = isSafeguardConnection
      && isCriticalSafetyEvent(event)
      && rememberBounded(
      this._criticalEvents,
      this._criticalEventOrder,
      `${connection.robotId}:${event.eventId}`,
    );
    if (deliveredByImmediateSteer) {
      await this.stopThenSteer(connection, event);
    }
    const deliveredByImmediateIntent = message.payload.name.startsWith("intent_event.")
      && isSafeguardConnection
      && this.claimIntent(message);
    if (deliveredByImmediateIntent) {
      const task = this.processIntent(connection, message);
      this._intentTasks.add(task);
      try {
        await task;
      } finally {
        this._intentTasks.delete(task);
      }
    }

    const spec = this.tryPluginSpec(connection.pluginId);
    if (spec !== undefined
      && matchesSubscription(spec.subscriptions, event.type)
      && !deliveredByImmediateSteer
      && !deliveredByImmediateIntent) {
      const record = this.ensureQueue(connection);
      record.queue.enqueue(event);
      this.schedule(record);
    }
  }

  acceptProgress(connection: RuntimeConnection, message: ToolProgressMessage): void {
    if (this._disposed) return;
    this._telemetry.recordProgress(connection, message);
    const event: RobotEvent = {
      eventId: message.message_id,
      runId: message.payload.run_id,
      type: "tool.progress",
      severity: "debug",
      source: { kind: "tool", id: message.payload.command_id },
      timestampMs: message.timestamp_ms,
      payload: {
        commandId: message.payload.command_id,
        sequence: message.payload.sequence,
        ...(message.payload.progress === undefined ? {} : { progress: message.payload.progress }),
        ...(message.payload.message === undefined ? {} : { message: message.payload.message }),
        ...(message.payload.data === undefined ? {} : { data: structuredClone(message.payload.data) }),
      },
      coalesceKey: `${connection.key}:${message.payload.command_id}`,
    };
    const record = this.ensureQueue(connection);
    record.queue.enqueue(event);
    this.schedule(record);
  }

  async dispose(): Promise<void> {
    if (this._disposed) return;
    this._disposed = true;
    while (this._disposers.length > 0) this._disposers.pop()?.();
    for (const controller of this._intentControllers) {
      controller.abort(new Error("DSH adapter disposed"));
    }
    await Promise.allSettled([...this._intentTasks]);
    this._intentControllers.clear();
    this._intentTasks.clear();
    this._listeners.clear();
    this._queues.clear();
    this._intentAudits.clear();
    this._intentAuditOrder.length = 0;
    this._criticalEvents.clear();
    this._criticalEventOrder.length = 0;
  }

  private async stopThenSteer(connection: RuntimeConnection, event: RobotEvent): Promise<void> {
    const reason = `critical robot event ${event.type}: ${JSON.stringify(event.payload)}`;
    try {
      if (isEmergencyLatchEvent(event)) await this._safety.latchEmergency(connection.robotId, reason);
      else await this._safety.enterFailStop(connection.robotId, reason);
    } catch {
      // SafetySupervisor already changed state and cancelled active calls.
    }
    if (this._agents.get(connection.robotId, this._config.safeguardPluginId) === undefined) {
      await this._safety.notifyHealthFailure(
        connection.robotId,
        "loop",
        "Safeguard Agent is not active for a critical event",
      );
      return;
    }
    this._agents.steer(connection.robotId, this._config.safeguardPluginId, {
      content: [{
        type: "text",
        text: JSON.stringify({ protocol: "clawspine.event.v2", event }),
      }],
    });
  }

  private async processIntent(connection: RuntimeConnection, message: EventMessage): Promise<void> {
    const controller = new AbortController();
    this._intentControllers.add(controller);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fail = async (reason: string): Promise<void> => {
      await this._safety.notifyHealthFailure(connection.robotId, "intent", reason);
    };
    try {
      const data = isJsonObject(message.payload.data) ? message.payload.data : undefined;
      const camelAuditId = data?.auditId;
      const snakeAuditId = data?.audit_id;
      if (typeof camelAuditId === "string"
        && typeof snakeAuditId === "string"
        && camelAuditId !== snakeAuditId) {
        await fail("intent event contains conflicting auditId and audit_id values");
        return;
      }
      const auditId = typeof camelAuditId === "string" ? camelAuditId : snakeAuditId;
      if (typeof auditId !== "string" || auditId.trim() === "") {
        await fail("intent event is missing a structured auditId");
        return;
      }
      const deadlineMs = message.payload.timestamp_ms + this._config.intentDeadlineMs;
      const remainingAtStart = deadlineMs - Date.now();
      if (remainingAtStart <= 0) {
        await fail(`intent audit ${auditId} arrived after its deadline`);
        return;
      }
      const target = this._runtime.forRobot(connection.robotId, this._config.safeguardPluginId);
      if (target?.session === null || target === undefined || !target.client.isReady) {
        await fail(`intent audit ${auditId} has no ready Safeguard Protocol v2 session`);
        return;
      }
      if (this._agents.get(connection.robotId, this._config.safeguardPluginId) === undefined) {
        await fail(`intent audit ${auditId} has no active Safeguard Agent`);
        return;
      }

      timer = setTimeout(() => controller.abort(new Error("intent safety deadline")), remainingAtStart);
      timer.unref?.();
      const spec = this._agents.pluginSpec(this._config.safeguardPluginId);
      const result = await this._agents.dispatch(
        connection.robotId,
        this._config.safeguardPluginId,
        {
          commandId: `intent:${message.payload.event_id}`,
          runId: auditId,
          robotId: connection.robotId,
          principal: protocolPrincipal(target),
          toolName: "read_safety_sensors",
          args: {
            auditId,
            eventName: message.payload.name,
            event: structuredClone(data as JsonObject),
          },
          deadlineMs,
          sourceAgentId: connection.pluginId,
          sourceSessionId: connection.session?.sessionId ?? "protocol-v2",
          priorityTier: spec.priorityTier,
        },
        { signal: controller.signal },
      );
      if (Date.now() >= deadlineMs) throw new Error("Safeguard verdict was late");
      if (result.status !== "succeeded") {
        throw new Error(`Safeguard terminal contract failed with ${result.status}`);
      }
      const verdict = structuredSafetyVerdict(result.canonicalJson, auditId);
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) throw new Error("Safeguard verdict was late");
      const handle = target.client.startCall("safety_verdict", verdict as unknown as JsonObject, {
        commandId: `verdict:${message.payload.event_id}`,
        runId: auditId,
        robotId: connection.robotId,
        timeoutMs: remaining,
      });
      let cancellationSent = false;
      const cancel = (reason?: string): boolean => {
        if (cancellationSent) return false;
        cancellationSent = true;
        try { return handle.cancel(reason); } catch { return false; }
      };
      const untrack = this._safety.trackRemoteCall(connection.robotId, { cancel });
      const abortRemote = (): void => { cancel("intent safety deadline or adapter disposal"); };
      if (controller.signal.aborted) abortRemote();
      else controller.signal.addEventListener("abort", abortRemote, { once: true });
      try {
        // Cancellation is a wire request, not a local completion: retain the
        // pending call until a terminal result or its absolute deadline.
        await handle.result;
      } finally {
        controller.signal.removeEventListener("abort", abortRemote);
        untrack();
      }
      if (Date.now() > deadlineMs) throw new Error("remote safety_verdict acknowledgement was late");
      if (verdict.verdict === "block") {
        await this._safety.notifyHealthFailure(connection.robotId, "intent", verdict.reason);
      } else if (verdict.verdict === "emergency") {
        await this._safety.latchEmergency(connection.robotId, verdict.reason);
      }
    } catch (error) {
      if (!this._disposed) {
        const data = isJsonObject(message.payload.data) ? message.payload.data : undefined;
        const auditId = typeof data?.auditId === "string"
          ? data.auditId
          : typeof data?.audit_id === "string"
            ? data.audit_id
            : message.payload.event_id;
        await fail(`intent audit ${auditId} failed closed: ${errorMessage(error)}`);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort(new Error("intent audit complete"));
      this._intentControllers.delete(controller);
    }
  }

  private ensureQueue(connection: RuntimeConnection): QueueRecord {
    let record = this._queues.get(connection.key);
    if (record === undefined) {
      record = {
        connection,
        queue: new BoundedEventQueue(connection.eventQueueCapacity),
        scheduled: false,
        errors: 0,
      };
      this._queues.set(connection.key, record);
    } else {
      // Queue identity is stable, while the accepted negotiated session is a
      // reconnect-scoped snapshot and must be refreshed before dispatch.
      record.connection = connection;
    }
    return record;
  }

  private schedule(record: QueueRecord): void {
    if (record.scheduled || this._disposed) return;
    record.scheduled = true;
    queueMicrotask(() => { void this.flush(record); });
  }

  private async flush(record: QueueRecord): Promise<void> {
    try {
      while (!this._disposed) {
        if (this._agents.get(record.connection.robotId, record.connection.pluginId) === undefined) return;
        const event = record.queue.dequeue();
        if (event === undefined) return;
        try {
          if (this._requestDispatcher.handles(event.type)) {
            const resultEvent = await this._requestDispatcher.dispatch(record.connection, event);
            if (resultEvent.severity === "error") record.errors += 1;
            this.publishDomainEvent(record.connection, resultEvent);
          } else {
            this._agents.followup(record.connection.robotId, record.connection.pluginId, {
              content: [{
                type: "text",
                text: JSON.stringify({ protocol: "clawspine.event.v2", event }),
              }],
            });
            // Deliver one event at a time. Do not flood a live Agent run with
            // an unbounded drained batch before it has settled.
            await this._agents.whenIdle(record.connection.robotId, record.connection.pluginId);
          }
        } catch (error) {
          record.errors += 1;
          if (this._requestDispatcher.handles(event.type)) {
            this.publishDomainEvent(
              record.connection,
              this._requestDispatcher.rejection(record.connection, event, error),
            );
          } else {
            await this._safety.notifyHealthFailure(
              record.connection.robotId,
              "loop",
              `event delivery failed for ${record.connection.pluginId}: ${errorMessage(error)}`,
            );
          }
        }
      }
    } finally {
      record.scheduled = false;
      if (!this._disposed && record.queue.size > 0
        && this._agents.get(record.connection.robotId, record.connection.pluginId) !== undefined) {
        this.schedule(record);
      }
    }
  }

  private publishDomainEvent(connection: RuntimeConnection, event: RobotEvent): void {
    this._telemetry.recordDomainEvent(connection, event);
    for (const listener of this._listeners) listener(connection, event);
    for (const target of this._runtime.list()) {
      if (target.robotId !== connection.robotId) continue;
      const spec = this.tryPluginSpec(target.pluginId);
      if (spec === undefined || !matchesSubscription(spec.subscriptions, event.type)) continue;
      const record = this.ensureQueue(target);
      record.queue.enqueue(event);
      this.schedule(record);
    }
  }

  private tryPluginSpec(pluginId: string) {
    try {
      return this._agents.pluginSpec(pluginId);
    } catch {
      return undefined;
    }
  }

  private claimIntent(message: EventMessage): boolean {
    const data = isJsonObject(message.payload.data) ? message.payload.data : undefined;
    const candidate = typeof data?.auditId === "string"
      ? data.auditId
      : typeof data?.audit_id === "string"
        ? data.audit_id
        : `missing:${message.payload.event_id}`;
    return rememberBounded(this._intentAudits, this._intentAuditOrder, candidate);
  }
}

function protocolPrincipal(connection: RuntimeConnection): CorePrincipal {
  const principal = connection.session?.principal;
  if (principal === undefined) throw new Error("Protocol v2 session has no established principal");
  return {
    id: principal.principal_id,
    kind: "agent",
    roles: [...principal.roles],
    ...(principal.attributes === undefined ? {} : { attributes: structuredClone(principal.attributes) }),
  };
}

function toRobotEvent(message: EventMessage): RobotEvent {
  const data = message.payload.data;
  const payload: CoreJsonObject = isJsonObject(data)
    ? structuredClone(data) as CoreJsonObject
    : data === undefined
      ? {}
      : { data: structuredClone(data) as CoreJsonObject[string] };
  const sourceKind = message.payload.source.kind === "adapter" ? "system" : message.payload.source.kind;
  return {
    eventId: message.payload.event_id,
    runId: message.payload.run_id,
    type: message.payload.name,
    severity: message.payload.severity,
    source: { kind: sourceKind, id: message.payload.source.id },
    timestampMs: message.payload.timestamp_ms,
    payload,
    ...(isProgressEvent(message.payload.name, data)
      ? { coalesceKey: `${message.payload.source.id}:${message.payload.name}:${message.payload.run_id}` }
      : {}),
  };
}

function isProgressEvent(name: string, data: JsonValue | undefined): boolean {
  return /(^|[._-])progress($|[._-])/i.test(name)
    || (isJsonObject(data) && typeof data.progress === "number");
}

function isCriticalSafetyEvent(event: RobotEvent): boolean {
  return event.severity === "critical"
    || isEmergencyLatchEvent(event);
}

function isEmergencyLatchEvent(event: RobotEvent): boolean {
  const normalized = event.type.toLowerCase().replace(/[\s_]+/g, "-");
  return /(^|[.-])(fall|fallen|estop|emergency-stop|hardware-fault|hardware-failure|critical-hardware-failure)($|[.-])/.test(
    normalized,
  );
}

function matchesSubscription(subscriptions: readonly string[], eventName: string): boolean {
  return subscriptions.some((subscription) => subscription === eventName
    || (subscription.endsWith(".*") && eventName.startsWith(subscription.slice(0, -1))));
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rememberBounded(seen: Set<string>, order: string[], value: string): boolean {
  if (seen.has(value)) return false;
  seen.add(value);
  order.push(value);
  if (order.length > 1_000) {
    const evicted = order.shift();
    if (evicted !== undefined) seen.delete(evicted);
  }
  return true;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
