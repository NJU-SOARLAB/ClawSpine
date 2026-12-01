import type {
  JsonObject,
  JsonValue,
  StateDeltaMessage,
  StateSnapshotMessage,
  ToolProgressMessage,
} from "@clawspine/adapter-protocol";
import type { RobotEvent } from "@clawspine/core";
import type {
  ClawSpineTelemetryPort,
  ClawSpineTelemetrySnapshot,
} from "@clawspine/dsh-runtime";
import { Service, type Context } from "@clawspine/dsh-runtime/compat";
import type { RuntimeConnection } from "./runtime.js";

export interface ToolProgressSnapshot {
  readonly commandId: string;
  readonly runId: string;
  readonly sequence: number;
  readonly timestampMs: number;
  readonly progress?: number;
  readonly message?: string;
  readonly data?: JsonValue;
}

export interface RobotTelemetrySnapshot extends ClawSpineTelemetrySnapshot {
  readonly robotId: string;
  readonly revision: number;
  readonly state: JsonObject;
  readonly capturedAtMs: number;
  readonly observedAtMs: number;
  readonly synchronized: boolean;
  /** Local authenticated receipt time for each independently updated topic. */
  readonly topicObservedAtMs: Readonly<Record<string, number>>;
  readonly lastProgress?: ToolProgressSnapshot;
  readonly lastDomainEvent?: RobotEvent;
}

export interface CriticalTopicStatus {
  readonly fresh: boolean;
  readonly reason: string;
  /** Earliest time until a currently-fresh topic becomes stale. */
  readonly expiresInMs?: number;
}

export type TelemetryListener = (snapshot: ClawSpineTelemetrySnapshot) => void;

function cloneJsonObject(value: JsonObject): JsonObject {
  return structuredClone(value);
}

function cloneSnapshot(snapshot: RobotTelemetrySnapshot): RobotTelemetrySnapshot {
  return Object.freeze({
    ...snapshot,
    state: cloneJsonObject(snapshot.state),
    topicObservedAtMs: Object.freeze({ ...snapshot.topicObservedAtMs }),
    ...(snapshot.lastProgress === undefined
      ? {}
      : { lastProgress: Object.freeze(structuredClone(snapshot.lastProgress)) }),
    ...(snapshot.lastDomainEvent === undefined
      ? {}
      : { lastDomainEvent: Object.freeze(structuredClone(snapshot.lastDomainEvent)) }),
  });
}

/** Read-through telemetry cache fed only by authenticated Protocol v2 sessions. */
export class ClawSpineTelemetryService extends Service implements ClawSpineTelemetryPort {
  readonly _snapshots = new Map<string, RobotTelemetrySnapshot>();
  readonly _listeners = new Set<TelemetryListener>();

  constructor(ctx: Context) {
    super(ctx, "clawspineTelemetry");
  }

  getSnapshot(robotId: string): RobotTelemetrySnapshot | undefined {
    const snapshot = this._snapshots.get(robotId);
    return snapshot === undefined ? undefined : cloneSnapshot(snapshot);
  }

  listRobotIds(): readonly string[] {
    return Object.freeze([...this._snapshots.keys()].sort());
  }

  subscribe(listener: TelemetryListener): () => void {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  isFresh(robotId: string, freshnessMs: number, now = Date.now()): boolean {
    const snapshot = this._snapshots.get(robotId);
    return snapshot !== undefined
      && snapshot.synchronized
      && now - snapshot.observedAtMs <= freshnessMs;
  }

  /**
   * Validate every RobotProfile critical topic independently. An unrelated
   * delta may refresh the envelope receipt time, but never a topic's clock.
   */
  criticalTopicStatus(
    robotId: string,
    requiredTopics: Readonly<Record<string, number>>,
    topicAliases: Readonly<Record<string, string>>,
    envelopeFreshnessMs: number,
    now = Date.now(),
  ): CriticalTopicStatus {
    const snapshot = this._snapshots.get(robotId);
    if (snapshot === undefined) return { fresh: false, reason: "state snapshot is unavailable" };
    if (!snapshot.synchronized) return { fresh: false, reason: "state cache is desynchronized" };
    const envelopeAge = Math.max(0, now - snapshot.observedAtMs);
    if (envelopeAge > envelopeFreshnessMs) {
      return { fresh: false, reason: `state envelope is stale by ${envelopeAge - envelopeFreshnessMs} ms` };
    }

    const container = topicHealthContainer(snapshot.state);
    if (container === undefined) {
      return { fresh: false, reason: "state.topicHealth is missing" };
    }
    let expiresInMs = envelopeFreshnessMs - envelopeAge;
    for (const [profileTopic, profileMaxAgeMs] of Object.entries(requiredTopics)) {
      const topic = topicAliases[profileTopic] ?? profileTopic;
      const raw = container[topic];
      if (!isJsonObject(raw)) {
        return { fresh: false, reason: `critical topic ${profileTopic} (wire key ${topic}) is missing` };
      }
      const receivedAtMs = snapshot.topicObservedAtMs[topic];
      if (receivedAtMs === undefined) {
        return { fresh: false, reason: `critical topic ${profileTopic} has no authenticated receipt timestamp` };
      }
      const status = raw.status;
      if (status !== "fresh") {
        return { fresh: false, reason: `critical topic ${profileTopic} status is not fresh` };
      }
      if (raw.missing === true || raw.stale === true || raw.available === false) {
        return { fresh: false, reason: `critical topic ${profileTopic} is marked unavailable or stale` };
      }
      const reportedAgeMs = exactAliasedNumber(raw, "ageMs", "age_ms");
      const reportedMaxAgeMs = exactAliasedNumber(raw, "maxAgeMs", "max_age_ms");
      if (reportedAgeMs === undefined || !Number.isFinite(reportedAgeMs) || reportedAgeMs < 0) {
        return { fresh: false, reason: `critical topic ${profileTopic} ageMs is invalid` };
      }
      if (reportedMaxAgeMs === undefined
        || !Number.isFinite(reportedMaxAgeMs)
        || reportedMaxAgeMs <= 0) {
        return { fresh: false, reason: `critical topic ${profileTopic} maxAgeMs is invalid` };
      }
      const effectiveMaxAgeMs = Math.min(profileMaxAgeMs, reportedMaxAgeMs);
      const effectiveAgeMs = reportedAgeMs + Math.max(0, now - receivedAtMs);
      if (effectiveAgeMs > effectiveMaxAgeMs) {
        return {
          fresh: false,
          reason: `critical topic ${profileTopic} is stale (${effectiveAgeMs} ms > ${effectiveMaxAgeMs} ms)`,
        };
      }
      expiresInMs = Math.min(expiresInMs, effectiveMaxAgeMs - effectiveAgeMs);
    }
    return {
      fresh: true,
      reason: "all safety-critical topics are fresh",
      expiresInMs: Math.max(0, Math.floor(expiresInMs)),
    };
  }

  acceptSnapshot(connection: RuntimeConnection, message: StateSnapshotMessage): void {
    if (message.payload.robot_id !== connection.robotId) return;
    const previous = this._snapshots.get(connection.robotId);
    if (previous !== undefined && message.payload.revision < previous.revision) return;
    // A full Protocol v2 snapshot may carry fresh per-topic clocks without a
    // blackboard/domain revision change. Never discard that same-revision
    // health evidence; multiple authenticated per-Agent broadcasts remain
    // idempotent because the server-reported age is retained.
    const observedAtMs = Date.now();
    const state = cloneJsonObject(message.payload.state);
    this.publish({
      robotId: connection.robotId,
      revision: message.payload.revision,
      state,
      capturedAtMs: message.payload.captured_at_ms,
      // Freshness is based on the local authenticated receipt time. A remote
      // clock skew must not make a stale safety topic appear fresh forever.
      observedAtMs,
      synchronized: true,
      topicObservedAtMs: topicReceiptTimes(state, observedAtMs),
      ...(previous?.lastProgress === undefined ? {} : { lastProgress: previous.lastProgress }),
      ...(previous?.lastDomainEvent === undefined ? {} : { lastDomainEvent: previous.lastDomainEvent }),
    });
  }

  acceptDelta(connection: RuntimeConnection, message: StateDeltaMessage): void {
    if (message.payload.robot_id !== connection.robotId) return;
    const previous = this._snapshots.get(connection.robotId);
    // A robot broadcast is received by every per-Agent client. The same delta
    // is idempotent once one authenticated session applied its revision.
    if (previous !== undefined && previous.revision === message.payload.revision) return;
    if (previous !== undefined && previous.revision > message.payload.revision) return;
    if (previous === undefined || previous.revision !== message.payload.base_revision) {
      this.publish({
        robotId: connection.robotId,
        revision: message.payload.revision,
        state: previous === undefined ? {} : cloneJsonObject(previous.state),
        capturedAtMs: message.payload.observed_at_ms,
        observedAtMs: Date.now(),
        synchronized: false,
        topicObservedAtMs: previous?.topicObservedAtMs ?? Object.freeze({}),
        ...(previous?.lastProgress === undefined ? {} : { lastProgress: previous.lastProgress }),
        ...(previous?.lastDomainEvent === undefined ? {} : { lastDomainEvent: previous.lastDomainEvent }),
      });
      return;
    }
    const observedAtMs = Date.now();
    const changes = cloneJsonObject(message.payload.changes);
    const state = mergeState(previous.state, changes);
    this.publish({
      robotId: connection.robotId,
      revision: message.payload.revision,
      state,
      capturedAtMs: message.payload.observed_at_ms,
      observedAtMs,
      synchronized: true,
      topicObservedAtMs: {
        ...previous.topicObservedAtMs,
        ...topicReceiptTimes(changes, observedAtMs),
      },
      ...(previous.lastProgress === undefined ? {} : { lastProgress: previous.lastProgress }),
      ...(previous.lastDomainEvent === undefined ? {} : { lastDomainEvent: previous.lastDomainEvent }),
    });
  }

  recordProgress(connection: RuntimeConnection, message: ToolProgressMessage): void {
    const previous = this._snapshots.get(connection.robotId);
    const progress: ToolProgressSnapshot = Object.freeze({
      commandId: message.payload.command_id,
      runId: message.payload.run_id,
      sequence: message.payload.sequence,
      timestampMs: message.timestamp_ms,
      ...(message.payload.progress === undefined ? {} : { progress: message.payload.progress }),
      ...(message.payload.message === undefined ? {} : { message: message.payload.message }),
      ...(message.payload.data === undefined ? {} : { data: structuredClone(message.payload.data) }),
    });
    this.publish({
      robotId: connection.robotId,
      revision: previous?.revision ?? 0,
      state: previous === undefined ? {} : cloneJsonObject(previous.state),
      capturedAtMs: previous?.capturedAtMs ?? message.timestamp_ms,
      observedAtMs: previous?.observedAtMs ?? message.timestamp_ms,
      synchronized: previous?.synchronized ?? false,
      topicObservedAtMs: previous?.topicObservedAtMs ?? Object.freeze({}),
      lastProgress: progress,
      ...(previous?.lastDomainEvent === undefined ? {} : { lastDomainEvent: previous.lastDomainEvent }),
    });
  }

  recordDomainEvent(connection: RuntimeConnection, event: RobotEvent): void {
    const previous = this._snapshots.get(connection.robotId);
    this.publish({
      robotId: connection.robotId,
      revision: previous?.revision ?? 0,
      state: previous === undefined ? {} : cloneJsonObject(previous.state),
      capturedAtMs: previous?.capturedAtMs ?? event.timestampMs,
      observedAtMs: previous?.observedAtMs ?? Date.now(),
      synchronized: previous?.synchronized ?? false,
      topicObservedAtMs: previous?.topicObservedAtMs ?? Object.freeze({}),
      ...(previous?.lastProgress === undefined ? {} : { lastProgress: previous.lastProgress }),
      lastDomainEvent: structuredClone(event),
    });
  }

  dispose(): void {
    this._listeners.clear();
    this._snapshots.clear();
  }

  private publish(snapshot: RobotTelemetrySnapshot): void {
    const frozen = cloneSnapshot(snapshot);
    this._snapshots.set(snapshot.robotId, frozen);
    for (const listener of this._listeners) listener(cloneSnapshot(frozen));
  }
}

function mergeState(previous: JsonObject, changes: JsonObject): JsonObject {
  const result = { ...cloneJsonObject(previous), ...cloneJsonObject(changes) };
  const changedHealth = topicHealthContainer(changes);
  if (changedHealth === undefined) return result;
  const previousHealth = topicHealthContainer(previous) ?? {};
  const mergedHealth = { ...cloneJsonObject(previousHealth), ...cloneJsonObject(changedHealth) };
  if (changes.topic_health !== undefined) {
    delete result.topicHealth;
    result.topic_health = mergedHealth;
  } else {
    delete result.topic_health;
    result.topicHealth = mergedHealth;
  }
  return result;
}

function topicReceiptTimes(state: JsonObject, observedAtMs: number): Readonly<Record<string, number>> {
  const container = topicHealthContainer(state);
  if (container === undefined) return Object.freeze({});
  return Object.freeze(Object.fromEntries(
    Object.entries(container)
      .filter(([, value]) => isJsonObject(value))
      .map(([topic]) => [topic, observedAtMs]),
  ));
}

function topicHealthContainer(state: JsonObject): JsonObject | undefined {
  const camel = state.topicHealth;
  const snake = state.topic_health;
  if (camel !== undefined && snake !== undefined) return undefined;
  const value = camel ?? snake;
  return isJsonObject(value) ? value : undefined;
}

function exactAliasedNumber(
  value: JsonObject,
  camel: string,
  snake: string,
): number | undefined {
  const camelValue = value[camel];
  const snakeValue = value[snake];
  if (camelValue !== undefined && snakeValue !== undefined && camelValue !== snakeValue) return undefined;
  const resolved = camelValue ?? snakeValue;
  return typeof resolved === "number" ? resolved : undefined;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
