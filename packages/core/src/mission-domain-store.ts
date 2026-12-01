import {
  cloneJson,
  stableJson,
  type JsonObject,
  type RobotId,
  type RunId,
} from "./types.js";

export type MissionState = "pending" | "running" | "completed" | "blocked" | "failed";

export interface MissionRecord {
  readonly robotId: RobotId;
  readonly missionRunId: RunId;
  readonly state: MissionState;
  readonly summary: string;
  readonly payload: JsonObject;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly terminalAtMs?: number;
}

export interface CreateMissionInput {
  readonly robotId: RobotId;
  readonly missionRunId: RunId;
  readonly state?: "pending" | "running";
  readonly summary?: string;
  readonly payload?: JsonObject;
}

export interface UpdateMissionInput {
  readonly robotId: RobotId;
  readonly missionRunId: RunId;
  readonly expectedRevision: number;
  readonly state?: MissionState;
  readonly summary?: string;
  readonly payload?: JsonObject;
}

export interface MissionListFilter {
  readonly robotId?: RobotId;
  readonly states?: readonly MissionState[];
}

export interface MissionDomainStore {
  create(input: CreateMissionInput): MissionRecord;
  read(robotId: RobotId, missionRunId: RunId): MissionRecord | undefined;
  list(filter?: MissionListFilter): readonly MissionRecord[];
  update(input: UpdateMissionInput): MissionRecord;
}

export type MissionDomainErrorCode =
  | "INVALID_MISSION"
  | "MISSION_ID_CONFLICT"
  | "MISSION_NOT_FOUND"
  | "MISSION_REVISION_CONFLICT"
  | "INVALID_MISSION_TRANSITION";

export class MissionDomainError extends Error {
  constructor(
    readonly code: MissionDomainErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "MissionDomainError";
  }
}

export interface InMemoryMissionDomainStoreOptions {
  /** Number of terminal records retained. Active records are never evicted. */
  readonly completedRetention?: number;
  readonly now?: () => number;
}

interface StoredMission {
  record: MissionRecord;
  readonly createFingerprint: string;
}

const TERMINAL_STATES = new Set<MissionState>(["completed", "blocked", "failed"]);

/**
 * Framework-neutral authoritative mission state with optimistic concurrency.
 *
 * `missionRunId` is globally unique: reusing it for another robot is rejected.
 * Repeating the exact original create returns the current record even if it has
 * since advanced. Terminal records are immutable and retained in completion
 * order up to `completedRetention`.
 */
export class InMemoryMissionDomainStore implements MissionDomainStore {
  readonly #completedRetention: number;
  readonly #now: () => number;
  readonly #missions = new Map<string, StoredMission>();
  readonly #runIndex = new Map<RunId, string>();
  readonly #terminalOrder: string[] = [];

  constructor(options: InMemoryMissionDomainStoreOptions = {}) {
    const retention = options.completedRetention ?? 1_000;
    if (!Number.isSafeInteger(retention) || retention < 1) {
      throw new RangeError("completedRetention must be a positive safe integer");
    }
    this.#completedRetention = retention;
    this.#now = options.now ?? Date.now;
  }

  create(input: CreateMissionInput): MissionRecord {
    const normalized = normalizeCreate(input);
    const key = missionKey(normalized.robotId, normalized.missionRunId);
    const indexed = this.#runIndex.get(normalized.missionRunId);
    if (indexed !== undefined && indexed !== key) {
      throw new MissionDomainError(
        "MISSION_ID_CONFLICT",
        `missionRunId ${JSON.stringify(normalized.missionRunId)} is already assigned to another robot`,
      );
    }
    const fingerprint = createFingerprint(normalized);
    const existing = this.#missions.get(key);
    if (existing !== undefined) {
      if (existing.createFingerprint === fingerprint) return cloneRecord(existing.record);
      throw new MissionDomainError(
        "MISSION_ID_CONFLICT",
        `mission ${JSON.stringify(normalized.missionRunId)} was created with different initial data`,
      );
    }

    const now = checkedNow(this.#now);
    const record: MissionRecord = Object.freeze({
      robotId: normalized.robotId,
      missionRunId: normalized.missionRunId,
      state: normalized.state,
      summary: normalized.summary,
      payload: cloneJson(normalized.payload),
      revision: 1,
      createdAtMs: now,
      updatedAtMs: now,
    });
    this.#missions.set(key, { record, createFingerprint: fingerprint });
    this.#runIndex.set(record.missionRunId, key);
    return cloneRecord(record);
  }

  read(robotId: RobotId, missionRunId: RunId): MissionRecord | undefined {
    assertIdentifier(robotId, "robotId");
    assertIdentifier(missionRunId, "missionRunId");
    const record = this.#missions.get(missionKey(robotId, missionRunId))?.record;
    return record === undefined ? undefined : cloneRecord(record);
  }

  list(filter: MissionListFilter = {}): readonly MissionRecord[] {
    if (filter.robotId !== undefined) assertIdentifier(filter.robotId, "robotId");
    const states = filter.states === undefined ? undefined : normalizeStates(filter.states);
    return Object.freeze(
      [...this.#missions.values()]
        .map(({ record }) => record)
        .filter((record) => filter.robotId === undefined || record.robotId === filter.robotId)
        .filter((record) => states === undefined || states.has(record.state))
        .sort((left, right) => left.createdAtMs - right.createdAtMs
          || left.missionRunId.localeCompare(right.missionRunId))
        .map(cloneRecord),
    );
  }

  update(input: UpdateMissionInput): MissionRecord {
    const normalized = normalizeUpdate(input);
    const key = missionKey(normalized.robotId, normalized.missionRunId);
    const stored = this.#missions.get(key);
    if (stored === undefined) {
      throw new MissionDomainError(
        "MISSION_NOT_FOUND",
        `mission ${JSON.stringify(normalized.missionRunId)} was not found for robot ${JSON.stringify(normalized.robotId)}`,
      );
    }
    const current = stored.record;
    if (normalized.expectedRevision !== current.revision) {
      throw new MissionDomainError(
        "MISSION_REVISION_CONFLICT",
        `mission revision is ${current.revision}, not expected ${normalized.expectedRevision}`,
      );
    }

    const nextState = normalized.state ?? current.state;
    const nextSummary = normalized.summary ?? current.summary;
    const nextPayload = normalized.payload ?? current.payload;
    const unchanged = nextState === current.state
      && nextSummary === current.summary
      && stableJson(nextPayload) === stableJson(current.payload);
    if (unchanged) return cloneRecord(current);

    assertTransition(current.state, nextState);
    const now = checkedNow(this.#now);
    if (now < current.updatedAtMs) {
      throw new MissionDomainError("INVALID_MISSION", "mission clock moved backwards");
    }
    const becameTerminal = !isTerminal(current.state) && isTerminal(nextState);
    const record: MissionRecord = Object.freeze({
      robotId: current.robotId,
      missionRunId: current.missionRunId,
      state: nextState,
      summary: nextSummary,
      payload: cloneJson(nextPayload),
      revision: current.revision + 1,
      createdAtMs: current.createdAtMs,
      updatedAtMs: now,
      ...(becameTerminal ? { terminalAtMs: now } : {}),
    });
    stored.record = record;
    if (becameTerminal) {
      this.#terminalOrder.push(key);
      this.#evictCompleted();
    }
    return cloneRecord(record);
  }

  #evictCompleted(): void {
    while (this.#terminalOrder.length > this.#completedRetention) {
      const key = this.#terminalOrder.shift();
      if (key === undefined) return;
      const record = this.#missions.get(key)?.record;
      if (record === undefined || !isTerminal(record.state)) continue;
      this.#missions.delete(key);
      if (this.#runIndex.get(record.missionRunId) === key) {
        this.#runIndex.delete(record.missionRunId);
      }
    }
  }
}

function normalizeCreate(input: CreateMissionInput): Required<CreateMissionInput> {
  assertIdentifier(input.robotId, "robotId");
  assertIdentifier(input.missionRunId, "missionRunId");
  const state = input.state ?? "pending";
  if (state !== "pending" && state !== "running") {
    throw new MissionDomainError("INVALID_MISSION", "a mission must be created as pending or running");
  }
  const summary = input.summary ?? "";
  if (typeof summary !== "string") {
    throw new MissionDomainError("INVALID_MISSION", "mission summary must be a string");
  }
  return {
    robotId: input.robotId,
    missionRunId: input.missionRunId,
    state,
    summary,
    payload: cloneJson(input.payload ?? {}),
  };
}

function normalizeUpdate(input: UpdateMissionInput): UpdateMissionInput {
  assertIdentifier(input.robotId, "robotId");
  assertIdentifier(input.missionRunId, "missionRunId");
  if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
    throw new MissionDomainError("INVALID_MISSION", "expectedRevision must be a positive safe integer");
  }
  if (input.state === undefined && input.summary === undefined && input.payload === undefined) {
    throw new MissionDomainError("INVALID_MISSION", "mission update must contain at least one change");
  }
  if (input.state !== undefined && !isMissionState(input.state)) {
    throw new MissionDomainError("INVALID_MISSION", `unknown mission state ${JSON.stringify(input.state)}`);
  }
  if (input.summary !== undefined && typeof input.summary !== "string") {
    throw new MissionDomainError("INVALID_MISSION", "mission summary must be a string");
  }
  return {
    ...input,
    ...(input.payload === undefined ? {} : { payload: cloneJson(input.payload) }),
  };
}

function assertTransition(current: MissionState, next: MissionState): void {
  if (isTerminal(current)) {
    throw new MissionDomainError(
      "INVALID_MISSION_TRANSITION",
      `terminal mission state ${current} is immutable`,
    );
  }
  const allowed = current === "pending"
    ? new Set<MissionState>(["pending", "running", "completed", "blocked", "failed"])
    : new Set<MissionState>(["running", "completed", "blocked", "failed"]);
  if (!allowed.has(next)) {
    throw new MissionDomainError(
      "INVALID_MISSION_TRANSITION",
      `mission cannot transition from ${current} to ${next}`,
    );
  }
}

function normalizeStates(states: readonly MissionState[]): ReadonlySet<MissionState> {
  if (states.length === 0) {
    throw new MissionDomainError("INVALID_MISSION", "mission state filter cannot be empty");
  }
  const result = new Set<MissionState>();
  for (const state of states) {
    if (!isMissionState(state)) {
      throw new MissionDomainError("INVALID_MISSION", `unknown mission state ${JSON.stringify(state)}`);
    }
    result.add(state);
  }
  return result;
}

function isMissionState(state: unknown): state is MissionState {
  return state === "pending" || state === "running" || state === "completed"
    || state === "blocked" || state === "failed";
}

function isTerminal(state: MissionState): boolean {
  return TERMINAL_STATES.has(state);
}

function assertIdentifier(value: string, label: string): void {
  if (typeof value !== "string" || value.trim() === "") {
    throw new MissionDomainError("INVALID_MISSION", `${label} must be a non-empty string`);
  }
}

function checkedNow(now: () => number): number {
  const value = now();
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new MissionDomainError("INVALID_MISSION", "mission clock must return a non-negative epoch millisecond");
  }
  return value;
}

function missionKey(robotId: RobotId, missionRunId: RunId): string {
  return `${robotId.length}:${robotId}${missionRunId}`;
}

function createFingerprint(input: Required<CreateMissionInput>): string {
  return stableJson({
    robotId: input.robotId,
    missionRunId: input.missionRunId,
    state: input.state,
    summary: input.summary,
    payload: input.payload,
  });
}

function cloneRecord(record: MissionRecord): MissionRecord {
  return Object.freeze({
    ...record,
    payload: cloneJson(record.payload),
  });
}
