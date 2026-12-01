import {
  MissionDomainError,
  type JsonObject,
  type JsonValue,
  type MissionDomainStore,
  type MissionRecord,
  type MissionState,
} from "@clawspine/core";

export interface MissionRequestState {
  readonly runId: string;
  readonly expectedRevision: number;
  readonly args: JsonObject;
}

export interface MissionTerminalCommit {
  readonly missionRunId: string;
  readonly state: "completed" | "blocked" | "failed";
  readonly summary: string;
}

/**
 * Optimistic-concurrency facade over a host-owned durable store.
 * It deliberately owns no fallback state: persistence remains a deployment service.
 */
export class MissionStoreFacade {
  constructor(readonly store: MissionDomainStore) {}

  begin(robotId: string, request: MissionRequestState): MissionRecord {
    const existing = this.store.read(robotId, request.runId);
    if (existing === undefined) {
      if (request.expectedRevision !== 0) {
        throw new MissionDomainError(
          "MISSION_REVISION_CONFLICT",
          `new mission ${JSON.stringify(request.runId)} requires expectedRevision 0`,
        );
      }
      return this.store.create({
        robotId,
        missionRunId: request.runId,
        state: "running",
        payload: structuredClone(request.args),
      });
    }
    if (request.expectedRevision !== existing.revision) {
      throw new MissionDomainError(
        "MISSION_REVISION_CONFLICT",
        `mission revision is ${existing.revision}, not expected ${request.expectedRevision}`,
      );
    }
    return this.store.update({
      robotId,
      missionRunId: request.runId,
      expectedRevision: request.expectedRevision,
      state: "running",
      payload: structuredClone(request.args),
    });
  }

  /**
   * Verify an existing run against the store's original-create fingerprint.
   * This remains correct even when Agent tools later changed the live payload.
   */
  probeReplay(robotId: string, request: MissionRequestState): MissionRecord | undefined {
    if (this.store.read(robotId, request.runId) === undefined) return undefined;
    return this.store.create({
      robotId,
      missionRunId: request.runId,
      state: "running",
      payload: structuredClone(request.args),
    });
  }

  /** The synchronous store read followed by expectedRevision update is the CAS boundary. */
  commit(robotId: string, terminal: MissionTerminalCommit): MissionRecord {
    const current = this.require(robotId, terminal.missionRunId);
    return this.store.update({
      robotId,
      missionRunId: terminal.missionRunId,
      expectedRevision: current.revision,
      state: terminal.state,
      summary: terminal.summary,
    });
  }

  fail(robotId: string, missionRunId: string, summary: string): MissionRecord | undefined {
    const current = this.store.read(robotId, missionRunId);
    if (current === undefined || isTerminal(current.state)) return current;
    return this.store.update({
      robotId,
      missionRunId,
      expectedRevision: current.revision,
      state: "failed",
      summary,
    });
  }

  read(robotId: string, missionRunId: string): MissionRecord | undefined {
    return this.store.read(robotId, missionRunId);
  }

  list(robotId: string, states?: readonly MissionState[]): readonly MissionRecord[] {
    return this.store.list({ robotId, ...(states === undefined ? {} : { states }) });
  }

  update(robotId: string, input: JsonObject): MissionRecord {
    const missionRunId = requiredString(input.missionRunId, "missionRunId");
    const expectedRevision = input.expectedRevision;
    if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) {
      throw new TypeError("expectedRevision must be a positive safe integer");
    }
    const state = input.state;
    if (state !== undefined && !isMissionState(state)) {
      throw new TypeError("state must be pending, running, completed, blocked, or failed");
    }
    const summary = input.summary;
    if (summary !== undefined && typeof summary !== "string") {
      throw new TypeError("summary must be a string");
    }
    const payload = input.payload;
    if (payload !== undefined && !isJsonObject(payload)) {
      throw new TypeError("payload must be a JSON object");
    }
    return this.store.update({
      robotId,
      missionRunId,
      expectedRevision: expectedRevision as number,
      ...(state === undefined ? {} : { state }),
      ...(summary === undefined ? {} : { summary }),
      ...(payload === undefined ? {} : { payload: structuredClone(payload) }),
    });
  }

  private require(robotId: string, missionRunId: string): MissionRecord {
    const current = this.store.read(robotId, missionRunId);
    if (current === undefined) {
      throw new MissionDomainError(
        "MISSION_NOT_FOUND",
        `mission ${JSON.stringify(missionRunId)} was not found for robot ${JSON.stringify(robotId)}`,
      );
    }
    return current;
  }
}

export function parseMissionTerminal(value: JsonValue, expectedRunId: string): MissionTerminalCommit {
  if (!isJsonObject(value)) throw new TypeError("mission terminal result must be an object");
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "missionRunId,state,summary") {
    throw new TypeError("mission terminal result must contain exactly missionRunId, state, and summary");
  }
  const missionRunId = requiredString(value.missionRunId, "missionRunId");
  if (missionRunId !== expectedRunId) {
    throw new TypeError("mission terminal missionRunId does not match the active request runId");
  }
  const state = value.state;
  if (state !== "completed" && state !== "blocked" && state !== "failed") {
    throw new TypeError("mission terminal state must be completed, blocked, or failed");
  }
  return {
    missionRunId,
    state,
    summary: requiredString(value.summary, "summary", true),
  };
}

export function missionRecordJson(record: MissionRecord): JsonObject {
  return {
    robotId: record.robotId,
    missionRunId: record.missionRunId,
    state: record.state,
    summary: record.summary,
    payload: structuredClone(record.payload),
    revision: record.revision,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    ...(record.terminalAtMs === undefined ? {} : { terminalAtMs: record.terminalAtMs }),
  };
}

function requiredString(value: JsonValue | undefined, label: string, allowEmpty = false): string {
  if (typeof value !== "string" || (!allowEmpty && value.trim() === "")) {
    throw new TypeError(`${label} must be ${allowEmpty ? "a string" : "a non-empty string"}`);
  }
  return value;
}

function isMissionState(value: JsonValue): value is MissionState {
  return value === "pending" || value === "running" || value === "completed"
    || value === "blocked" || value === "failed";
}

function isTerminal(value: MissionState): boolean {
  return value === "completed" || value === "blocked" || value === "failed";
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
