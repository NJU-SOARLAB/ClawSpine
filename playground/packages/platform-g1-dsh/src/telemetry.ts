import type {
  Invocation,
  JsonObject,
  ToolExecutionResult,
} from "@clawspine/core";
import type {
  ClawSpineTelemetryPort,
  ClawSpineTelemetrySnapshot,
} from "@clawspine/dsh-runtime";

export interface G1TelemetrySnapshot extends ClawSpineTelemetrySnapshot {}

export interface G1TelemetryStateProjection {
  readonly state: JsonObject;
  readonly synchronized: boolean;
}

/** Latest-only structural telemetry seam consumed by @clawspine/dsh-ui. */
export class G1TelemetryService implements ClawSpineTelemetryPort {
  readonly #listeners = new Set<(snapshot: ClawSpineTelemetrySnapshot) => void>();
  readonly #active = new Map<string, JsonObject>();
  readonly #completed = new Set<string>();
  readonly #history: JsonObject[] = [];
  #snapshot: G1TelemetrySnapshot | undefined;
  #revision = 0;
  #closed = false;

  constructor(
    readonly robotId: string,
    readonly project: () => G1TelemetryStateProjection,
    readonly now: () => number = Date.now,
    readonly historyCapacity = 100,
  ) {
    if (!Number.isSafeInteger(historyCapacity) || historyCapacity < 1) {
      throw new RangeError("telemetry historyCapacity must be a positive safe integer");
    }
  }

  readonly getSnapshot = (robotId: string): G1TelemetrySnapshot | undefined =>
    robotId === this.robotId ? this.#snapshot : undefined;

  readonly listRobotIds = (): readonly string[] =>
    this.#snapshot === undefined ? [] : [this.robotId];

  readonly subscribe = (listener: (snapshot: ClawSpineTelemetrySnapshot) => void): (() => void) => {
    if (this.#closed) return () => undefined;
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  startInvocation(invocation: Invocation): void {
    if (this.#active.has(invocation.commandId) || this.#completed.has(invocation.commandId)) return;
    this.#active.set(invocation.commandId, {
      commandId: invocation.commandId,
      runId: invocation.runId,
      toolName: invocation.toolName,
      sourceAgentId: invocation.sourceAgentId,
      status: "running",
      startedAtMs: this.now(),
    });
    this.refresh();
  }

  finishInvocation(result: ToolExecutionResult): void {
    if (this.#completed.has(result.commandId)) return;
    const active = this.#active.get(result.commandId);
    this.#active.delete(result.commandId);
    const record: JsonObject = {
      ...(active ?? {
        commandId: result.commandId,
        runId: result.runId,
        toolName: result.toolName,
        startedAtMs: result.startedAtMs,
      }),
      status: result.status,
      completedAtMs: result.completedAtMs,
      ...(result.status === "succeeded" ? {} : { reason: result.reason }),
    };
    this.#history.push(record);
    this.#completed.add(result.commandId);
    while (this.#history.length > this.historyCapacity) {
      const evicted = this.#history.shift();
      if (typeof evicted?.commandId === "string") this.#completed.delete(evicted.commandId);
    }
    this.refresh();
  }

  refresh(): G1TelemetrySnapshot | undefined {
    if (this.#closed) return undefined;
    const projection = this.project();
    const now = this.now();
    const current = [...this.#active.values()][0];
    const state: JsonObject = {
      ...cloneObject(projection.state),
      activeInvocations: [...this.#active.values()].map(cloneObject),
      invocations: {
        ...(current === undefined ? {} : { current: cloneObject(current) }),
        history: this.#history.map(cloneObject),
      },
    };
    const snapshot = Object.freeze({
      robotId: this.robotId,
      revision: ++this.#revision,
      state,
      capturedAtMs: now,
      observedAtMs: now,
      synchronized: projection.synchronized,
    });
    this.#snapshot = snapshot;
    for (const listener of this.#listeners) {
      try { listener(snapshot); } catch { /* UI observers cannot affect robot execution. */ }
    }
    return snapshot;
  }

  close(): void {
    this.#closed = true;
    this.#listeners.clear();
    this.#active.clear();
    this.#completed.clear();
  }
}

function cloneObject(value: JsonObject): JsonObject {
  return structuredClone(value) as JsonObject;
}
